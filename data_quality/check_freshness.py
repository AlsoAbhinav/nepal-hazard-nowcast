"""Collector polling-freshness gate (runs after collectors, before ML/serving).

Why not gate on max(bronze.raw_ingest.fetched_at)?
`raw_writer.write_raw_batch` is idempotent on payload_sha256: when Open-Meteo
returns the exact same business payload on a later day (common for historical
ERA5 archive windows), Postgres inserts 0 rows and max(fetched_at) does NOT
advance even though the pipeline polled successfully. That is data freshness
(staleness of *new information*), not pipeline polling freshness.

This check gates on `_polled_at[source]` in `data/state/watermarks.json`, which
`WatermarkStore.set()` stamps on every successful collector run (including
deduplicated responses), and never stamps on a failed/skipped collector.

Verdict line format matches check_gate.py: `N PASS / M SKIP / K FAIL`.
Exit code is 1 when FAIL > 0.

Usage:
    python -m data_quality.check_freshness --max-age-hours 6
"""

from __future__ import annotations

import argparse
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Map `run_collect --source` CLI names to canonical bronze/watermark source keys.
SOURCE_ALIASES: dict[str, str] = {
    "open_meteo_aq": "open_meteo_air_quality",
    "open_meteo_air_quality": "open_meteo_air_quality",
    "open_meteo_weather": "open_meteo_weather_archive",
    "open_meteo_weather_archive": "open_meteo_weather_archive",
    "open_meteo_elevation": "open_meteo_elevation",
    "nepal_monsoon": "open_meteo_monsoon_archive",
    "open_meteo_monsoon_archive": "open_meteo_monsoon_archive",
    "openaq": "openaq",
}

# Sources collected unconditionally in nepal_hazard_daily.
DEFAULT_REQUIRED_SOURCES: tuple[str, ...] = (
    "open_meteo_air_quality",
    "open_meteo_weather_archive",
    "open_meteo_elevation",
    "open_meteo_monsoon_archive",
)

# OpenAQ is collected with --optional (no OPENAQ_API_KEY configured locally).
DEFAULT_OPTIONAL_SOURCES: tuple[str, ...] = ("openaq",)

# Clock skew tolerance: allow a poll timestamp slightly ahead of gate `now`.
MAX_CLOCK_SKEW_HOURS = 0.1


def canonical_source(name: str) -> str:
    return SOURCE_ALIASES.get(name, name)


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def evaluate_source(
    source: str,
    polled_at_value: Any,
    *,
    max_age_hours: float,
    required: bool,
    now: datetime,
) -> dict[str, Any]:
    now_utc = now.astimezone(timezone.utc)
    ts = _parse_iso(polled_at_value)
    if ts is None:
        status = "FAIL" if required else "SKIP"
        detail = "no valid last_polled_at recorded"
        return {
            "source": source,
            "status": status,
            "last_polled_at": None,
            "age_hours": None,
            "detail": detail,
        }

    age_hours = (now_utc - ts).total_seconds() / 3600.0
    age_str = f"{age_hours:.3f}h"
    if age_hours < -MAX_CLOCK_SKEW_HOURS:
        return {
            "source": source,
            "status": "FAIL" if required else "SKIP",
            "last_polled_at": ts.isoformat(),
            "age_hours": age_hours,
            "detail": f"timestamp in future by {-age_hours:.2f}h (clock skew)",
        }

    if age_hours > max_age_hours:
        return {
            "source": source,
            "status": "FAIL" if required else "SKIP",
            "last_polled_at": ts.isoformat(),
            "age_hours": age_hours,
            "detail": f"last poll {age_str} ago exceeds limit {max_age_hours:g}h",
        }

    return {
        "source": source,
        "status": "PASS",
        "last_polled_at": ts.isoformat(),
        "age_hours": age_hours,
        "detail": f"last poll {age_str} ago <= {max_age_hours:g}h",
    }


def evaluate_freshness(
    state: dict[str, Any],
    *,
    required_sources: Iterable[str] = DEFAULT_REQUIRED_SOURCES,
    optional_sources: Iterable[str] = DEFAULT_OPTIONAL_SOURCES,
    max_age_hours: float = 6.0,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    now_utc = now or datetime.now(timezone.utc)
    polled_map = state.get("_polled_at")
    if not isinstance(polled_map, dict):
        polled_map = {}

    results: list[dict[str, Any]] = []
    for src in required_sources:
        canon = canonical_source(src)
        results.append(
            evaluate_source(
                canon,
                polled_map.get(canon),
                max_age_hours=max_age_hours,
                required=True,
                now=now_utc,
            )
        )
    for src in optional_sources:
        canon = canonical_source(src)
        results.append(
            evaluate_source(
                canon,
                polled_map.get(canon),
                max_age_hours=max_age_hours,
                required=False,
                now=now_utc,
            )
        )
    return results


def summarize(results: list[dict[str, Any]]) -> tuple[int, int, int]:
    passed = sum(1 for r in results if r["status"] == "PASS")
    skipped = sum(1 for r in results if r["status"] == "SKIP")
    failed = sum(1 for r in results if r["status"] == "FAIL")
    return passed, skipped, failed


def main() -> None:
    parser = argparse.ArgumentParser(description="Enforce collector polling freshness")
    parser.add_argument(
        "--state-path",
        type=Path,
        default=Path(os.getenv("WATERMARK_STATE_PATH", str(ROOT / "data" / "state" / "watermarks.json"))),
    )
    parser.add_argument(
        "--max-age-hours",
        type=float,
        default=6.0,
        help="max allowed hours since last successful poll for required sources",
    )
    parser.add_argument(
        "--source",
        action="append",
        dest="sources",
        default=None,
        help="restrict check to specific source(s) (CLI alias or watermark key); all treated as required",
    )
    args = parser.parse_args()

    # Read under the WatermarkStore lock when the file already exists.
    from collectors.common.watermark import WatermarkStore

    store = WatermarkStore(args.state_path)
    state = store.snapshot()

    if args.sources:
        canon = [canonical_source(s) for s in args.sources]
        results = evaluate_freshness(
            state,
            required_sources=canon,
            optional_sources=(),
            max_age_hours=args.max_age_hours,
        )
    else:
        results = evaluate_freshness(state, max_age_hours=args.max_age_hours)

    for r in results:
        age = f"{r['age_hours']:.2f}h" if r["age_hours"] is not None else "n/a"
        print(f"[freshness] {r['source']}: {r['status']} (age={age}) - {r['detail']}")

    passed, skipped, failed = summarize(results)
    print(f"{passed} PASS / {skipped} SKIP / {failed} FAIL")
    if failed > 0:
        raise SystemExit(1)
    print("[freshness] OK - collector poll timestamps within freshness budget")


if __name__ == "__main__":
    main()
