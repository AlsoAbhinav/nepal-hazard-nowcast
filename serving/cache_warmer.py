"""Warm the Redis snapshot consumed by the NestJS API.

Reads gated Postgres outputs (ml.fct_pm25_nowcast, ml.model_runs,
gold.dim_location) and writes one compact JSON document to Redis with a TTL.
The API reads Redis first and falls back to Postgres, so serving survives a
cache miss or Redis restart.

Usage:
    python -m serving.cache_warmer
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path

import redis
from dotenv import load_dotenv

from ml.writer import connect

ROOT = Path(__file__).resolve().parents[1]
CACHE_KEY = "hazard:nowcast:snapshot"
CACHE_TTL_SECONDS = 3600

NOWCAST_SQL = """
SELECT location_key, observed_at_utc, target_at_utc, actual_pm25,
       predicted_pm25, predicted_us_aqi, predicted_aqi_category,
       baseline_pm25, model_name, run_id
FROM ml.fct_pm25_nowcast
ORDER BY target_at_utc DESC
LIMIT 168
"""

RUN_SQL = "SELECT * FROM ml.model_runs ORDER BY trained_at_utc DESC LIMIT 1"

LOCATIONS_SQL = """
SELECT location_key, location_source, latitude, longitude, elevation_m
FROM gold.dim_location
ORDER BY location_key
LIMIT 120
"""


def build_snapshot(conn) -> dict:
    from psycopg2.extras import RealDictCursor

    with conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute(RUN_SQL)
        run = dict(cur.fetchone() or {})
        cur.execute(NOWCAST_SQL)
        rows = [dict(r) for r in cur.fetchall()]
        cur.execute(LOCATIONS_SQL)
        locations = [dict(r) for r in cur.fetchall()]

    if not rows:
        raise RuntimeError("ml.fct_pm25_nowcast is empty; run `python -m ml.train` first")

    def serialize(value):
        if isinstance(value, datetime):
            return value.isoformat()
        return value

    clean_rows = [{k: serialize(v) for k, v in r.items()} for r in rows]
    clean_run = {k: serialize(v) for k, v in run.items()}
    clean_locations = [{k: serialize(v) for k, v in r.items()} for r in locations]

    # The last row (smallest target_at_utc) is oldest, the first row is newest.
    # The newest row has no actual_pm25: that is the next-hour forecast.
    return {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "model": clean_run,
        "latest": clean_rows[0],
        "history": list(reversed(clean_rows[:48])),  # chronological order for charts
        "locations": clean_locations,
    }


def main() -> None:
    load_dotenv(ROOT / "infra" / ".env")
    conn = connect()
    try:
        snapshot = build_snapshot(conn)
    finally:
        conn.close()

    payload = json.dumps(snapshot, default=str)
    r = redis.Redis.from_url(os.getenv("REDIS_URL", "redis://localhost:6379/0"))
    r.setex(CACHE_KEY, CACHE_TTL_SECONDS, payload)
    print(
        f"[cache-warmer] {CACHE_KEY} set ttl={CACHE_TTL_SECONDS}s "
        f"bytes={len(payload)} run={snapshot['model'].get('run_id')}"
    )


if __name__ == "__main__":
    main()
