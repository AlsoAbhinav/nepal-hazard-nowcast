"""Tiny watermark (checkpoint) store.

A watermark answers: "how far have we successfully ingested?"
It makes ingestion resumable and idempotent.

We store watermarks as a JSON file for Phase 1 because it is transparent and
easy to inspect; can be replaced with a Postgres table if needed.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


@dataclass
class WatermarkStore:
    path: Path

    def _read_all(self) -> dict[str, Any]:
        if not self.path.exists():
            return {}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def get(self, source: str) -> str | None:
        return self._read_all().get(source)

    def set(self, source: str, value: str) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        data = self._read_all()
        data[source] = value
        data["_updated_at"] = utc_now_iso()
        # Atomic-ish write: write temp then replace.
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
        tmp.replace(self.path)
