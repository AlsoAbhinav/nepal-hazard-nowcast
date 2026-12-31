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
- Scheduled retraining is wired into Airflow (`nepal_hazard_daily`, tasks
  `train_pm25` and `train_flood`); manual `python -m ml.train` remains available
  from `.venv` on the host.

---

# Phase 5 — Nepal rainfall-trigger flood/landslide model

Local, $0 ML on **real** gated archive rainfall from
`gold.fct_monsoon_daily_rainfall` (source `open_meteo_monsoon_archive`, Open-Meteo
ERA5-Land archive for 10 monsoon-prone Nepal district reference points).

## Prediction targets & scope

No verified landslide-occurrence inventory is ingested, so rainfall labels are **not** used as proxy landslide labels. Instead, the model targets the **meteorological trigger** associated with flash floods and monsoon landslides:

1. **Classification (`heavy_rain_next`)**: will total precipitation on calendar
   day `t+1` (00:00–24:00 UTC) reach `>= threshold_mm` (default **25.0 mm/day**)?
   - Why 25 mm? In our pulled window, median daily rain is ~4 mm and the 90th
     percentile is ~27.6 mm, so 25 mm isolates genuinely heavy rain days (~12%
     of all site-days). Testing 50 mm gave only 37 training positives (~1% of
     train) — too sparse for a stable classifier on this dataset. It is our
     **explicit model trigger threshold**, not an official DFO warning category.
2. **Regression (`target_rain_next_mm`)**: expected rainfall in mm on day `t+1`.

Risk bands in the API/UI are **model probability bands** on
`prob_heavy_rain` (`low` <0.20, `moderate` 0.20–0.50, `high` 0.50–0.80, `extreme`
>=0.80). They are not official alerts.

## Observation window and historical backfill

Our first pull only covered `2026-05-31..2026-12-27` (211 days). An 80/20
chronological split on that window puts the holdout in **Nov–Dec dry season**,
where heavy-rain days are near zero and classifier AUC becomes vacuous.

So we backfilled `2025-06-01..2026-05-30` (`--start-date`/`--end-date` on
`collectors.run_collect`) so both monsoon 2025 and monsoon 2026 are present:
`gold.fct_monsoon_daily_rainfall` now has **5,750 daily rows** over **575 UTC days**
(`2025-06-01` → `2026-12-27`), 10 sites, 0 partial days (`hour_count = 24` for all).

For supervised train/test we cap feature dates at `--supervised-end-date`
(default `2026-09-30`) so the chronological holdout tests **late monsoon 2026**
rather than winter, while serving also scores the latest dates in gold.

## Leakage rules (tested in `tests/test_flood.py`)

- All 22 features at `(site, date=t)` use only observations from `<= t`:
  current rain/wet-hours/temp/soil moisture, rain lags 1/2/3d, rolling sums
  3/7/14d (min_periods=window), Antecedent Precipitation Index
  `API_t = decay * API_{t-1} + rain_t` at decay 0.85 and 0.93, soil moisture
  lag/3d change, temp 1d change, grid lat/lon/elevation, cyclical day-of-year.
- Target uses `shift(-1)` **within each site** and is NaN unless the next row is
  literally `rain_date + 1 day` (never bridges a missing day).
- `chronological_split` splits on **unique dates globally across all 10 sites**
  (never shuffled rows, never per-site random dates) with a **1-day target
  embargo**: last train target date `<` first test feature date, so not even a
  calendar day's observed rain is shared between train targets and test features.
- Feature causality is unit-tested by mutating all rows after a cutoff date to
  extreme values and asserting earlier features do not change.

## Hard gates before training

`ml/train_flood.py` runs **two** probes via `data_quality.check_gate.run_probe`:
1. `data_quality/data_quality_probe.sql` → `41 PASS / 0 SKIP / 0 FAIL`
2. `data_quality/monsoon_probe.sql` → `6 PASS / 0 SKIP / 0 FAIL` (kept separate
   from the 41-check probe to keep the core gate's check count fixed).

Training refuses to run (`SystemExit`) if either reports `FAIL > 0`.

## Verified results (2026-12-29)

Split (after dropping first 13 warm-up days per site and last unlabelled day):
- Train: **3,780 rows** (feature dates `2025-06-14` → `2026-06-26`)
- Test: **950 rows** (feature dates `2026-06-28` → `2026-09-30`)
- Heavy-rain (`>= 25 mm`) base rate: **train 6.24%** (236/3780 positives) vs
  **test 24.32%** (~231/950 positives — real inter-season / inter-annual monsoon
  regime shift, nearly 4× jump in event rate).

Classification (candidates `logreg` and `lgbm` compared on test PR-AUC; `prior`
is a climatological baseline, not eligible to win):

| Model | PR-AUC | ROC-AUC | Brier | Brier skill vs train prior |
|---|---:|---:|---:|---:|
| `prior` (train climatology DummyClassifier) | 0.243 | 0.500 | 0.2167 | 0.000 |
| **`logreg` (selected)** | **0.408** | **0.692** | **0.1712** | **+0.210** |
| `lgbm` (early-stopped on train monsoon slice, 20 trees) | 0.368 | 0.670 | 0.1934 | +0.108 |

- Precision / recall / F1 at fixed `0.5` cutoff for `logreg`: precision **0.583**
  (21 TP / 15 FP), recall **0.091** (21 TP / 210 FN), F1 **0.157**. A 0.5 cutoff
  is conservative when probabilities are calibrated to a ~24% event rate; max
  predicted probability inside the monsoon holdout reaches **0.877**.
- Regression (`target_rain_next_mm`, candidates `ridge` and `lgbm` compared on
  test MAE; `persistence` = today's rain predicts tomorrow's rain):

| Model | MAE (mm) | RMSE (mm) | R² |
|---|---:|---:|---:|
| `persistence` (baseline) | 11.927 | 19.223 | -0.321 |
| **`ridge` (selected)** | **10.064** | **15.663** | **0.123** |
| `lgbm` (`regression_l1`, optimizes MAE not MSE) | 10.557 | 17.185 | -0.056 |

  Ridge beats persistence MAE by **15.6%** (`(11.927 - 10.064) / 11.927`) and is
  the only model with positive R² against the test-period mean. Negative R² for
  persistence makes physical sense: daily monsoon rain variance (std ~19 mm
  around the mean, driven by heavy tail up to 173.5 mm) is poorly predicted by
  yesterday's total alone (`yesterday=80mm → today=0mm` squaring errors).
  `lgbm` regression was trained on `regression_l1` (MAE objective), so its RMSE
  is not expected to beat squared-error-optimal linear regression.

`ml.flood_model_runs` keeps **2** rows on this machine (run history, never
truncated): an initial experiment (with `class_weight="balanced"`, retained to document the Brier degradation below) and the final run served by
`ORDER BY trained_at_utc DESC LIMIT 1` (`run_id` tied to MLflow
`5a2a955bf39b417fbb8b698b19953f6b`).

### Model selection findings

1. **Linear/regularized models beat tuned-trees here.** Across an unseen
   monsoon regime shift (train base rate 6.24%, test 24.32%), LightGBM overfits
   monsoon-2025 patterns. Selection by PR-AUC (not accuracy, which a model
   predicting "no heavy rain" 76% of the time would game) picks `logreg`.
2. **Calibration vs class imbalance.** An initial experiment used
   `class_weight="balanced"` on logistic regression: PR-AUC was still 0.408,
   but Brier ballooned to **0.392** (worse than doing nothing). Balanced class
   weights re-weight the log-loss intercept toward a 50/50 prior — fine for
   ranking a rare class in some tasks, wrong when you publish
   `prob_heavy_rain` as a probability. The final models use **unweighted log-loss**
   and LightGBM tree count is early-stopped (`early_stopping(50)`) on a monsoon
   validation block *inside train* (`2025-08-17..2025-09-30`), then refit on all
   train data (`lgbm_best_iteration` recorded in `metrics`).
3. **SHAP model vs serving model are labelled separately.** Probability scores
   served to the map come from the selected winner (`logreg`). SHAP in the UI is
   computed with `shap.TreeExplainer` on the **LGBM classifier** (labelled "LGBM
   reference drivers (SHAP)" in the UI and `shap_model: "lgbm_classifier"` in
   `metrics`) so we have a consistent tree-attribution reference.

Top 10 LGBM SHAP features: `rain_sum_mm`, `rain_sum_3d`, `day_cos`, `day_sin`,
`wet_hours`, `temp_mean_c`, `longitude`, `rain_lag_1d`,
`soil_moisture_subsurface_mean`, `temp_diff_1d`.

MLflow run ID: `5a2a955bf39b417fbb8b698b19953f6b`
(experiment `nepal-flood-rainfall-trigger`).
Published: **5,620** site-day rows in `ml.fct_flood_risk` (PK `(site_key, target_date)`,
idempotent upsert) and run metadata in `ml.flood_model_runs`.
Unit tests: `python -m pytest -q` → **24 passed**.

## Run

```powershell
python -m collectors.run_collect --source nepal_monsoon --days 14
dbt build --project-dir warehouse --profiles-dir warehouse
python -m data_quality.load_quarantine
python -m ml.train_flood
python -m serving.cache_warmer
```

## Known limitations (rainfall-trigger model)

- Predicts **rainfall trigger** in UTC 24-hour buckets, not landslide occurrence,
  river discharge, dam releases, or local slope failure — no hydrological
  routing or susceptibility (slope/lithology) layers are modelled yet.
- ERA5-Land is gridded (~9 km, snapped grid coordinates — `latitude`/`longitude`
  in `silver.stg_open_meteo_monsoon_archive` differ slightly from the requested
  district HQ coordinate), not rain-gauge truth, and is **hindcast archive**
  (available with ~2–5 day lag; latest scored target date reflects archive
  availability, not necessarily tomorrow relative to wall-clock today).
- `elevation_m` is Open-Meteo grid-cell elevation, not exact point station height.
- SHAP explains the LGBM reference classifier, not the selected `logreg` winner
  (stated explicitly in UI).

---

# Phase 6 — Automated gated retraining in Airflow

Both models now retrain automatically inside `nepal_hazard_daily` (Airflow
container `hazard-airflow:2.10.5`, LocalExecutor):

```
quality_gate (41-check + 6-check monsoon probes)
  -> freshness_check (data_quality/check_freshness.py, --max-age-hours 6)
  -> train_pm25   (python -m ml.train)
  -> train_flood  (python -m ml.train_flood)
  -> grant_roles  (scripts/grant_roles.sql)
  -> warm_cache   (python -m serving.cache_warmer)
```

Key properties:

- **Hard data gates before fitting**: `quality_gate` must pass both probes and
  `freshness_check` must confirm all 4 required collectors polled within 6 hours.
  Both trainers *also* re-run their SQL probes internally before fitting.
- **Sequential trainers**: `train_pm25` then `train_flood` share one MLflow
  file store; running them in series avoids concurrent MLflow file-store
  metadata writes.
- **MLflow store separation (cross-OS artifact URIs)**: MLflow's local file
  store persists an absolute `file://` `artifact_location` in each experiment's
  `meta.yaml`. A store created on Windows (`file:///R:/Data%20...`) therefore
  fails `mlflow.log_artifact` inside a Linux container (`Permission denied:
  '/R:'` — hit and verified during the first Phase 6 Airflow run). Host runs
  keep `ml/mlruns`; Airflow runs set
  `MLFLOW_TRACKING_URI=file:///opt/airflow/ml/mlruns-airflow`
  (`ml/mlruns-airflow/` on host, gitignored). Inspect either store with
  `mlflow ui --backend-store-uri ml/mlruns-airflow` (or `ml/mlruns`).
- **Shared outputs despite separate MLflow metadata**:
  - Model bundles, SHAP CSV/PNG and `metrics.json` are written **directly** to
    `ml/artifacts/` and `ml/artifacts/flood/` via `joblib`/`write_text`, which
    are bind-mounted (`../ml:/opt/airflow/ml`) — Airflow-produced bundles
    overwrite the exact same host paths serving/API docs reference.
  - Postgres scores and run rows (`ml.fct_pm25_nowcast`, `ml.model_runs`,
    `ml.fct_flood_risk`, `ml.flood_model_runs`) are shared by both host and
    Airflow runs, keyed by the respective `mlflow_run_id`.
  - `ml/mlruns-airflow` is also why Compose sets `GIT_PYTHON_REFRESH=quiet`
    (the slim Airflow image has no `git` binary or mounted `.git` directory).
- **Idempotent Postgres writeback**: `ml.fct_pm25_nowcast`, `ml.model_runs`,
  `ml.fct_flood_risk`, `ml.flood_model_runs` use `ON CONFLICT DO UPDATE` (or PK
  insert for run IDs), so Airflow task retries never duplicate score rows. Run
  tables (`ml.model_runs`, `ml.flood_model_runs`) accumulate run history;
  serving always reads the latest `ORDER BY trained_at_utc DESC LIMIT 1`.
- **Role grants before cache warm / API reads**: `grant_roles` re-applies
  `SELECT` grants on `ml` to `hazard_app` (the API's read-only role) and
  `analyst` before `warm_cache` rebuilds the Redis snapshot (`TTL 3600s`).

