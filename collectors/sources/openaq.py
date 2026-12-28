"""OpenAQ v3 collector (Nepal).

Docs: https://docs.openaq.org
Auth: free API key as X-API-Key header (register at https://explore.openaq.org/register)
Limits: 60 requests/minute, 2000/hour. Be gentle.

What we pull in Phase 1:
- locations in Nepal (iso=NP) so we know which stations/sensors exist
- latest readings per location (small, good for "is it live?")
- optional: sensor measurements for a date window (for backfill)

Note: coordinates order in OpenAQ query params is lon,lat for the `coordinates`
param; we mostly use iso/bbox to avoid confusion.
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any

from collectors.common.http import TokenBucket, get_json

BASE_URL = "https://api.openaq.org/v3"
# 60/min = 1 per second. We stay a bit under the limit.
OPENAQ_BUCKET = TokenBucket(capacity=60, refill_per_second=1.0)


def _headers() -> dict[str, str]:
    key = os.getenv("OPENAQ_API_KEY", "").strip()
    if not key:
        raise RuntimeError(
            "OPENAQ_API_KEY is missing. Get a free key at "
            "https://explore.openaq.org/register and set it in infra/.env"
        )
    return {"X-API-Key": key}


def _get(path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    return get_json(
        f"{BASE_URL}{path}",
        params=params,
        headers=_headers(),
        bucket=OPENAQ_BUCKET,
        timeout=30,
    )


def discover_nepal_locations(limit: int = 100) -> dict[str, Any]:
    """List monitoring locations in Nepal."""
    return _get("/locations", params={"iso": "NP", "limit": limit, "page": 1})


def get_location_latest(location_id: int) -> dict[str, Any]:
    """Latest value per sensor at a location."""
    return _get(f"/locations/{location_id}/latest")


def get_location_sensors(location_id: int) -> dict[str, Any]:
    """Sensors for a location (useful to discover sensor ids/parameters)."""
    return _get(f"/locations/{location_id}/sensors")


def get_sensor_measurements(
    sensor_id: int,
    *,
    datetime_from: str,
    datetime_to: str,
    limit: int = 1000,
    page: int = 1,
) -> dict[str, Any]:
    """Raw measurements for one sensor in a time window.

    datetime_from/to are ISO-8601 strings, e.g. 2026-12-01T00:00:00Z
    """
    return _get(
        f"/sensors/{sensor_id}/measurements",
        params={
            "datetime_from": datetime_from,
            "datetime_to": datetime_to,
            "limit": limit,
            "page": page,
        },
    )


def default_backfill_window(days: int = 7) -> tuple[str, str]:
    """A small recent window — safe for first run and for the 2000/hr limit."""
    end = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    start = end - timedelta(days=days)
    return start.strftime("%Y-%m-%dT%H:%M:%SZ"), end.strftime("%Y-%m-%dT%H:%M:%SZ")
