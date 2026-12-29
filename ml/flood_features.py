"""Phase 5 features for the Nepal rainfall-trigger flood/landslide model.

What we predict (from gold.fct_monsoon_daily_rainfall):
  1. Classification: will TOMORROW's 24h rain (00:00-24:00 UTC, day t+1) exceed
     `threshold_mm` (default 25 mm)? Ground truth is REAL observed archive rain,
     NOT invented landslide labels.
  2. Regression: expected rainfall in mm on day t+1 (`target_rain_next_mm`).

Causality contract:
  - Every feature at row (site, date=t) uses ONLY observations from <= end of day t.
  - Targets (`target_rain_next_mm`, `heavy_rain_next`) are NEVER in FEATURE_COLUMNS.
  - Missing calendar days never bridge a target: target_rain_next_mm is set to NaN
    unless t+1 is literally the next calendar day for that site.
  - `chronological_split` splits on UNIQUE dates across all sites together (never
    random rows, never per-site shuffled dates) and leaves a 1-day embargo so no
    calendar day's rainfall appears in both train targets and test features.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

THRESHOLD_MM_DEFAULT = 25.0

FEATURE_COLUMNS = [
    "rain_sum_mm",
    "rain_max_hour_mm",
    "wet_hours",
    "rain_lag_1d",
    "rain_lag_2d",
    "rain_lag_3d",
    "rain_sum_3d",
    "rain_sum_7d",
    "rain_sum_14d",
    "api_085",
    "api_093",
    "soil_moisture_surface_mean",
    "soil_moisture_subsurface_mean",
    "soil_moisture_surface_lag_1d",
    "soil_moisture_surface_diff_3d",
    "temp_mean_c",
    "temp_diff_1d",
    "elevation_m",
    "latitude",
    "longitude",
    "day_sin",
    "day_cos",
]


def antecedent_precipitation_index(rain: np.ndarray, decay: float) -> np.ndarray:
    """API_t = decay * API_{t-1} + rain_t (starting from API_0 = rain_0).

    Exponentially decays past rainfall so wet antecedent catchments stay "primed".
    decay=0.85 ~ 6.7 day memory; decay=0.93 ~ 14 day memory.
    """
    out = np.empty(len(rain), dtype=float)
    acc = 0.0
    for i, val in enumerate(rain):
        v = 0.0 if np.isnan(val) else float(val)
        acc = decay * acc + v
        out[i] = acc
    return out


def load_monsoon_daily(engine, end_date: str | None = None) -> pd.DataFrame:
    sql = """
        SELECT site_key, district, rain_date, hour_count,
               rain_sum_mm, rain_max_hour_mm, wet_hours,
               temp_mean_c, soil_moisture_surface_mean, soil_moisture_subsurface_mean,
               latitude, longitude, elevation_m
        FROM gold.fct_monsoon_daily_rainfall
    """
    params = {}
    if end_date is not None:
        sql += " WHERE rain_date <= %(end_date)s"
        params["end_date"] = end_date
    sql += " ORDER BY site_key, rain_date"
    return pd.read_sql(sql, engine, params=params)


def build_flood_features(df: pd.DataFrame, threshold_mm: float = THRESHOLD_MM_DEFAULT) -> pd.DataFrame:
    """Attach causal features and next-day targets per site."""
    out = df.sort_values(["site_key", "rain_date"]).copy().reset_index(drop=True)
    out["rain_date"] = pd.to_datetime(out["rain_date"])
    g = out.groupby("site_key", sort=False)

    for lag in (1, 2, 3):
        out[f"rain_lag_{lag}d"] = g["rain_sum_mm"].shift(lag)
    for window in (3, 7, 14):
        out[f"rain_sum_{window}d"] = g["rain_sum_mm"].transform(
            lambda s, w=window: s.rolling(w, min_periods=w).sum()
        )
    out["api_085"] = g["rain_sum_mm"].transform(
        lambda s: antecedent_precipitation_index(s.to_numpy(dtype=float), 0.85)
    )
    out["api_093"] = g["rain_sum_mm"].transform(
        lambda s: antecedent_precipitation_index(s.to_numpy(dtype=float), 0.93)
    )
    out["soil_moisture_surface_lag_1d"] = g["soil_moisture_surface_mean"].shift(1)
    out["soil_moisture_surface_diff_3d"] = (
        out["soil_moisture_surface_mean"] - g["soil_moisture_surface_mean"].shift(3)
    )
    out["temp_diff_1d"] = out["temp_mean_c"] - g["temp_mean_c"].shift(1)

    doy = out["rain_date"].dt.dayofyear
    out["day_sin"] = np.sin(2 * np.pi * doy / 365.25)
    out["day_cos"] = np.cos(2 * np.pi * doy / 365.25)

    # Next-day target: only valid if the next row for this site is literally t+1.
    next_date = g["rain_date"].shift(-1)
    next_rain = g["rain_sum_mm"].shift(-1)
    is_next_day = (next_date - out["rain_date"]) == pd.Timedelta(days=1)
    out["target_date"] = out["rain_date"] + pd.Timedelta(days=1)
    out["target_rain_next_mm"] = np.where(is_next_day, next_rain, np.nan)
    out["heavy_rain_next"] = np.where(
        out["target_rain_next_mm"].isna(),
        np.nan,
        (out["target_rain_next_mm"] >= threshold_mm).astype(float),
    )
    return out


def supervised_frame(features: pd.DataFrame, end_date: str | None = "2026-09-30") -> pd.DataFrame:
    """Training/holdout rows: complete 14-day warmup and non-null next-day target.

    end_date caps the supervised FEATURE date so the chronological holdout stays
    inside the monsoon window (2026-06..2026-09) rather than dry winter days.
    """
    out = features.dropna(subset=["rain_sum_14d", "target_rain_next_mm"]).copy()
    if end_date is not None:
        out = out[out["rain_date"] <= pd.Timestamp(end_date)]
    return out.reset_index(drop=True)


def chronological_split(
    df: pd.DataFrame,
    date_col: str = "rain_date",
    test_fraction: float = 0.2,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Chronological split by unique calendar date with a 1-day target embargo.

    For 1-day-ahead targets, a training row at (cut - 1) has its target on `cut`,
    which is the first test FEATURE date (its daily rain is known at end of `cut`).
    To guarantee `max(train target_date) < min(test feature rain_date)`, the last
    training feature date must be <= cut - 2 days.
    """
    dates = np.sort(df[date_col].unique())
    if len(dates) < 10:
        raise ValueError("need at least 10 distinct dates for chronological split")
    cut_idx = int(len(dates) * (1 - test_fraction))
    cut_date = pd.Timestamp(dates[cut_idx])
    train_max_feature_date = cut_date - pd.Timedelta(days=2)
    train = df[df[date_col] <= train_max_feature_date].copy()
    test = df[df[date_col] >= cut_date].copy()
    if train.empty or test.empty:
        raise ValueError("chronological split produced an empty train or test set")
    return train, test


def risk_band(prob: float) -> str:
    """Model probability bands — NOT official DFO warnings."""
    if prob < 0.2:
        return "low"
    if prob < 0.5:
        return "moderate"
    if prob < 0.8:
        return "high"
    return "extreme"
