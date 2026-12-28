"""Open-Meteo collector (no API key needed).

We use Open-Meteo for three kinds of structured data:
- Air quality (PM2.5/PM10/ozone/...) — hourly, includes historical archive
- Weather (rainfall/temperature/wind/...) — forecast + archive
- Elevation — static lookup for lat/lon points

All endpoints return JSON with parallel arrays (time + variables), which is
easy to normalize into rows in the silver layer.

Docs:
- https://open-meteo.com/en/docs/air-quality-api
- https://open-meteo.com/en/docs
- https://open-meteo.com/en/docs/historical-weather-api
"""

from __future__ import annotations

from typing import Any

from collectors.common.http import TokenBucket, get_json

# Open-Meteo is generous but we still behave politely.
OPEN_METEO_BUCKET = TokenBucket(capacity=30, refill_per_second=2.0)

KATHMANDU = {"latitude": 27.7172, "longitude": 85.3240, "name": "Kathmandu"}


def fetch_air_quality(
    *,
    latitude: float,
    longitude: float,
    start_date: str,
    end_date: str,
    hourly: list[str] | None = None,
) -> dict[str, Any]:
    """Hourly air-quality data for a point. Dates are YYYY-MM-DD."""
    hourly = hourly or ["pm2_5", "pm10", "carbon_monoxide", "nitrogen_dioxide", "ozone", "sulphur_dioxide", "us_aqi"]
    return get_json(
        "https://air-quality-api.open-meteo.com/v1/air-quality",
        params={
            "latitude": latitude,
            "longitude": longitude,
            "hourly": ",".join(hourly),
            "start_date": start_date,
            "end_date": end_date,
            "timezone": "UTC",
        },
        bucket=OPEN_METEO_BUCKET,
        timeout=30,
    )


def fetch_weather_archive(
    *,
    latitude: float,
    longitude: float,
    start_date: str,
    end_date: str,
    hourly: list[str] | None = None,
) -> dict[str, Any]:
    """Historical hourly weather (rainfall/temp/etc). Dates are YYYY-MM-DD."""
    hourly = hourly or ["precipitation", "rain", "temperature_2m", "relative_humidity_2m", "wind_speed_10m"]
    return get_json(
        "https://archive-api.open-meteo.com/v1/archive",
        params={
            "latitude": latitude,
            "longitude": longitude,
            "hourly": ",".join(hourly),
            "start_date": start_date,
            "end_date": end_date,
            "timezone": "UTC",
        },
        bucket=OPEN_METEO_BUCKET,
        timeout=45,
    )


def fetch_elevation(*, latitudes: list[float], longitudes: list[float]) -> dict[str, Any]:
    """Elevation in meters for one or more points."""
    return get_json(
        "https://api.open-meteo.com/v1/elevation",
        params={
            "latitude": ",".join(str(x) for x in latitudes),
            "longitude": ",".join(str(x) for x in longitudes),
        },
        bucket=OPEN_METEO_BUCKET,
        timeout=30,
    )
