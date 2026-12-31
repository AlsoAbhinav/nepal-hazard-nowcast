# Phase 4a — Kathmandu air-quality nowcast model

Local, $0 ML on **real** gated data from `gold.fct_hourly_air_quality`.

## Prediction targets

One hour ahead, for the Kathmandu Valley grid point `(27.7172, 85.3240)`:

- `pm2_5_next`: PM2.5 (µg/m³) at hour `t + 1`
- `us_aqi_next`: Open-Meteo's `us_aqi` value at hour `t + 1` → mapped to
  `predicted_aqi_category` using the exact same category CASE cutoffs
  (`≤50/≤100/≤150/≤200/≤300/else`) as `gold.fct_hourly_air_quality` and
  `ml/features.py:aqi_category_from_us_aqi` (also exported as
  `aqiCategoryFromAqi` in `serving/api/src/aqi.ts`).

### Important: `us_aqi` is a ~24h-smoothed source series (why the AQI target is flat)

Open-Meteo's `us_aqi` field behaves like a **~24-hour rolling mean of PM2.5 mapped
to AQI**, not an instantaneous hourly AQI. Measured on 121 live Kathmandu hours:
concentration implied by `us_aqi` had **MAE 1.07 µg/m³** vs a 24h PM2.5 rolling
mean, and computed AQI matched source `us_aqi` **within 2 AQI units on 100% of
121 hours**. During `2026-12-30T21:00Z` → `2026-12-31T08:00Z`, hourly PM2.5 fell
`102.2 → 29.0 µg/m³` while raw `us_aqi` stayed `153..159`.

Consequences (all kept transparent, nothing hidden or faked):
- `ml/train.py` genuinely trains `us_aqi_next` on that smoothed `us_aqi` target and
  selects by min holdout MAE (so `predicted_us_aqi` and `predicted_aqi_category` in
  Postgres describe that smoothed source target — on Dec 31 `predicted_us_aqi ≈ 157`
  even when `predicted_pm25 ≈ 29.5`). Notice the tiny AQI MAEs (`0.36–0.44`) and
  R² `~0.996` are a symptom of predicting a 24h-smoothed series that barely changes
  hour to hour, not extraordinary skill at fast AQI swings.
- The React dashboard (`serving/web/src/aqi.ts`) and PDF brief
  (`serving/api/src/aqi.ts` + `brief.ts`) **additionally compute US AQI directly
  from PM2.5** (`usAqiFromPm25` on both `actual_pm25`/`pm2_5` and
  `predicted_pm25`) using the **2024 US EPA PM2.5 concentration breakpoints**
  (`0.0–9.0`→0–50 … `225.5–325.4`→301–500; effective 2024-05-06 Good cutoff
  `9.0` vs pre-2024 `12.0` µg/m³), PM2.5 **truncated down to 0.1 µg/m³**
  (`Math.floor((pm25 + 1e-9) * 10) / 10`), **capped at AQI 500 (`hazardous`)**
  above `325.4 µg/m³`, `null` for negative/non-finite input, returning `snake_case`
  category keys (`good`, `moderate`, `unhealthy_for_sensitive_groups`,
  `unhealthy`, `very_unhealthy`, `hazardous`, `unknown`).
- Derived badges are labeled **"US AQI (from PM2.5, 2024 EPA)"** (not official EPA
  NowCast — EPA breakpoints are defined on 24h averages with NowCast weighting for
  real-time reporting). Raw `us_aqi` / `predicted_us_aqi` stay visible and are
  labeled **24h-smoothed** source values.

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
   - `ml.model_runs` — one row per training run (`run_id` = MLflow run ID), never truncated
   - `ml.fct_pm25_nowcast` — upserts `--hours-to-publish` (**default 168**) most
     recent scored feature hours on PK `(location_key, target_at_utc)`, including
     the final next-hour forecast (its `actual_pm25` is `NULL` until observed).
     Because PK is `(location_key, target_at_utc)` rather than `run_id`, overlapping
     hours are overwritten and non-overlapping older tail hours from earlier runs
        remain in the table (currently **254 rows**: 168 from `a181a2df…` + 86 older
     non-overlapping rows from `de40d889…`). Both `cache_warmer.py` and the NestJS
     Postgres fallback read `ORDER BY target_at_utc DESC LIMIT 168`, so API
     `history` is always **168** hours drawn from the most recent target window
     (all 168 verified `run_id = a181a2df…` on 2026-12-31).

`hazard_app` has SELECT-only on `ml` via `scripts/grant_roles.sql`.

## Latest verified run served live (2026-12-31 07:51 UTC — currently in Redis/Postgres)

MLflow run ID **`a181a2df6f5f489ca7d8880547c2da7f`** (`trained_at_utc`
`2026-12-31T07:51:27Z`), run manually from the **Windows host `.venv`**
(`python -m ml.train` — verified in MLflow `meta.yaml` `artifact_uri:
file:///R:/.../ml/mlruns/...` and source tag
`R:\Data Internship\nepal-hazard-nowcast\ml\train.py`, status FINISHED). Host runs
write MLflow metadata to `ml/mlruns` while writing model bundles,
`ml/artifacts/metrics.json`, and Postgres `ml.model_runs`/`ml.fct_pm25_nowcast`
to the exact same paths/tables as Airflow runs; `serving.cache_warmer` then loaded
this run into Redis. (`ml.model_runs` has **4** rows: Dec 27 host `de40d889…`,
Dec 31 Airflow `e44e86d67814…` at 05:53 UTC and `161c85fab32c…` at 05:55 UTC — both
in `ml/mlruns-airflow` — and this Dec 31 host run `a181a2df…`.)

- Gate before fit: **41 PASS / 0 SKIP / 0 FAIL**.
- Split: **1,849 train / 462 test** chronological rows (80/20).
- Full holdout metrics from `ml/artifacts/metrics.json` (verified 2026-12-31):

| Target | Metric | Persistence | Ridge | LightGBM | Selected |
|---|---|---:|---:|---:|---|
| `pm2_5_next` (µg/m³) | MAE | 8.768 | 7.138 | **5.501** | **`lgbm`** |
| `pm2_5_next` | RMSE | 14.058 | 10.655 | **9.213** | |
| `pm2_5_next` | R² | 0.792 | 0.880 | **0.911** | |
| `us_aqi_next` (smoothed source target) | MAE | 0.444 | 0.950 | **0.360** | **`lgbm`** |
| `us_aqi_next` | RMSE | 0.713 | 1.165 | **0.481** | |
| `us_aqi_next` | R² | 0.991 | 0.976 | **0.996** | |

- PM2.5 MAE improves over persistence by **3.267 µg/m³ (37.3%)**
  (`(8.768 - 5.501) / 8.768`).
- Top 10 SHAP features for PM2.5 model (`pm2_5` strongest): `pm2_5`, `pm10`,
  `hour_sin`, `sulphur_dioxide`, `hour_cos`, `pm2_5_roll_mean_24h`, `pm2_5_diff_1h`,
  `us_aqi`, `temperature_2m_c`, `pm2_5_lag_24h`.
- Live verification: `/api/nowcast` reports `model.run_id =
  a181a2df6f5f489ca7d8880547c2da7f`, 168 `history` rows (all `run_id = a181a2df…`),
  `latest_observation` from `gold.fct_hourly_air_quality`, and derived PM2.5 AQI
  computed on the frontend/PDF; `pytest -q` on 2026-12-31 → **41 passed**.

## Verified run (2026-12-27 — historical run `de40d889`, superseded as latest by later retrains)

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
Published at that time: `168` rows in `ml.fct_pm25_nowcast` (86 non-overlapping hours
from this run remain in the table today alongside the latest run's 168), `1` row in
`ml.model_runs` at the time (`4` rows accumulated by 2026-12-31).
Unit tests at that time: `python -m pytest -q` → `16 passed` (now **41 passed**).
Here persistence beat LightGBM on `us_aqi_next` (`0.438` vs `0.467`); by Dec 31
(`a181a2df…`) LightGBM beat persistence (`0.360` vs `0.444`) — model selection
follows whichever candidate has the lowest holdout MAE on that run's window.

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

Risk bands in `ml/flood_features.py:risk_band` and the API/UI are **model probability
bands** on `prob_heavy_rain`: `low` `<0.20`, `moderate` `>=0.20 and <0.50` (UI label
**Watch**), `high` `>=0.50 and <0.80` (UI label **High**), `extreme` `>=0.80` (UI label
**Very high**). They are not official alerts.

## Observation window and historical backfill

Our first pull only covered `2026-05-31..2026-12-27` (211 days). An 80/20
chronological split on that window puts the holdout in **Nov–Dec dry season**,
where heavy-rain days are near zero and classifier AUC becomes vacuous.

So we backfilled `2025-06-01..2026-05-30` (`--start-date`/`--end-date` on
`collectors.run_collect`) so both monsoon 2025 and monsoon 2026 are present:
`gold.fct_monsoon_daily_rainfall` now has **5,750 daily rows** over **575 UTC days**
(`2025-06-01` → `2026-12-27`), 10 sites, 0 partial days (`hour_count = 24` for all).

For supervised train/test we cap feature dates at `--supervised-end-date`
(default `2026-09-30`, filter `rain_date <= end_date` in `supervised_frame`) so the
chronological holdout tests **late monsoon 2026** rather than winter, while serving
also scores the latest dates in gold.

**Fresh-database caveat (important):** because the default `--supervised-end-date`
is the fixed date `2026-09-30`, running only `nepal_hazard_daily` (`--days 14`
monsoon pull) or the bounded `nepal_hazard_backfill` DAG (`days` max 30 relative to
today) on a **brand-new empty database** after late October 2026 yields **0**
supervised rows (`rain_date` all after `2026-09-30`, and fewer than 13 warm-up +
10 minimum split dates anyway). Bootstrap a fresh DB with an explicit historical
window first, e.g.:
`python -m collectors.run_collect --source nepal_monsoon --start-date 2025-06-01 --end-date 2026-09-30`
(or pass `--supervised-end-date <YYYY-MM-DD>` matching your chosen monsoon season to
`python -m ml.train_flood`). `chronological_split` (`ml/flood_features.py`) also
requires at least **10** distinct feature dates after the 13-day `rain_sum_14d`
warm-up drop and requires non-empty train and test splits.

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

## Verified results (holdout metrics first measured 2026-12-29; reproduced identically in latest run `12caee90354b` on 2026-12-31)

Because `--supervised-end-date` defaults to `2026-09-30`, later retrains (including
the currently served 2026-12-31 07:51 UTC run) evaluate on the **exact same train/test
feature window**, so the holdout metrics below are byte-identical in
`ml/artifacts/flood/metrics.json` today — only `run_id` / `mlflow_run_id` and the
serving rows for dates after `2026-09-30` change between runs.

Split (after dropping first 13 warm-up days per site and last unlabelled day):
- Train: **3,780 rows** (feature dates `2025-06-14` → `2026-06-26`)
- Test: **950 rows** (feature dates `2026-06-28` → `2026-09-30`)
- Heavy-rain (`>= 25 mm`) base rate: **train 6.24%** (236/3780 positives) vs
  **test 24.32%** (231/950 positives — real inter-season / inter-annual monsoon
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

`ml.flood_model_runs` keeps full run history (`run_id` 12-hex PK + `mlflow_run_id`
column, never truncated; **5 rows** as of 2026-12-31, up from 2 at Phase 5 landing),
verified directly from Postgres and MLflow `meta.yaml` stores:

| DB `run_id` | MLflow `mlflow_run_id` | Trained (UTC) | Origin / MLflow store | Role |
|---|---|---|---|---|
| `4f9ffdb4f9e8` | `cbb710f0acf64dbc8c9112af5b313d6d` | 2026-12-29 15:24:15 | Host `.venv` (`ml/mlruns`) | Initial `class_weight="balanced"` experiment (Brier 0.392 finding) |
| `133d8fba7a23` | `5a2a955bf39b417fbb8b698b19953f6b` | 2026-12-29 15:26:45 | Host `.venv` (`ml/mlruns`) | Phase 5 landing run |
| `8722f17362b8` | `a101e02d15c64ef1bf9784ad24807d0b` | 2026-12-31 05:53:29 | Airflow (`ml/mlruns-airflow`) | Intermediate Airflow run |
| `2e09463e1653` | `2206051b4bb745328a9f7810cf37d0b1` | 2026-12-31 05:55:41 | Airflow (`ml/mlruns-airflow`) | Phase 6 05:55 UTC Airflow clean run |
| **`12caee90354b`** | **`6246738419bf48f1a559f73563f85258`** | **2026-12-31 07:51:40** | **Host `.venv` (`ml/mlruns`)** | **Latest serving run (`ORDER BY trained_at_utc DESC LIMIT 1`)** |

The latest run (`12caee90354b`, threshold `25.0 mm`) was trained by
`python -m ml.train_flood` on the host `.venv` and loaded into Redis by
`serving.cache_warmer`:
  DB window columns span first feature date to last target date
  (`train["rain_date"].min()` .. `train["target_date"].max()` in `ml/flood_writer.py`):
  `train_start = 2025-06-14`, `train_end = 2026-06-27` (train feature dates end
  `2026-06-26`; last target date is +1 day), `test_start = 2026-06-28`,
  `test_end = 2026-10-01` (test feature dates `2026-06-28`→`2026-09-30`).
  Holdout scores match the table below (`logreg` PR-AUC `0.4075`, `ridge` rain MAE
  `10.064 mm`).
- **`ml.fct_flood_risk` upsert semantics**: PK `(site_key, target_date)` with
  `ON CONFLICT (site_key, target_date) DO UPDATE`, so each run overwrites all scored
  target dates in its window. Currently **5,640 rows** (`target_date`
  `2025-06-15` → `2026-12-30` across 10 sites), all carrying `run_id =
  12caee90354b`. Serving selects `DISTINCT ON (site_key) ... ORDER BY site_key,
  target_date DESC` for the 10 site cards and groups `target_date >= max(target_date)
  - 150 days` for the timeline.
- **Concrete ERA5-Land archive-lag example (verified 2026-12-31)**: latest scored
  `observed_date` (feature day) is `2026-12-29` → `target_date` is `2026-12-30`,
  which was **already yesterday** relative to wall-clock `2026-12-31`. Because the
  UI compares `target_date` against Nepal's local calendar date and shows the
  `observed_date` → `target_date` pair, it states this is a hindcast/archive-lagged
  target day, never pretending it is tomorrow's live forecast.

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

Dec 29 MLflow run ID: `5a2a955bf39b417fbb8b698b19953f6b`
(experiment `nepal-flood-rainfall-trigger`); superseded as latest serving run by
`12caee90354b` / MLflow `6246738419bf48f1a559f73563f85258` above.
Published at Phase 5 landing: **5,620** site-day rows in `ml.fct_flood_risk` (PK
`(site_key, target_date)`, idempotent upsert; now **5,640** rows after archive days
advanced) and run metadata in `ml.flood_model_runs`.
Unit tests at that time: `python -m pytest -q` → **24 passed** (now **41 passed**).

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
    Airflow runs. `ml.model_runs.run_id` and `ml.fct_pm25_nowcast.run_id` hold the
    32-char `mlflow_run_id`; `ml.flood_model_runs` has a 12-hex `run_id` PK plus a
    separate `mlflow_run_id` column, and `ml.fct_flood_risk.run_id` stores that
    12-hex `run_id`.
  - `ml/mlruns-airflow` is also why Compose sets `GIT_PYTHON_REFRESH=quiet`
    (the slim Airflow image has no `git` binary or mounted `.git` directory).
- **Idempotent Postgres writeback**: `ml.fct_pm25_nowcast` (PK
  `(location_key, target_at_utc)`), `ml.model_runs` (PK `run_id`), `ml.fct_flood_risk`
  (PK `(site_key, target_date)`), `ml.flood_model_runs` (PK `run_id`) use
  `ON CONFLICT DO UPDATE`, so Airflow task retries never duplicate score rows.
  Fact tables accumulate non-overlapping older target timestamps/dates across runs
  (`ml.fct_pm25_nowcast` 254 rows; `ml.fct_flood_risk` 5,640 rows currently), and
  serving reads only the latest window (`ORDER BY target_at_utc DESC LIMIT 168`,
  `DISTINCT ON (site_key) ... target_date DESC`, and
  `ORDER BY trained_at_utc DESC LIMIT 1` on run tables).
- **Role grants before cache warm / API reads**: `grant_roles` re-applies
  `SELECT` grants on `ml` to `hazard_app` (the API's read-only role) and
  `analyst` before `warm_cache` rebuilds the Redis snapshot (`TTL 3600s`).

