"""Phase 1 collector runner.

Examples:
  python -m collectors.run_collect --source open_meteo_aq --days 7
  python -m collectors.run_collect --source openaq --days 3
  python -m collectors.run_collect --source all --days 3

This script is intentionally boring: fetch -> write raw bronze -> update watermark.
No transformation here. Transformation belongs in dbt (silver/gold).
"""

from __future__ import annotations

import argparse
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Allow `python collectors/run_collect.py` from repo root.
ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from dotenv import load_dotenv

from collectors.common.raw_writer import write_raw_batch
from collectors.common.watermark import WatermarkStore, utc_now_iso
from collectors.sources import monsoon_sites, open_meteo, openaq


def _load_env() -> None:
    # Allow running from repo root. infra/.env is our single local config.
    root = Path(__file__).resolve().parents[1]
    load_dotenv(root / "infra" / ".env")


def _default_dates(days: int) -> tuple[str, str]:
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=days)
    return start.isoformat(), end.isoformat()


def run_open_meteo_aq(days: int, wm: WatermarkStore) -> None:
    start_date, end_date = _default_dates(days)
    payload = open_meteo.fetch_air_quality(
        latitude=open_meteo.KATHMANDU["latitude"],
        longitude=open_meteo.KATHMANDU["longitude"],
        start_date=start_date,
        end_date=end_date,
    )
    rows = len((payload.get("hourly") or {}).get("time") or [])
    result = write_raw_batch(
        source="open_meteo_air_quality",
        endpoint="/v1/air-quality",
        request_params={"lat": open_meteo.KATHMANDU["latitude"], "lon": open_meteo.KATHMANDU["longitude"], "start": start_date, "end": end_date},
        payload=payload,
        row_count=rows,
    )
    wm.set("open_meteo_air_quality", end_date)
    print(f"[open_meteo_aq] rows={rows} inserted={result.inserted} sha={result.payload_sha256[:12]} file={result.local_path}")


def run_open_meteo_weather(days: int, wm: WatermarkStore) -> None:
    # Archive API has a small delay; use yesterday as end to be safe.
    end = datetime.now(timezone.utc).date() - timedelta(days=2)
    start = end - timedelta(days=days)
    payload = open_meteo.fetch_weather_archive(
        latitude=open_meteo.KATHMANDU["latitude"],
        longitude=open_meteo.KATHMANDU["longitude"],
        start_date=start.isoformat(),
        end_date=end.isoformat(),
    )
    rows = len((payload.get("hourly") or {}).get("time") or [])
    result = write_raw_batch(
        source="open_meteo_weather_archive",
        endpoint="/v1/archive",
        request_params={"lat": open_meteo.KATHMANDU["latitude"], "lon": open_meteo.KATHMANDU["longitude"], "start": start.isoformat(), "end": end.isoformat()},
        payload=payload,
        row_count=rows,
    )
    wm.set("open_meteo_weather_archive", end.isoformat())
    print(f"[open_meteo_weather] rows={rows} inserted={result.inserted} sha={result.payload_sha256[:12]} file={result.local_path}")


def run_open_meteo_elevation(wm: WatermarkStore) -> None:
    # A tiny static lookup — proves the pattern; later we'll do district centroids.
    lat, lon = open_meteo.KATHMANDU["latitude"], open_meteo.KATHMANDU["longitude"]
    payload = open_meteo.fetch_elevation(latitudes=[lat], longitudes=[lon])
    result = write_raw_batch(
        source="open_meteo_elevation",
        endpoint="/v1/elevation",
        request_params={"lat": lat, "lon": lon},
        payload=payload,
        row_count=len(payload.get("elevation") or []),
    )
    wm.set("open_meteo_elevation", utc_now_iso())
    print(f"[open_meteo_elevation] inserted={result.inserted} sha={result.payload_sha256[:12]} file={result.local_path}")


def run_openaq(days: int, wm: WatermarkStore) -> None:
    # 1) Discover locations in Nepal (1 request)
    locations = openaq.discover_nepal_locations(limit=100)
    loc_results = locations.get("results") or []
    write_raw_batch(
        source="openaq_locations",
        endpoint="/v3/locations",
        request_params={"iso": "NP", "limit": 100},
        payload=locations,
        row_count=len(loc_results),
    )
    print(f"[openaq] locations={len(loc_results)}")

    # 2) Latest readings for up to 5 locations (keeps us well under 60/min)
    for loc in loc_results[:5]:
        loc_id = loc["id"]
        latest = openaq.get_location_latest(loc_id)
        latest_rows = len(latest.get("results") or [])
        write_raw_batch(
            source="openaq_latest",
            endpoint=f"/v3/locations/{loc_id}/latest",
            request_params={"location_id": loc_id},
            payload=latest,
            row_count=latest_rows,
        )
        print(f"[openaq] latest location_id={loc_id} rows={latest_rows}")

    # 3) Optional small measurement backfill for first sensor we can find
    datetime_from, datetime_to = openaq.default_backfill_window(days=min(days, 3))
    sensor_id = None
    for loc in loc_results:
        for sensor in loc.get("sensors") or []:
            if sensor.get("id"):
                sensor_id = sensor["id"]
                break
        if sensor_id:
            break

    if sensor_id:
        measurements = openaq.get_sensor_measurements(
            sensor_id,
            datetime_from=datetime_from,
            datetime_to=datetime_to,
            limit=1000,
        )
        m_rows = len(measurements.get("results") or [])
        write_raw_batch(
            source="openaq_measurements",
            endpoint=f"/v3/sensors/{sensor_id}/measurements",
            request_params={"sensor_id": sensor_id, "datetime_from": datetime_from, "datetime_to": datetime_to},
            payload=measurements,
            row_count=m_rows,
        )
        print(f"[openaq] measurements sensor_id={sensor_id} rows={m_rows} window={datetime_from}..{datetime_to}")
    else:
        print("[openaq] no sensor found in location discovery payload; skipped measurements")

    wm.set("openaq", utc_now_iso())


def run_nepal_monsoon(
    days: int,
    wm: WatermarkStore,
    start_date: str | None = None,
    end_date: str | None = None,
) -> None:
    """Phase 5: hourly rainfall/soil-moisture archive for 10 Nepal monsoon sites.

    Open-Meteo archive calls are chunked to <=120 days per batch so payloads
    stay a few MB and natural-key dedupe in silver absorbs overlapping windows.
    start_date/end_date (YYYY-MM-DD) allow explicit historical backfills.
    """
    chunk_days = 120
    end = datetime.strptime(end_date, "%Y-%m-%d").date() if end_date else datetime.now(timezone.utc).date() - timedelta(days=2)
    start = datetime.strptime(start_date, "%Y-%m-%d").date() if start_date else end - timedelta(days=days)
    cursor = start
    while cursor <= end:
        chunk_end = min(cursor + timedelta(days=chunk_days - 1), end)
        payload = monsoon_sites.fetch_monsoon_archive(
            start_date=cursor.isoformat(),
            end_date=chunk_end.isoformat(),
        )
        if len(payload) != len(monsoon_sites.MONSOON_SITES):
            raise RuntimeError(
                f"expected {len(monsoon_sites.MONSOON_SITES)} point payloads, got {len(payload)}"
            )
        rows = sum(len((p.get("hourly") or {}).get("time") or []) for p in payload)
        result = write_raw_batch(
            source="open_meteo_monsoon_archive",
            endpoint="/v1/archive",
            request_params={
                "lat": ",".join(str(s["lat"]) for s in monsoon_sites.MONSOON_SITES),
                "lon": ",".join(str(s["lon"]) for s in monsoon_sites.MONSOON_SITES),
                "start": cursor.isoformat(),
                "end": chunk_end.isoformat(),
                "sites": monsoon_sites.MONSOON_SITES,
            },
            payload=payload,
            row_count=rows,
        )
        print(
            f"[nepal_monsoon] {cursor}..{chunk_end} rows={rows} "
            f"inserted={result.inserted} sha={result.payload_sha256[:12]}"
        )
        cursor = chunk_end + timedelta(days=1)
    wm.set("open_meteo_monsoon_archive", max(wm.get("open_meteo_monsoon_archive") or "", end.isoformat()))


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Nepal Hazard Nowcast collectors")
    parser.add_argument(
        "--source",
        choices=[
            "open_meteo_aq", "open_meteo_weather", "open_meteo_elevation",
            "nepal_monsoon", "openaq", "all",
        ],
        default="all",
    )
    parser.add_argument("--days", type=int, default=7, help="lookback window in days (kept small for safety)")
    parser.add_argument("--start-date", type=str, default=None, help="YYYY-MM-DD start override (nepal_monsoon backfill)")
    parser.add_argument("--end-date", type=str, default=None, help="YYYY-MM-DD end override (nepal_monsoon backfill)")
    parser.add_argument("--optional", action="store_true", help="skip cleanly if the source is not configured (e.g. no OpenAQ key)")
    args = parser.parse_args()

    _load_env()
    root = Path(__file__).resolve().parents[1]
    wm = WatermarkStore(root / "data" / "state" / "watermarks.json")

    # MinIO endpoint default for local docker compose (used by raw_writer best-effort upload)
    os.environ.setdefault("MINIO_ENDPOINT", "localhost:9000")
    os.environ.setdefault("MINIO_BUCKET", "hazard-bronze")

    if args.source in ("open_meteo_aq", "all"):
        run_open_meteo_aq(args.days, wm)
    if args.source in ("open_meteo_weather", "all"):
        run_open_meteo_weather(args.days, wm)
    if args.source in ("open_meteo_elevation", "all"):
        run_open_meteo_elevation(wm)
    if args.source == "nepal_monsoon":
        run_nepal_monsoon(args.days, wm, start_date=args.start_date, end_date=args.end_date)
    if args.source in ("openaq", "all"):
        try:
            run_openaq(args.days, wm)
        except Exception as exc:
            if args.source == "all" or args.optional:
                print(f"[openaq] skipped: {exc}")
            else:
                raise

    print("\nDone. Check:")
    print("  - data/bronze/ for raw JSON files")
    print("  - Postgres: SELECT source, count(*), max(fetched_at) FROM bronze.raw_ingest GROUP BY 1;")
    print("  - data/state/watermarks.json")


if __name__ == "__main__":
    main()
