"""Phase 2 quarantine loader.

Reads dq_flags from the silver staging views (the single source of truth for
validation rules), copies rejected rows into quality.quarantine_rows with one
row per (record, reason_code), and prints a breakdown.

Run AFTER `dbt build`:
    python -m data_quality.load_quarantine

Idempotent: UNIQUE (source, record_key, reason_code) + ON CONFLICT DO NOTHING.
Bronze is never deleted or rewritten; quarantine is a copy for triage.
"""

from __future__ import annotations

import sys
from pathlib import Path

import psycopg2
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# (logical source name, silver view, SQL expression for the natural record key)
STAGING_SOURCES: list[tuple[str, str, str]] = [
    (
        "open_meteo_air_quality",
        "silver.stg_open_meteo_air_quality",
        "latitude::text || ':' || longitude::text || ':' || observed_at_utc::text",
    ),
    (
        "open_meteo_weather_archive",
        "silver.stg_open_meteo_weather_archive",
        "latitude::text || ':' || longitude::text || ':' || observed_at_utc::text",
    ),
    (
        "open_meteo_elevation",
        "silver.stg_open_meteo_elevation",
        "latitude::text || ':' || longitude::text",
    ),
    (
        "openaq_locations",
        "silver.stg_openaq_locations",
        "coalesce(native_location_id::text, 'null')",
    ),
    (
        "openaq_latest",
        "silver.stg_openaq_latest",
        "coalesce(native_location_id::text, 'null') || ':' || "
        "coalesce(parameter_name, 'null') || ':' || coalesce(observed_at_utc::text, 'null')",
    ),
    (
        "openaq_measurements",
        "silver.stg_openaq_measurements",
        "coalesce(native_sensor_id::text, 'null') || ':' || "
        "coalesce(parameter_name, 'null') || ':' || coalesce(observed_at_utc::text, 'null')",
    ),
    (
        "open_meteo_monsoon_archive",
        "silver.stg_open_meteo_monsoon_archive",
        "site_key || ':' || observed_at_utc::text",
    ),
]

REASON_DETAIL_SQL = """
    case reason_code
        when 'NULL_OBSERVED_AT' then 'Observation timestamp is NULL'
        when 'FUTURE_OBSERVED_AT' then 'Observation > fetched_at + 2 hours (forecast hour)'
        when 'NON_FINITE_MEASURE' then 'NaN or Infinity in a numeric measure'
        when 'NEGATIVE_PM25' then 'PM2.5 < 0 ug/m3'
        when 'PM25_OUT_OF_RANGE' then 'PM2.5 > 1000 ug/m3'
        when 'NEGATIVE_PM10' then 'PM10 < 0 ug/m3'
        when 'PM10_OUT_OF_RANGE' then 'PM10 > 2000 ug/m3'
        when 'US_AQI_OUT_OF_RANGE' then 'US AQI outside [0, 500]'
        when 'NEGATIVE_RAINFALL' then 'Rainfall/precipitation < 0 mm'
        when 'RAINFALL_OUT_OF_RANGE' then 'Rainfall/precipitation > 1000 mm'
        when 'NEGATIVE_MEASUREMENT' then 'OpenAQ value < 0'
        when 'ELEVATION_OUT_OF_RANGE' then 'Elevation outside [-500, 9000] m'
        when 'MISSING_COORDINATES' then 'Latitude or longitude is NULL'
        when 'MISSING_NATIVE_ID' then 'Vendor location id is NULL'
        when 'MISSING_PARAMETER' then 'Sensor parameter name not found in OpenAQ location catalog'
        when 'SOIL_MOISTURE_OUT_OF_RANGE' then 'Soil moisture outside [0, 1] m3/m3'
        when 'GRID_SNAP_TOO_FAR' then 'Snapped grid coordinate >0.5 deg from requested site'
        else 'See dq_flags in the silver view'
    end
"""


def _connect():
    load_dotenv(ROOT / "infra" / ".env")
    import os

    return psycopg2.connect(
        host=os.getenv("POSTGRES_HOST", "localhost"),
        port=int(os.getenv("POSTGRES_PORT", "5432")),
        dbname=os.getenv("POSTGRES_DB", "hazard"),
        user=os.getenv("POSTGRES_USER", "hazard"),
        password=os.getenv("POSTGRES_PASSWORD", "hazard"),
    )


def main() -> None:
    ddl = (Path(__file__).parent / "quarantine_ddl.sql").read_text(encoding="utf-8")

    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(ddl)
            for source_name, view, key_expr in STAGING_SOURCES:
                # Allowlisted view and key expression from STAGING_SOURCES only.
                cur.execute(
                    f"""
                    INSERT INTO quality.quarantine_rows
                        (source, record_key, reason_code, reason_detail, raw_record, ingest_id)
                    SELECT %s,
                           ({key_expr})::text,
                           flag.reason_code,
                           {REASON_DETAIL_SQL},
                           to_jsonb(t),
                           t.ingest_id
                    FROM {view} AS t
                    CROSS JOIN LATERAL unnest(t.dq_flags) AS flag(reason_code)
                    WHERE cardinality(t.dq_flags) > 0
                    ON CONFLICT (source, record_key, reason_code) DO NOTHING
                    """,
                    (source_name,),
                )
                print(f"[quarantine] scanned {view}: {cur.rowcount} new rows")

            print("\nQuarantined rows by reason_code:")
            cur.execute(
                "SELECT reason_code, count(*) FROM quality.quarantine_rows "
                "GROUP BY 1 ORDER BY 2 DESC, 1"
            )
            rows = cur.fetchall()
            if rows:
                for code, n in rows:
                    print(f"  {code:<28} {n}")
            else:
                print("  (none — all silver rows passed validation)")

        conn.commit()


if __name__ == "__main__":
    main()
