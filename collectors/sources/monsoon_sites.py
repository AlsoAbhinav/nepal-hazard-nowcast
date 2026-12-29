"""Phase 5 monsoon monitoring sites in Nepal (rainfall-trigger hazard model).

Points are district reference coordinates in monsoon landslide/flood-prone
districts (Ilam and Taplejung in the east, Kaski/Lamjung/Gorkha in the central
west, Sindhupalchok/Dolakha/Rasuwa/Sindhuli in the central belt, Kathmandu
valley). Open-Meteo snaps each request to its ERA5-Land grid cell and returns
`latitude`/`longitude` and `elevation` for the snapped cell; silver stores both
the grid coordinate and the requested site mapping (order-aligned).

Coordinates are approximate district reference points (not village centroids).
Rainfall is ERA5-Land gridded reanalysis from Open-Meteo — a physical hazard
driver, NOT a calibrated rain-gauge network and NOT official DFO warnings.
"""

from __future__ import annotations

from typing import Any

from collectors.sources import open_meteo

MONSOON_HOURLY_VARS = [
    "precipitation",
    "rain",
    "temperature_2m",
    "soil_moisture_0_to_7cm",
    "soil_moisture_7_to_28cm",
]

MONSOON_SITES: list[dict[str, Any]] = [
    {"site_key": "kathmandu",    "district": "Kathmandu",    "lat": 27.7172, "lon": 85.3240},
    {"site_key": "sindhupalchok", "district": "Sindhupalchok", "lat": 27.78,   "lon": 85.68},
    {"site_key": "dolakha",      "district": "Dolakha",      "lat": 27.66,   "lon": 86.05},
    {"site_key": "rasuwa",       "district": "Rasuwa",       "lat": 28.10,   "lon": 85.29},
    {"site_key": "gorkha",       "district": "Gorkha",       "lat": 28.00,   "lon": 84.63},
    {"site_key": "lamjung",      "district": "Lamjung",      "lat": 28.23,   "lon": 84.38},
    {"site_key": "kaski",        "district": "Kaski",        "lat": 28.21,   "lon": 84.09},
    {"site_key": "ilam",         "district": "Ilam",         "lat": 26.91,   "lon": 87.93},
    {"site_key": "taplejung",    "district": "Taplejung",    "lat": 27.35,   "lon": 87.68},
    {"site_key": "sindhuli",     "district": "Sindhuli",     "lat": 27.25,   "lon": 85.97},
]


def fetch_monsoon_archive(
    *,
    start_date: str,
    end_date: str,
    sites: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Fetch multi-point hourly archive. Open-Meteo returns a list of payloads
    (one per requested point, in the same order) when given comma-separated
    coordinates."""
    sites = sites or MONSOON_SITES
    return open_meteo.get_json(
        "https://archive-api.open-meteo.com/v1/archive",
        params={
            "latitude": ",".join(str(s["lat"]) for s in sites),
            "longitude": ",".join(str(s["lon"]) for s in sites),
            "hourly": ",".join(MONSOON_HOURLY_VARS),
            "start_date": start_date,
            "end_date": end_date,
            "timezone": "UTC",
        },
        bucket=open_meteo.OPEN_METEO_BUCKET,
        timeout=90,
    )
