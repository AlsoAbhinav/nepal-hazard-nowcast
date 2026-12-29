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

FLOOD_RUN_SQL = "SELECT * FROM ml.flood_model_runs ORDER BY trained_at_utc DESC LIMIT 1"
FLOOD_LATEST_SQL = """
SELECT DISTINCT ON (site_key)
       site_key, district, observed_date, target_date, latitude, longitude,
       elevation_m, rain_today_mm, rain_sum_7d_mm, soil_moisture_surface,
       prob_heavy_rain, expected_rain_mm, actual_rain_next_mm, risk_band,
       threshold_mm, cls_model_name, reg_model_name
FROM ml.fct_flood_risk
ORDER BY site_key, target_date DESC
"""
FLOOD_TIMELINE_SQL = """
SELECT target_date,
       avg(prob_heavy_rain) AS mean_prob,
       max(prob_heavy_rain) AS max_prob,
       count(*) FILTER (WHERE risk_band IN ('high', 'extreme')) AS sites_high_plus,
       avg(expected_rain_mm) AS mean_expected_mm
FROM ml.fct_flood_risk
WHERE target_date >= (SELECT max(target_date) - interval '150 days' FROM ml.fct_flood_risk)
GROUP BY target_date
ORDER BY target_date
"""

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

    def _clean(records):
        return [{k: serialize(v) for k, v in r.items()} for r in records]

    clean_rows = _clean(rows)
    clean_run = {k: serialize(v) for k, v in run.items()}
    clean_locations = [{k: serialize(v) for k, v in r.items()} for r in locations]

    # Phase 5 flood block is optional: snapshots still work before train_flood runs.
    flood = None
    with conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute("SELECT to_regclass('ml.fct_flood_risk') AS f, to_regclass('ml.flood_model_runs') AS r")
        exists = cur.fetchone()
        if exists and exists["f"] and exists["r"]:
            cur.execute(FLOOD_RUN_SQL)
            frun = cur.fetchone()
            if frun:
                cur.execute(FLOOD_LATEST_SQL)
                fsites = cur.fetchall()
                cur.execute(FLOOD_TIMELINE_SQL)
                ftime = cur.fetchall()
                flood = {
                    "run": _clean([dict(frun)])[0],
                    "sites": _clean([dict(s) for s in fsites]),
                    "timeline": _clean([dict(t) for t in ftime]),
                }

    # The last row (smallest target_at_utc) is oldest, the first row is newest.
    # The newest row has no actual_pm25: that is the next-hour forecast.
    return {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "model": clean_run,
        "latest": clean_rows[0],
        "history": list(reversed(clean_rows[:48])),  # chronological order for charts
        "locations": clean_locations,
        "flood": flood,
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
