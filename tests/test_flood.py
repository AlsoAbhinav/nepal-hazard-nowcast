"""Unit tests for Phase 5 rainfall-trigger features and leakage rules."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pandas.testing as pdt
import pytest

from ml.flood_features import (
    FEATURE_COLUMNS,
    antecedent_precipitation_index,
    build_flood_features,
    chronological_split,
    risk_band,
)


def _synthetic_panel(n_days: int = 120, sites: tuple[str, ...] = ("s1", "s2")) -> pd.DataFrame:
    rng = np.random.default_rng(7)
    rows = []
    start = pd.Timestamp("2025-06-01")
    for s in sites:
        for i in range(n_days):
            rows.append({
                "site_key": s,
                "district": s.upper(),
                "rain_date": start + pd.Timedelta(days=i),
                "rain_sum_mm": float(rng.gamma(0.8, 8.0)),
                "rain_max_hour_mm": float(rng.gamma(0.8, 2.0)),
                "wet_hours": int(rng.integers(0, 12)),
                "temp_mean_c": 20.0,
                "soil_moisture_surface_mean": 0.3,
                "soil_moisture_subsurface_mean": 0.35,
                "latitude": 27.7,
                "longitude": 85.3,
                "elevation_m": 1300.0,
            })
    return pd.DataFrame(rows)


def test_no_target_or_future_columns_in_features():
    assert not any(
        c.startswith("target") or c.startswith("heavy_rain_next") or c.startswith("actual_")
        for c in FEATURE_COLUMNS
    )


def test_api_converges_and_respects_decay():
    api = antecedent_precipitation_index(np.full(200, 10.0), decay=0.85)
    assert api[0] == 10.0
    assert api[-1] == pytest.approx(10.0 / (1 - 0.85), rel=1e-6)


def test_features_are_causal_under_future_tampering():
    raw = _synthetic_panel()
    base = build_flood_features(raw, threshold_mm=25.0)
    tampered = raw.copy()
    tampered.loc[tampered["rain_date"] >= "2025-08-01", "rain_sum_mm"] = 9999.0
    tampered.loc[tampered["rain_date"] >= "2025-08-01", "soil_moisture_surface_mean"] = 1.0
    after = build_flood_features(tampered, threshold_mm=25.0)

    b_sub = base[base["rain_date"] < "2025-08-01"][FEATURE_COLUMNS].reset_index(drop=True)
    a_sub = after[after["rain_date"] < "2025-08-01"][FEATURE_COLUMNS].reset_index(drop=True)
    pdt.assert_frame_equal(b_sub, a_sub)


def test_target_never_bridges_missing_calendar_days():
    raw = _synthetic_panel(n_days=60)
    # Drop 2025-07-01 for site s1 -> 2025-06-30 must NOT get target from 2025-07-02.
    raw = raw[~((raw["site_key"] == "s1") & (raw["rain_date"] == "2025-07-01"))].reset_index(drop=True)
    out = build_flood_features(raw)
    row_0630 = out[(out["site_key"] == "s1") & (out["rain_date"] == "2025-06-30")].iloc[0]
    assert np.isnan(row_0630["target_rain_next_mm"])


def test_chronological_split_has_no_shared_dates_between_train_targets_and_test_features():
    raw = _synthetic_panel(n_days=200)
    feats = build_flood_features(raw).dropna(subset=["target_rain_next_mm", "rain_sum_14d"])
    train, test = chronological_split(feats, test_fraction=0.2)
    assert train["target_date"].max() < test["rain_date"].min()
    assert train["rain_date"].max() < test["rain_date"].min()


def test_risk_band_boundaries():
    assert risk_band(0.0) == "low"
    assert risk_band(0.1999) == "low"
    assert risk_band(0.2) == "moderate"
    assert risk_band(0.5) == "high"
    assert risk_band(0.8) == "extreme"
