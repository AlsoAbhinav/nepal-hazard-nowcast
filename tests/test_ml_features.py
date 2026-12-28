"""Phase 4 unit tests (pure pandas, no DB/network).

Run: pytest -q
The causality test is the important one: it proves no future row can leak into
a feature at hour t, which is the difference between a real nowcast and a
model that scores well in training and fails in production.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from ml.features import (
    FEATURE_COLUMNS,
    TARGETS,
    aqi_category_from_us_aqi,
    build_features,
    chronological_split,
)


def _synthetic_raw(n: int = 120) -> pd.DataFrame:
    idx = pd.date_range("2026-12-01", periods=n, freq="h", tz="UTC")
    return pd.DataFrame({
        "location_key": ["open_meteo:27.7172:85.324"] * n,
        "observed_at_utc": idx,
        "observed_date": idx.date,
        "observed_hour_utc": idx.hour,
        "pm2_5": np.linspace(20.0, 80.0, n),
        "pm10": np.linspace(30.0, 100.0, n),
        "carbon_monoxide": np.linspace(500.0, 900.0, n),
        "nitrogen_dioxide": np.linspace(10.0, 25.0, n),
        "ozone": np.linspace(40.0, 90.0, n),
        "sulphur_dioxide": np.linspace(5.0, 20.0, n),
        "us_aqi": np.linspace(70.0, 160.0, n),
        "aqi_category": ["moderate"] * n,
        "precipitation_mm": np.zeros(n),
        "rain_mm": np.zeros(n),
        "temperature_2m_c": np.linspace(12.0, 18.0, n),
        "relative_humidity_2m_pct": np.linspace(70.0, 50.0, n),
        "wind_speed_10m_kmh": np.linspace(4.0, 9.0, n),
        "elevation_m": [1400.0] * n,
        "rain_washout_flag": [0] * n,
    })


def test_target_is_strictly_next_hour():
    f = build_features(_synthetic_raw())
    pd.testing.assert_series_equal(
        f["pm2_5_next"].iloc[:-1].reset_index(drop=True),
        f["pm2_5"].iloc[1:].reset_index(drop=True),
        check_names=False,
    )
    assert pd.isna(f[list(TARGETS)].iloc[-1]).all()


def test_features_never_use_future_rows():
    raw = _synthetic_raw()
    tampered = raw.copy()
    tampered.loc[20:60, ["pm2_5", "pm10", "us_aqi", "rain_mm"]] = 999.0

    f1 = build_features(raw)
    f2 = build_features(tampered)
    pd.testing.assert_frame_equal(
        f1.iloc[:20][FEATURE_COLUMNS].reset_index(drop=True),
        f2.iloc[:20][FEATURE_COLUMNS].reset_index(drop=True),
    )
    # The target at hour 19 IS hour 20, so tampering must show up only there.
    assert f2["pm2_5_next"].iloc[19] == 999.0


def test_chronological_split_does_not_shuffle():
    f = build_features(_synthetic_raw())
    train, test = chronological_split(f, test_fraction=0.2)
    assert len(train) == 96 and len(test) == 24
    assert train["observed_at_utc"].max() < test["observed_at_utc"].min()


@pytest.mark.parametrize(
    ("aqi", "expected"),
    [
        (50, "good"),
        (51, "moderate"),
        (150, "unhealthy_for_sensitive_groups"),
        (200, "unhealthy"),
        (300, "very_unhealthy"),
        (301, "hazardous"),
        (None, "unknown"),
    ],
)
def test_aqi_category_matches_gold_sql(aqi, expected):
    assert aqi_category_from_us_aqi(aqi) == expected
