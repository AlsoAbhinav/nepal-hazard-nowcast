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
SELECT location_key, observed_at_utc, target_at_utc, actual_pm25, actual_us_aqi,
       predicted_pm25, predicted_us_aqi, predicted_aqi_category,
       baseline_pm25, model_name, run_id
FROM ml.fct_pm25_nowcast
ORDER BY target_at_utc DESC
LIMIT 168
"""

LATEST_OBS_SQL = """
SELECT location_key, observed_at_utc, pm2_5, pm10, carbon_monoxide, nitrogen_dioxide,
       ozone, sulphur_dioxide, us_aqi, aqi_category, temperature_2m_c,
       relative_humidity_2m_pct, wind_speed_10m_kmh, rain_mm
FROM gold.fct_hourly_air_quality
WHERE location_key = %s AND pm2_5 IS NOT NULL
ORDER BY observed_at_utc DESC
LIMIT 1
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
        latest_obs = {}
        if rows:
            cur.execute(LATEST_OBS_SQL, (rows[0]["location_key"],))
            obs = cur.fetchone()
            latest_obs = dict(obs) if obs else {}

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
    flood_threshold = (flood or {}).get("run", {}).get("threshold_mm") or 25
    return {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "model": clean_run,
        "latest": clean_rows[0],
        "latest_observation": {k: serialize(v) for k, v in latest_obs.items()},
        "history": list(reversed(clean_rows[:168])),  # up to 7d chronological order for charts
        "locations": clean_locations,
        "flood": flood,
        "coverage": {
            "air_nowcast_locations": 1,
            "air_nowcast_note": "The ML PM2.5 next-hour forecast is scored for 1 Kathmandu Open-Meteo grid point (27.7172, 85.3240). OpenAQ locations are context metadata.",
            "openaq_locations": sum(1 for l in clean_locations if l.get('location_source') == 'openaq'),
            "district_hq_air_points": 77,
            "district_hq_rain_points": 77,
            "district_note": "Nationwide current air quality and rainfall for all 77 districts are Open-Meteo gridded/model estimates at district-headquarters reference coordinates (not physical sensors or rain gauges in every town).",
            "flood_sites": len((flood or {}).get("sites", [])),
            "flood_threshold_mm": flood_threshold,
            "flood_note": f"The ML heavy-rain trigger model is scored for {len((flood or {}).get('sites', []))} reference sites (daily rain >= {flood_threshold} mm threshold). Rainfall-trigger probabilities are not observed landslides.",
        },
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
