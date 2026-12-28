# Phase 4a — Kathmandu air-quality nowcast model

Local, $0 ML on **real** gated data from `gold.fct_hourly_air_quality`.

## Prediction targets

One hour ahead, for the Kathmandu Valley grid point `(27.7172, 85.3240)`:

- `pm2_5_next`: PM2.5 (µg/m³) at hour `t + 1`
- `us_aqi_next`: US AQI at hour `t + 1` → mapped to `predicted_aqi_category`
  using the exact same CASE breakpoints as `gold.fct_hourly_air_quality`

Every feature at hour `t` uses **only** data available at or before `t`
(current pollutants, 1/2/3/6/12/24h PM2.5 lags, causal 3/6/24h rolling means,
rainfall/temperature/wind, cyclical hour and day-of-week). The test
`test_features_never_use_future_rows` in `tests/test_ml_features.py` tampers
with future rows and asserts earlier features are unchanged.

The split is **chronological 80/20** (never shuffled), so holdout metrics
reflect forecasting forward in time, not interpolation.

## Hard gate before training

`ml/train.py` calls `data_quality.check_gate.run_probe()` first and exits with
`SystemExit(1)` if `FAIL > 0`. An ungated batch never reaches the model.

## Run

```powershell
# from repo root, .venv active
python -m ml.train
python -m serving.cache_warmer
```

`python -m ml.train` does all of the following in one pass:

1. Runs the 41-check SQL gate (`0 FAIL` required).
2. Reads `gold.fct_hourly_air_quality` via `ml/features.py`.
3. Compares three models per target on the same chronological holdout:
   - **Persistence** (sklearn-compatible baseline: next hour = current hour)
   - **Ridge** (`sklearn`: median impute → scale → ridge)
   - **LightGBM** (early stopping on a chronological inner validation tail,
     then refit on the full train split)
4. Selects the **actual winner by holdout MAE** per target and publishes those
   predictions — no forced model if a baseline wins.
5. Logs params/metrics/artifacts to local MLflow (`ml/mlruns`, experiment
   `nepal-air-quality-nowcast`), computes SHAP `TreeExplainer` mean |SHAP|
   ranking and bar chart (`ml/artifacts/shap_bar.png`, `shap_importance.csv`).
6. Writes idempotently to Postgres (`ON CONFLICT DO UPDATE`):
   - `ml.model_runs` — one row per training run with holdout metrics
   - `ml.fct_pm25_nowcast` — last 168 scored hours, including the final
     next-hour forecast (its `actual_pm25` is `NULL` until observed).

`hazard_app` has SELECT-only on `ml` via `scripts/grant_roles.sql`.

## Verified run (2026-12-27)

History pulled through the existing Phase 1 collectors (real internet data):

| Collector command | Bronze rows | Payload sha256 (first 12) |
|---|---|---|
| `python -m collectors.run_collect --source open_meteo_aq --days 92` | 2232 | `139323e6f92f` |
| `python -m collectors.run_collect --source open_meteo_weather --days 90` | 2184 | `a99911359e59` |

After `dbt build` + `load_quarantine`: `gold.fct_hourly_air_quality` has
**2226 hourly rows**, 93 distinct days, span `2026-09-26 00:00 UTC` →
`2026-12-27 17:00 UTC`, PM2.5 range `4.1–134.6 µg/m³`;
gate `41 PASS / 0 SKIP / 0 FAIL`.

Holdout (`1780` train / `445` test rows, last 20% in time):

| Target | Persistence MAE | Ridge MAE | LightGBM MAE | LightGBM RMSE | LightGBM R² | Selected |
|---|---|---|---|---|---|---|
| `pm2_5_next` | 8.725 | 7.034 | **5.397** | 9.087 | 0.916 | `lgbm` |
| `us_aqi_next` | **0.438** | 1.423 | 0.467 | — | — | `persistence` |

On AQI, LightGBM did **not** beat persistence on
the near-constant AQI series, so persistence is published for AQI.
The PM2.5 model reduces MAE by 3.328 µg/m³ (38.1%) vs persistence.

Top 10 SHAP features (mean |SHAP|) for the PM2.5 model:
`pm2_5`, `pm10`, `hour_sin`, `sulphur_dioxide`, `pm2_5_roll_mean_24h`,
`hour_cos`, `pm2_5_diff_1h`, `us_aqi`, `temperature_2m_c`, `pm2_5_lag_24h`.

MLflow run ID: `de40d889890c4a66ac3d79b01d2612d8`.
Published: `168` rows in `ml.fct_pm25_nowcast`, `1` row in `ml.model_runs`.
Unit tests: `python -m pytest -q` → `16 passed`.

## Known limitations

- ~93 days of hourly history from one grid point: enough to demonstrate the
  end-to-end ML lifecycle, **not** enough for a production public-health alert.
- Open-Meteo air quality is a model-assimilated gridded product, not a
  calibrated ground reference station; OpenAQ ground sensors are joined in
  `silver.int_openaq_observations` but are sparse in this window.
- No monsoon flood/landslide training yet (Phase 5), and retraining is manual
  until Phase 6 wires it into Airflow.
