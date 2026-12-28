"""Causal feature engineering for the 1-hour-ahead Kathmandu PM2.5 nowcast.

Source: gold.fct_hourly_air_quality (built from silver.int_kathmandu_hourly,
which already excludes quarantined rows). Every feature at hour t uses only
observations available at or before t; the target is the actual value at t+1.
That single rule is what keeps training honest for a time-series nowcast.
"""

from __future__ import annotations

import math

import pandas as pd

GOLD_SQL = """
SELECT
    location_key,
    observed_at_utc,
    observed_date,
    observed_hour_utc,
    pm2_5,
    pm10,
    carbon_monoxide,
    nitrogen_dioxide,
    ozone,
    sulphur_dioxide,
    us_aqi,
    aqi_category,
    precipitation_mm,
    rain_mm,
    temperature_2m_c,
    relative_humidity_2m_pct,
    wind_speed_10m_kmh,
    elevation_m,
    rain_washout_flag
FROM gold.fct_hourly_air_quality
ORDER BY location_key, observed_at_utc
"""

TARGETS = ("pm2_5_next", "us_aqi_next")

FEATURE_COLUMNS = [
    # current-hour measurements (known at prediction time t)
    "pm2_5", "pm10", "carbon_monoxide", "nitrogen_dioxide", "ozone",
    "sulphur_dioxide", "us_aqi",
    # PM2.5 history — lags and causal rolling windows
    "pm2_5_lag_1h", "pm2_5_lag_2h", "pm2_5_lag_3h", "pm2_5_lag_6h",
    "pm2_5_lag_12h", "pm2_5_lag_24h",
    "pm2_5_roll_mean_3h", "pm2_5_roll_mean_6h", "pm2_5_roll_mean_24h",
    "pm2_5_diff_1h",
    # weather (the rainfall <-> PM2.5 washout bridge)
    "rain_mm", "precipitation_mm", "rain_mm_roll_3h", "rain_mm_roll_24h",
    "temperature_2m_c", "relative_humidity_2m_pct", "wind_speed_10m_kmh",
    "elevation_m", "rain_washout_flag",
    # cyclical calendar features
    "hour_sin", "hour_cos", "dow_sin", "dow_cos",
]


def aqi_category_from_us_aqi(us_aqi: float) -> str:
    """Mirror gold.fct_hourly_air_quality's CASE expression exactly."""
    if pd.isna(us_aqi):
        return "unknown"
    if us_aqi <= 50:
        return "good"
    if us_aqi <= 100:
        return "moderate"
    if us_aqi <= 150:
        return "unhealthy_for_sensitive_groups"
    if us_aqi <= 200:
        return "unhealthy"
    if us_aqi <= 300:
        return "very_unhealthy"
    return "hazardous"


def load_gold_hourly(conn) -> pd.DataFrame:
    """Read gated gold hourly facts into a DataFrame."""
    return pd.read_sql_query(GOLD_SQL, conn)


def build_features(raw: pd.DataFrame) -> pd.DataFrame:
    """Return a continuous hourly frame with FEATURE_COLUMNS and TARGETS.

    Reindexing to an hourly grid makes `.shift(k)` mean exactly k hours even
    if an hour is missing in the source. Missing values stay NaN (LightGBM
    handles them natively; the sklearn pipeline imputes them).
    """
    if raw.empty:
        raise ValueError("gold.fct_hourly_air_quality is empty; run dbt build first")

    df = raw.copy()
    df["observed_at_utc"] = pd.to_datetime(df["observed_at_utc"], utc=True)
    df = df.sort_values("observed_at_utc")
    if df["location_key"].nunique() != 1:
        raise ValueError(
            "this nowcast targets one grid point; "
            f"got {df['location_key'].nunique()} location_key values"
        )

    hourly_index = pd.date_range(
        df["observed_at_utc"].min(), df["observed_at_utc"].max(), freq="h"
    )
    df = (
        df.set_index("observed_at_utc")
        .reindex(hourly_index)
        .rename_axis("observed_at_utc")
        .reset_index()
    )
    df["location_key"] = df["location_key"].ffill()
    # Reindex introduces NaN into boolean columns -> object dtype; LightGBM
    # requires numeric/bool dtypes, so keep this nullable flag as float.
    df["rain_washout_flag"] = df["rain_washout_flag"].astype("float64")

    for lag in (1, 2, 3, 6, 12, 24):
        df[f"pm2_5_lag_{lag}h"] = df["pm2_5"].shift(lag)
    for window in (3, 6, 24):
        df[f"pm2_5_roll_mean_{window}h"] = (
            df["pm2_5"].rolling(window, min_periods=1).mean()
        )
    df["pm2_5_diff_1h"] = df["pm2_5"] - df["pm2_5_lag_1h"]
    df["rain_mm_roll_3h"] = df["rain_mm"].rolling(3, min_periods=1).mean()
    df["rain_mm_roll_24h"] = df["rain_mm"].rolling(24, min_periods=1).mean()

    hour = df["observed_at_utc"].dt.hour
    dow = df["observed_at_utc"].dt.dayofweek
    df["hour_sin"] = (2 * math.pi * hour / 24).map(math.sin)
    df["hour_cos"] = (2 * math.pi * hour / 24).map(math.cos)
    df["dow_sin"] = (2 * math.pi * dow / 7).map(math.sin)
    df["dow_cos"] = (2 * math.pi * dow / 7).map(math.cos)

    # Next-hour targets. Never referenced by any feature above.
    df["pm2_5_next"] = df["pm2_5"].shift(-1)
    df["us_aqi_next"] = df["us_aqi"].shift(-1)
    return df


def chronological_split(
    df: pd.DataFrame, test_fraction: float = 0.2
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Split by time, never shuffled: first (1-test_fraction) train, rest holdout."""
    n = len(df)
    cut = int(n * (1 - test_fraction))
    if cut < 24 or n - cut < 24:
        raise ValueError(f"need at least 24 rows per split, got train={cut}, test={n - cut}")
    return df.iloc[:cut].copy(), df.iloc[cut:].copy()
