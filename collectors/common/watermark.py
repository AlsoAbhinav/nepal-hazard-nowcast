"""Watermark (checkpoint) + per-source poll-time store.

Two distinct clocks are tracked:
  - top-level ``<source>``: business watermark (how far ingested; optional
    monotonic max for backfills so a historical run never regresses it).
  - ``_polled_at[<source>]``: wall-clock UTC time of the last *successful* poll
    of that source, updated on every successful poll even when the payload
    deduplicates in bronze or is an older historical backfill.

Parallel collectors in Airflow write the same JSON file concurrently. Updates
are serialized with an inter-process file lock and persisted via a unique temp
file + atomic ``os.replace`` so concurrent ``set()`` calls cannot lose keys or
collide on a shared ``watermarks.tmp`` path.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

if os.name == "nt":
    import msvcrt
else:
    import fcntl


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


@contextmanager
def _locked(lock_path: Path, timeout_seconds: float = 30.0) -> Iterator[None]:
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o666)
    try:
        if os.name == "nt":
            if os.fstat(fd).st_size == 0:
                os.write(fd, b"\0")
            os.lseek(fd, 0, os.SEEK_SET)
            deadline = time.monotonic() + timeout_seconds
            while True:
                try:
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"timed out locking {lock_path}") from None
                    time.sleep(0.05)
        else:
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        if os.name == "nt":
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


@dataclass
class WatermarkStore:
    path: Path

    def _lock_path(self) -> Path:
        return self.path.with_name(self.path.name + ".lock")

    def _read_unlocked(self) -> dict[str, Any]:
        if not self.path.exists():
            return {}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _write_atomic(self, data: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(
            f"{self.path.name}.{os.getpid()}.{uuid.uuid4().hex[:12]}.tmp"
        )
        try:
            tmp.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
            os.replace(tmp, self.path)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)

    def get(self, source: str) -> str | None:
        with _locked(self._lock_path()):
            return self._read_unlocked().get(source)

    def get_polled_at(self, source: str) -> str | None:
        with _locked(self._lock_path()):
            polled = self._read_unlocked().get("_polled_at") or {}
            return polled.get(source)

    def snapshot(self) -> dict[str, Any]:
        """Atomically read the full watermark file (used by freshness checks)."""
        with _locked(self._lock_path()):
            return self._read_unlocked()

    def set(self, source: str, value: str, *, monotonic: bool = False) -> None:
        with _locked(self._lock_path()):
            data = self._read_unlocked()
            current = data.get(source)
            if monotonic and isinstance(current, str) and current and value < current:
                # Keep higher business watermark, still record successful poll.
                value = current
            data[source] = value
            now = utc_now_iso()
            data["_updated_at"] = now
            polled = data.get("_polled_at")
            if not isinstance(polled, dict):
                polled = {}
            polled[source] = now
            data["_polled_at"] = polled
            self._write_atomic(data)
