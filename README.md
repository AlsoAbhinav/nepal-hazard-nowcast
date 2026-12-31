# Nepal Hazard Nowcast

> A $0 near-real-time ELT + PostGIS warehouse with dual environmental risk models
> and a data-quality gate, built for Nepal's monsoon floods/landslides and
> Kathmandu Valley's air quality.

## The architecture in one sentence

APIs → immutable bronze raw files → dbt builds silver/gold tables in Postgres →
Airflow schedules runs → ML writes risk scores back to Postgres → Redis → API → React map.

## Public name and $0 hosting plan

**Recommended public name: Nepal Safety Watch.** It is short, easy to say and
spell out loud, and tells non-technical people immediately what it is about
(safety in Nepal - air and rain), without sounding like an official government
agency. The React dashboard and PDF brief now use this public name; the GitHub
repository slug (`nepal-hazard-nowcast`) and Python package/module names are
unchanged so existing links and imports keep working.

### $0 hosting options (recommendations - not yet deployed to a public URL)

We have not published a public URL yet, so no public link is claimed here. Two
honest ways to host it for **$0**:

1. **Full live site (live API, Redis, Postgres, on-demand PDF) - recommended if your laptop stays on:**
   run the `serving` Docker profile locally and put a free **Cloudflare Tunnel**
   in front of the web container only (`http://localhost:5173`).
   - Start: `docker compose --env-file infra/.env -f infra/docker-compose.yml --profile serving up -d --build`
   - Quick free test tunnel (gives a temporary `https://*.trycloudflare.com` URL):
     `cloudflared tunnel --url http://localhost:5173`
   - Named subdomain on your own domain: configure a Cloudflare Tunnel ingress
     rule pointing e.g. `safetywatch.yourdomain.com` to `http://localhost:5173`.
   - Why this works cleanly here: nginx inside `web` proxies `/api/*` and
     `/health` to the API container, and serves the app + `demo-snapshot.json`
     from the same origin - **no CORS needed, HTTPS provided by Cloudflare**.
   - Never expose Postgres, Redis, MinIO, or Airflow through the tunnel. They
     are already bound to `127.0.0.1` on the host (see `SECURITY.md`).
   - Limitation: if your laptop is off or asleep, the site goes offline.

2. **Always-on static site ($0, independent of your laptop): Cloudflare Pages or GitHub Pages.**
   - Build the SPA: `cd serving/web && npm ci && npm run build` (`base: './'` is
     configured in `vite.config.ts` so it works on both root domains and GitHub
     project subpaths like `/nepal-hazard-nowcast/`).
   - Publish `serving/web/dist` on **Cloudflare Pages** (suggested hostname:
     `nepal-safety-watch.pages.dev`) or **GitHub Pages** (suggested URL:
     `https://alsoabhinav.github.io/nepal-hazard-nowcast/`).
   - How data works on static hosting: `/api/nowcast` is not present, so the app
     automatically falls back to `demo-snapshot.json` (generated from a real
     pipeline snapshot, included in `serving/web/public/`) and clearly displays
     **"Source: Saved demo snapshot"** plus the snapshot's real timestamp. No fake
     "live" claim is shown.
   - To keep a static site fresh: regenerate `serving/web/public/demo-snapshot.json`
     from Redis after real pipeline runs (`serving/cache_warmer.py` output) and
     redeploy. Note: `/api/brief.pdf` is a live server feature - in static/demo
     mode the UI replaces the PDF button with a "View source on GitHub" link
     instead of showing a broken link.
   - Hybrid option (static frontend + live API): build `web` with
     `VITE_API_BASE=https://your-tunnel-host` and set `CORS_ORIGINS=https://your-pages-origin`
     on the API. Leave `CORS_ORIGINS` empty for same-origin deployments.

## Stack (all $0, runs locally on your laptop via Docker)

| Layer | Tool | Where it lives |
|---|---|---|
| Ingestion | Python collectors: OpenAQ + Open-Meteo (GDACS, NASA EONET, OSM Overpass are **planned**, not yet wired) | your laptop + Airflow container (Python) |
| Bronze (raw lake) | Envelope JSON files partitioned by `source/date` | MinIO object store (local Docker, bucket `hazard-bronze`) + `data/bronze/` mirror |
| Ingest + source of truth | `bronze.raw_ingest` (JSONB `payload` + `payload_sha256` + metadata) — **what dbt reads** | Postgres |
| Warehouse (silver/gold) | Typed dbt models / star schema (PostGIS) | PostgreSQL 15 + PostGIS (local Docker) |
| Quality | dbt tests + `data_quality_probe.sql` (41 checks) + `monsoon_probe.sql` (6 checks) + `check_freshness.py` poll-freshness gate | runs against Postgres / watermark state |
| Orchestration | Airflow (standalone, LocalExecutor; `warehouse_dbt` 1-slot pool + Postgres advisory lock on dbt builds) | local Docker (metadata in its own Postgres DB) |
| ML | LightGBM + scikit-learn baselines, MLflow tracking, SHAP (retrained in Airflow after gates) | Airflow container + local `.venv` |
| Serving | Redis, NestJS (`pdfkit` daily brief `GET /api/brief.pdf`), React + Leaflet | local Docker (`serving` profile) |

## Quickstart

```powershell
powershell -ExecutionPolicy Bypass -File scripts\bootstrap.ps1
```

This copies `infra/.env.example` → `infra/.env`, starts the stack with
`--wait`, and verifies PostGIS. Re-run it any time; it is idempotent.
After the first run, build the custom Airflow image once:
`docker compose --env-file infra\.env -f infra\docker-compose.yml build airflow`.

### Ports (defaults)

| Service | Host port |
|---|---|
| Postgres + PostGIS | 5432 |
| Redis | 6379 |
| MinIO/S3 API / console | 9000 / 9001 |
| Airflow UI | 8080 |
| pgAdmin (optional) | 5050 |
| NestJS API (Phase 4, `serving` profile) | 3000 |
| React + Leaflet map (Phase 4, `serving` profile) | 5173 |

Except for the web UI (`5173`), these ports are bound to `127.0.0.1` only by default (override with `BIND_ADDR` in `infra/.env`); see `SECURITY.md`.

Airflow `standalone` prints a generated admin password in its logs:
`docker compose --env-file infra\.env -f infra\docker-compose.yml logs airflow`

## Project status

- [x] **Foundation** — Docker Compose stack, PostGIS, least-privilege DB roles, bootstrap script
- [x] **Bronze ingestion** — OpenAQ + Open-Meteo collectors, payload SHA-256 dedupe, watermarks, regression tests
- [x] **dbt warehouse + quality gates** — PostGIS silver/gold models, quarantine loader, 41-check SQL quality probe
- [x] **Airflow orchestration** — custom Airflow image, daily DAG + bounded backfill DAG, hard quality-gate task
- [x] **Air-quality nowcast + serving** — PM2.5/AQI models, MLflow tracking, Redis snapshot, NestJS API, React/Leaflet map
- [x] **Monsoon heavy-rain model** — rainfall-trigger classification and rainfall regression for 10 Nepal sites (not official warnings or direct landslide labels)
- [x] **Phase 6 integration + serving brief** — gated automated retraining of both models in Airflow (13-task `nepal_hazard_daily`), dbt pool + advisory-lock serialization, poll-freshness gate, `pdfkit` daily brief (`GET /api/brief.pdf` + UI download link), expanded docs


## Warehouse build & quality gate

All commands from the repo root with `.venv` active:

```powershell
dbt debug --project-dir warehouse --profiles-dir warehouse
# Prefer the advisory-lock wrapper for builds so a host build can never collide
# with an Airflow dbt_build on <model>__dbt_tmp relations:
python scripts\run_dbt.py --target dev
python -m data_quality.load_quarantine
Get-Content data_quality\data_quality_probe.sql -Raw | `
  docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T postgres `
  psql -U hazard -d hazard
Get-Content scripts\grant_roles.sql -Raw | `
  docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T postgres `
  psql -U hazard -d hazard
```

What gets built in Postgres (Phase 2 scope — Phase 5 adds a 7th `stg_` model as a materialized silver table):
- `silver.stg_*` (6 views in Phase 2): typed rows from raw JSONB, natural-key dedupe, `dq_flags` + `is_quarantined`.
- `silver.int_*` (2 views): hourly rain↔PM2.5 alignment and unified OpenAQ PostGIS observations.
- `gold.dim_location`, `gold.fct_hourly_air_quality`, `gold.fct_daily_air_quality_summary` (3 tables).
- `quality.quarantine_rows`: rejected silver rows copied with reason codes (bronze stays immutable).
- `data_quality_probe.sql`: 41 checks → `N PASS / M SKIP / 0 FAIL` gate; `SKIP` means an optional
  source (weather archive / OpenAQ key) has not been pulled yet.
- Open-Meteo's `/v1/air-quality` returns **forecast hours for the rest of today**
  when `end_date=today`. Those future hours are flagged `FUTURE_OBSERVED_AT`,
  copied to `quality.quarantine_rows`, and excluded from gold — that's the quality
  gate doing its job on real vendor behaviour.

## Airflow orchestration (end-to-end gated ML in Phase 6)

All Docker commands from the repo root:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml build airflow
docker compose --env-file infra\.env -f infra\docker-compose.yml up -d --wait airflow
# Real scheduler run (uses warehouse_dbt pool + LocalExecutor):
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags trigger nepal_hazard_daily
```

`orchestration/dags/nepal_hazard_daily.py` runs **13 tasks**: 5 parallel collectors →
`dbt_build` (via `scripts/run_dbt.py`, Postgres advisory lock, `warehouse_dbt` 1-slot
pool) → `load_quarantine` → `quality_gate` (41-check + 6-check monsoon probes) →
`freshness_check` (poll timestamps in `data/state/watermarks.json`, not
`max(fetched_at)` which stalls on deduplicated payloads) → `train_pm25` →
`train_flood` → `grant_roles` → `warm_cache` (Redis snapshot TTL 3600s).

`nepal_hazard_backfill.py` is a manual, 30-day-capped backfill supporting
`open_meteo_aq`, `open_meteo_weather`, `openaq` and `nepal_monsoon`, sharing the
same dbt pool + advisory lock. Details: `orchestration/README.md`.

## Air-quality nowcast model & serving

Real 92/90-day history was collected through the Phase 1 collectors so the model
trains on **2,226 gated hourly rows** (93 days).

```powershell
python -m collectors.run_collect --source open_meteo_aq --days 92
python -m collectors.run_collect --source open_meteo_weather --days 90
dbt build --project-dir warehouse --profiles-dir warehouse
python -m data_quality.load_quarantine
python -m data_quality.check_gate
python -m ml.train
python -m serving.cache_warmer
docker compose --env-file infra\.env -f infra\docker-compose.yml --profile serving up -d --wait --build api web
```

`ml.train` refuses to run unless `check_gate` reports `0 FAIL`, uses causal
features + a chronological 80/20 split, compares persistence / Ridge / LightGBM,
tracks everything in local MLflow, explains PM2.5 with SHAP, and writes scores
back to `ml.fct_pm25_nowcast` + `ml.model_runs`. Details and real holdout
metrics: `ml/README.md` and `serving/README.md`.

Verified locally: PM2.5 next-hour MAE **5.397** (LightGBM) vs
**8.725** (persistence), RMSE 9.087, R² 0.916; AQI MAE **0.438**
(persistence won, so persistence was selected); `pytest -q` **16 passed**;
API + map healthy at `localhost:5173` with Redis and Postgres both OK.

## Monsoon heavy-rain model

Phase 5 adds the **rainfall-trigger flood/landslide product**:
10 monsoon-prone Nepal district reference points (Kathmandu, Sindhupalchok,
Dolakha, Rasuwa, Gorkha, Lamjung, Kaski, Ilam, Taplejung, Sindhuli) from the
Open-Meteo ERA5-Land archive (`precipitation`, `rain`, `temperature_2m`, two
soil-moisture depths). It predicts **next-day (t+1 UTC) heavy rain `>= 25 mm`**
and **expected 24h rainfall mm** — real future archive rainfall labels, not
invented landslide labels and not official DFO warnings.

```powershell
# One-time history backfill so holdout covers monsoon 2026 (not Nov-Dec dry season):
python -m collectors.run_collect --source nepal_monsoon --start-date 2025-06-01 --end-date 2026-05-30
# Daily rolling pull (also wired into Airflow DAG as task 5 of collectors):
python -m collectors.run_collect --source nepal_monsoon --days 14
dbt build --project-dir warehouse --profiles-dir warehouse
python -m data_quality.load_quarantine
python -m data_quality.check_gate
python -m data_quality.check_gate --probe data_quality\monsoon_probe.sql
python -m ml.train_flood
python -m serving.cache_warmer
docker compose --env-file infra\.env -f infra\docker-compose.yml --profile serving up -d --wait --build api web
# Open http://localhost:5173 and click "Flood / rainfall risk"
```

Verified results (2026-12-29):
- `silver.stg_open_meteo_monsoon_archive`: materialized **table** in `silver`
  (**138,000** hourly rows, 0 quarantined), grain `(site_key, observed_at_utc)`,
  `dq_flags` + `is_quarantined` (including `GRID_SNAP_TOO_FAR` >0.5° and
  soil-moisture bounds). Materialized table + `materialized` CTEs instead of a
  view because exploding multi-MB JSONB via `#>>` in a view re-evaluates
  expressions per reference and took >100s (initial 50,640-row table built in
  **0.62s**; full 60-item Airflow `dbt build` at 138k rows takes **11.92s**).
- `gold.fct_monsoon_daily_rainfall` (+ `gold.dim_monsoon_site`): **5,750** daily
  rows, **575** days (`2025-06-01` → `2026-12-27`), 10 sites, 0 partial 24h days.
  `dbt build` → **PASS=60 WARN=0 ERROR=0 SKIP=0** (14 models, 46 data tests).
- Gates: 41-check `data_quality_probe.sql` → `41 PASS / 0 SKIP / 0 FAIL` and
  6-check `monsoon_probe.sql` (`MN-01..06`) → `6 PASS / 0 SKIP / 0 FAIL`.
- Chronological split by global date with 1-day target embargo (supervised
  window capped at `2026-09-30` so holdout is monsoon, not dry winter):
  train **3,780 rows** (`2025-06-14..2026-06-26` features), test **950 rows**
  (`2026-06-28..2026-09-30` features).
- Heavy-rain classification (`>= 25 mm/24h`, base rate train 6.24% → test 24.32%):
  **`logreg` selected** — PR-AUC **0.408** vs prior **0.243** and LGBM **0.368**,
  ROC-AUC **0.692**, Brier **0.1712** (skill **+0.210** vs train-prior Brier 0.2167).
  Precision 0.583 / recall 0.091 at fixed 0.5 cutoff (conservative cutoff).
- 24h rainfall regression: **`ridge` selected** — MAE **10.064 mm** vs
  persistence **11.927 mm** (-15.6%) and LGBM 10.557 mm; RMSE 15.663 mm, R² **0.123**
  (persistence R² -0.321).
- Published **5,620** site-day rows to `ml.fct_flood_risk` (PK `(site_key, target_date)`)
  + run metrics to `ml.flood_model_runs`; MLflow run `5a2a955bf39b417fbb8b698b19953f6b`.
- `pytest -q` at Phase 5 → **24 passed** (causality/future-tamper, target gap safety,
  global-date split non-overlap, risk band boundaries; Phase 6 brings suite total to **37**).
- Airflow `nepal_hazard_daily` (9 tasks, unpaused): **9/9 tasks SUCCESS** on run
  `scheduled__2026-12-28T00:00:00+00:00` (all 9 finished 15:29–15:35 UTC on
  2026-12-29 after clearing an earlier concurrent-dbt retry; `dbt build --target
  docker` → **PASS=60**, `quality_gate` ran both 41-check and 6-check probes
  green, `grant_roles` succeeded).
- Serving: `cache_warmer` snapshot `bytes=62797`; `/api/nowcast` and new
  `/api/flood` verified on **both** Redis and Postgres fallback (10 sites,
  151-day timeline); React UI has Air/Flood toggle, risk-band markers/table,
  timeline chart and explicit non-official-warning disclaimer.
- Full model details and limitations: `ml/README.md`, `serving/README.md`.

## Phase 6 — Integration + serving proof (verified 2026-12-31)

All Phase 6 features run locally in Docker for $0 against live Open-Meteo / OpenAQ
APIs and the existing Postgres/Redis/MinIO services.

### 1. Gated automated retraining + cache refresh in Airflow

`nepal_hazard_daily` grew from 9 to **13 tasks**: the original 5 collectors →
`dbt_build` → `load_quarantine` → `quality_gate` (41-check + 6-check monsoon
probes) → **`freshness_check`** → **`train_pm25`** → **`train_flood`** →
`grant_roles` → **`warm_cache`**, with `max_active_runs=1` and `retries=2`
(`retry_delay=5m`).

- **Poll-freshness gate (`data_quality/check_freshness.py`)**: gates on
  `_polled_at[source]` in `data/state/watermarks.json` (stamped on every
  successful poll, even when bronze dedupes an unchanged payload), not
  `max(fetched_at)` which stalls on deduplicated batches. Default budget 6h;
  4 Open-Meteo sources required, `openaq` optional (`SKIP`, never `FAIL`).
  Watermark writes now use an inter-process lock file + unique temp file +
  `os.replace` so parallel collectors cannot lose each other's keys.
- **dbt serialization (two layers)**:
  - Airflow 1-slot pool `warehouse_dbt` on `dbt_build` in both daily and backfill
    DAGs, auto-provisioned by `infra/airflow/standalone-entrypoint.sh`.
  - Postgres session-level advisory lock in `scripts/run_dbt.py`
    (`hashtext('nepal_hazard_dbt_build')`, 600s default timeout, exit code `2`
    on timeout, lock released in `finally`), which also covers host builds run
    via `python scripts/run_dbt.py --target dev` and `airflow dags test`.
- **Backfill DAG**: supports `nepal_monsoon` alongside `open_meteo_aq`,
  `open_meteo_weather`, `openaq` (1–30 day cap), runs `run_dbt.py` under the
  `warehouse_dbt` pool, and includes the monsoon probe when backfilling monsoon.

### 2. Daily brief PDF (`GET /api/brief.pdf` + UI link)

- NestJS generates an A4 multi-page PDF on demand with `pdfkit` (`serving/api/src/brief.ts`),
  returned via `StreamableFile` (`application/pdf`, inline filename). The React
  topbar has a **Daily brief PDF** link to `/api/brief.pdf` (served on `:5173`
  through nginx and directly on `:3000`).
- Contents are real and live: snapshot source badge (`REDIS` or `POSTGRES`
  fallback) + generation timestamps, explicit scope/limitations box (not DFO
  warnings, rainfall-trigger not observed landslides, gridded Open-Meteo AQ),
  live Postgres warehouse/quarantine freshness table (queried as `hazard_app`),
  PM2.5 nowcast + holdout metrics + top 5 SHAP features, and monsoon trigger
  metrics + all 10 district probabilities with explicit risk-band cutoffs and
  ERA5-Land archive-lag note.
- **Cold-start Redis fix**: `NowcastService.ensureRedisConnected()` awaits the
  `ioredis` handshake once (`lazyConnect: true` + `enableOfflineQueue: false`
  previously rejected the very first command after container start, causing a
  spurious Postgres fallback on request 1). Verified: first `/health` call after
  fresh `api` container start returns `{"status":"ok","redis":true,"postgres":true}`.
- **Reproducible API image**: `serving/api/Dockerfile` copies `package-lock.json`
  and runs `npm ci`.

### Verified end-to-end results (2026-12-31 UTC)

- Custom Airflow image (`infra/airflow/Dockerfile`) builds cleanly: `libgomp1`
  for LightGBM OpenMP, `dbt-core 1.12.8` / `dbt-postgres 1.11.0` matching host
  `.venv`, `scikit-learn 1.7.2`, `lightgbm 4.7.0`, `shap 0.49.1`, `mlflow 2.22.5`.
  `warehouse_dbt` pool present (`1` slot), `airflow dags list-import-errors` empty,
  `/health` healthy.
- **Advisory lock mutual exclusion verified**: holding
  `pg_advisory_lock(hashtext('nepal_hazard_dbt_build'))` from a separate Postgres
  session made `scripts/run_dbt.py --lock-timeout-seconds 3` wait and exit `2`
  after **3.18s** without starting dbt; lock was immediately re-acquirable after
  release.
- **Freshness gate verified**: live run state → exit `0` (`5 PASS / 0 SKIP / 0 FAIL`);
  synthetic 10h-old `_polled_at` temp file → exit `1` (`0 PASS / 1 SKIP / 4 FAIL`),
  confirming `openaq` degrades to `SKIP` while the 4 required sources `FAIL`.
- **Clean unassisted scheduler run (`LocalExecutor`, pools active)**:
  `manual__2026-12-31T05:54:37+00:00` → **`success`** with **13/13 tasks `success`
  on attempt 1** (log dirs contain only `attempt=1.log` for every task, 0 retries,
  0 manual intervention). Wall clock `05:54:38.657` → `05:55:47.335` UTC =
  **68.7s total**. Task durations: parallel collectors 1.9–5.6s → `dbt_build`
  **11.8s** (`Done. PASS=60 WARN=0 ERROR=0 SKIP=0`, log lines `[dbt-guard] acquired
  advisory lock 'nepal_hazard_dbt_build'` … `released advisory lock`) →
  `load_quarantine` 4.1s → `quality_gate` 7.4s (`41 PASS / 0 SKIP / 0 FAIL` and
  `6 PASS / 0 SKIP / 0 FAIL`) → `freshness_check` 0.43s (`5 PASS / 0 SKIP / 0 FAIL`,
  poll ages 0.01h) → `train_pm25` 13.9s → `train_flood` 16.2s → `grant_roles` 0.2s
  → `warm_cache` 1.2s.
- **Cross-OS MLflow store issue found & fixed during first live run**: an earlier
  run (`manual__2026-12-31T05:48:09+00:00`) had `train_pm25` attempt 1 pass data
  gates and fit the model, then fail at `mlflow.log_artifact` with
  `PermissionError: '/R:'` — experiments in `ml/mlruns` were created on Windows
  (`artifact_location: file:///R:/...`). Fixed by pointing Airflow trainers at a
  separate MLflow store on the same bind mount
  (`MLFLOW_TRACKING_URI=file:///opt/airflow/ml/mlruns-airflow`, gitignored) while
  keeping `ml/artifacts` and Postgres tables shared. That run also completed with
  13/13 final `success` after clearing `train_pm25` (validating retry/clear
  recovery), and then the clean 68.7s run above confirmed unassisted execution.
- **New model outputs from the clean Airflow run** (measured in Postgres / host mounts):
  - `ml.model_runs` run `161c85fab32c4cef85aeffbd13a7bfcb` at `2026-12-31 05:55:26 UTC`:
    **1,849 train / 462 test rows** (up from 1,780/445 on Dec 27 after fresh
    collection), PM2.5 holdout MAE **5.501** vs persistence **8.768** µg/m³
    (RMSE 9.213, R² 0.911); US AQI also selected `lgbm` (MAE **0.360** vs persistence
    **0.444**). Trainer upserted 168 scored hours; total `ml.fct_pm25_nowcast` stayed
    **254** rows (idempotent `ON CONFLICT DO UPDATE`, no duplicate growth across
    consecutive runs), max target hour `2026-12-31 08:00 UTC` (replacing Dec 27).
  - `ml.flood_model_runs` run `2e09463e1653` (MLflow run `2206051b4bb745328a9f7810cf37d0b1`)
    at `05:55:41 UTC`: `logreg` PR-AUC **0.408** vs prior **0.243**, `ridge` MAE
    **10.064 mm** vs persistence **11.927 mm**; trainer upserted **5,640** site-day
    rows into `ml.fct_flood_risk` (total stayed **5,640**, idempotent) with latest
    `target_date` advanced `2026-12-28` → **`2026-12-30`**.
  - Host bind mounts updated by Airflow: `ml/artifacts/metrics.json`,
    `ml/artifacts/lgbm_*.joblib`, SHAP files, `ml/artifacts/flood/metrics.json`,
    and complete MLflow run artifacts in `ml/mlruns-airflow` (`status: 3` FINISHED).
  - Redis `hazard:nowcast:snapshot` rewritten by `warm_cache` (`ttl=3600s bytes=63397`
    log line, `TTL` observed `3566s` on read, `generated_at` `2026-12-31T05:55:46Z`)
    with `model.run_id = 161c85fab32c4cef85aeffbd13a7bfcb`; `/api/nowcast` served
    the same run ID from Redis.
- **PDF verified byte-level**: `GET http://localhost:3000/api/brief.pdf` and
  `GET http://localhost:5173/api/brief.pdf` both return `200 application/pdf`
  starting with `%PDF-1.3`, exactly **2 pages** (fixed pdfkit bottom-margin footer
  spillover so footers render on the 2 content pages, no footer-only pages).
  Decompressed FlateDecode streams confirm `Snapshot source: REDIS`, model run
  `161c85fab32c4cef85aeffbd13a7bfcb`, holdout MAE `5.50 vs 8.77 ug/m3`, `25.0 mm`
  threshold, `55` quarantine rows, and all 10 real monsoon districts in
  probability-sorted order for `2026-12-30` (`Ilam, Lamjung, Sindhupalchok,
  Taplejung, Kaski, Dolakha, Rasuwa, Gorkha, Sindhuli, Kathmandu`, probabilities
  0.5%–0.2%), with zero broken/non-ASCII glyphs. Live nginx bundle on `:5173`
  contains the `Daily brief PDF` link and `.brief-link` CSS.
- `pytest -q` → **37 passed** (`tests/test_phase6.py` adds 13 tests: multi-process
  watermark lock / no lost updates, `_polled_at` & monotonic freshness rules,
  OpenAQ SKIP behavior, `run_dbt.py` lock acquire/release/timeout logic on fake
  cursors, and DAG wiring checks). (`ml/README.md` / earlier phase sections cite
  their original historical `16`/`24` test counts from when those phases landed.)

### Bronze storage: where the data actually lives (and how MinIO is used)

Three copies are written for each **newly inserted** batch and kept **1:1 by
`payload_sha256`** (sha256 of the payload only, after recursively stripping
volatile server fields like `generationtime_ms` — never hashing `fetched_at`,
`request_params` or IDs into the dedupe key):
1. **Postgres `bronze.raw_ingest.payload` (JSONB)** — **source of truth; this is
   what dbt reads** in every `stg_*` model. Survives container restarts in the
   `pg_data` Docker volume. Deduplicated by `UNIQUE (source, endpoint, payload_sha256)`.
2. **MinIO bucket `hazard-bronze`** (S3-compatible object store, `pgsty/silo`
   image, persisted in Docker volume `minio_data`, console on `:9001`) — stores
   the exact raw envelope JSON per batch at `<source>/<batch_date>/<HHMMSS>_<sha12>.json`.
   Why it exists alongside Postgres: demonstrates object-store data-lake
   patterns (`s3://` URIs, bucket layout, immutability, replay without hitting
   rate-limited APIs) and keeps raw responses outside the relational table
   lifecycle. Currently dbt reads from Postgres JSONB rather than MinIO directly.
3. **Local `data/bronze/` mirror** (gitignored, plain host folder or
   bind-mounted `/opt/airflow/data` in Airflow) — same envelope JSON, for offline
   inspection without MinIO credentials.

Two writer bugs found and fixed (2026-12-29):
- Previously MinIO uploads and local file writes happened **even when Postgres
  said `inserted=False`**, and filenames used `raw_sha256` (which includes
  `generationtime_ms`), so re-pulls with identical business data created extra
  MinIO objects and local files for a single `bronze.raw_ingest` row. Fixed in
  `collectors/common/raw_writer.py`: local write + MinIO upload only run when
  `inserted=True`, and filenames use the dedupe `payload_sha256` prefix.
  Verified live: re-pulling an identical window logs `duplicate payload ...
  local file + MinIO upload skipped` (`inserted=False`).
- Previously default `bronze_dir=Path("data/bronze")` was relative to **cwd**.
  Airflow `BashOperator` runs tasks in `/tmp/airflowtmp*`, so container mirror
  files were written to `/tmp/airflowtmp.../data/bronze` (ephemeral tmp dir inside
  the container) instead of the bind-mounted `/opt/airflow/data`. Fixed by
  anchoring `ROOT = Path(__file__).resolve().parents[2]` and defaulting
  `bronze_dir` to `ROOT / "data" / "bronze"`. Verified: Airflow's
  `collect_monsoon_rain` wrote into host `data/bronze/open_meteo_monsoon_archive/`.

MinIO reconciliation after fixing the writer (verified 2026-12-29):
- Before: Postgres had **37** batches while MinIO had **79** objects (legacy
  duplicates uploaded on `inserted=False` plus 2 Dec 24 envelopes hashed before
  `generationtime_ms` stripping). A guarded cleanup script matched every MinIO
  object by **recomputed `_dedupe_hash(payload)`** (canonical, strips volatile
  fields) to a `bronze.raw_ingest` triple, verified a readable keeper per triple,
  and deleted **only redundant copies**: MinIO is now **37 objects ↔ 37 Postgres
  batches (exact 1:1), zero unique payloads lost**.
- Local mirror `data/bronze/` was also deduped (**13 distinct batch files** on
  host). It has fewer than 37 files because batches pulled by Airflow *before*
  the mirror-path fix wrote into `/tmp/airflowtmp*` inside the container instead
  of the host bind mount. That is fine: `bronze.raw_ingest` (and MinIO) hold all
  37, and all post-fix Airflow runs mirror into host `data/bronze/`.
- End-to-end Airflow idempotency verified: `collect_monsoon_rain` ran at 15:13 and
  again at 15:29 UTC inside Docker; the second run pulled the same 14-day window
  and kept `bronze.raw_ingest` at 8 monsoon batches, MinIO monsoon objects at 8,
  and host monsoon mirror files at 8.

Note: MinIO/Postgres dedupe is at the **batch payload** level. Two overlapping
pulls with different date ranges (or slightly revised hours) have different
`payload_sha256`, so both are kept in bronze — silver then dedupes individual
rows on their natural key (`site_key, observed_at_utc` or
`latitude, longitude, observed_at_utc`) keeping `fetched_at` latest. Both layers
were observed live during Phase 5 backfill.

## Serving, freshness & security verification (2026-12-31)

All items below were run and checked locally on 2026-12-31 against the live stack.

### Why the forecast used to look "behind real time" (and what changed)

Earlier the UI showed something like `Predicted PM2.5 29.5, US AQI 157 for 2026-12-31 08:00 UTC, Last actual: pending`.
Diagnosis from the live database and Redis snapshot:
- `08:00 UTC` is **1:45 PM Nepal Standard Time (NPT, UTC+5:45)**. Showing only UTC
  made the target time look wrong to a reader checking local clock time.
- `predicted_pm25` for `target_at_utc` is a **forecast** made from features at
  `observed_at_utc` (one hour earlier). For the target hour itself, `actual_pm25`
  is legitimately `null` ("pending") because that hour's observation has not been
  published by the source yet - Open-Meteo's air-quality feed also lags wall-clock
  time by roughly an hour.
- The snapshot and scores themselves were real (`generated_at_utc` matched the
  `cache_warmer` run and `run_id` matched the latest model run); the presentation
  mixed the forecast hour and the missing future actual on one line without
  explaining the source lag or local time.

Fixes now live:
- Rebuilt React UI (**Nepal Safety Watch**) with three plain-language tabs:
  **Air quality**, **Rain & landslide risk**, and **How to read this**
  (deep-linkable via `?tab=rain` and `?tab=about`).
- Shows **Nepal time (NPT)** first and UTC alongside it for the forecast target,
  feature hour, and latest real measurement separately - never a bare "pending"
  as the main number. The latest real measurement (`28.5 µg/m³`, Moderate, for
  `07:00 UTC` / `12:45 pm NPT` at verification time) is shown next to the forecast
  (`29.5 µg/m³`, US AQI `157`, for `08:00 UTC` / `1:45 pm NPT`).
- Top status pills show relative ages computed against the visitor's clock
  ("Latest measurement: 66 min ago", "Dashboard updated: 14 min ago"), a
  **Data status** panel explains source/pipeline lag explicitly, and a
  **How to read this** tab explains PM2.5, US AQI, rainfall-trigger probabilities,
  and non-official-warning limits in plain language.
- Interactive SVG charts (24h / 48h / 7-day range switch and PM2.5 / US AQI metric
  toggle; rain-risk timeline), clickable district risk map + sortable table with
  district detail panel, location popups, and plain-English model cards
  (MAE vs persistence baseline, PR-AUC vs base rate, top features in plain words).
- Static fallback: if `/api/nowcast` is unreachable, the UI loads
  `demo-snapshot.json` and labels the source **"Saved demo snapshot"**.
- PDF brief (`GET /api/brief.pdf`) updated to **Nepal Safety Watch - Daily Brief**,
  filename `nepal-safety-watch-brief.pdf`, NPT + UTC timestamps, and plain wording
  `"not observed yet at forecast time (source lags behind real time)"` instead of
  `"pending"`.

### Security hardening verified

- Upgraded `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express` to `^11`
  and `vite` to `^6.4.6`. Both `serving/api` and `serving/web` report
  **`npm audit` -> found 0 vulnerabilities** (full audit, including dev deps).
  Both Dockerfiles now use `npm ci` with committed lockfiles.
- API: CORS off by default (allowlist via `CORS_ORIGINS`), `X-Powered-By` off,
  security headers (`nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`,
  `Permissions-Policy`, `Cache-Control: no-store`, `Cross-Origin-Resource-Policy`),
  read-only HTTP method guard (`405` on non-GET/HEAD/OPTIONS to `/api/*`), per-IP
  rate limiting (180/min general, 10/min PDF), Postgres pool `max: 5` with
  connection/statement/query timeouts, `/api/history` non-finite `hours` guard,
  and cached-snapshot shape validation before serving from Redis.
- nginx: security headers including a strict `Content-Security-Policy`,
  `server_tokens off`, `limit_except` method blocks (`403` for POST), nginx
  `limit_req` zones for `/api/` and `/api/brief.pdf`, and `client_max_body_size` limits.
- Docker ports: Postgres, Redis, MinIO, Airflow, pgAdmin, and the API now bind to
  `127.0.0.1` by default (`BIND_ADDR` override supported); only the web UI on
  `5173` is published on `0.0.0.0`. Containers were recreated and verified healthy.
- Verified negative/positive checks on running Docker containers:
  `GET /health` `200` (`redis: true, postgres: true`), `/api/nowcast` `200`
  (`predicted_pm25` 29.5, 10 flood sites), `/api/brief.pdf` `200` (`application/pdf`,
  2 pages, hex-decoded stream confirms `Nepal Safety Watch - Daily Brief`,
  `1:45 pm NPT (2026-12-31 08:00:00 UTC)`, and `Page 1 of 2` footer),
  `POST /api/nowcast` -> `405` on `:3000` and `403` via nginx, evil `Origin`
  header gets no `Access-Control-Allow-Origin`, 14 rapid PDF calls to `:3000`
  return `10 x 200` then `4 x 429`, `/api/history?hours=abc` returns `200` with
  48 rows.
- Headless Chrome rendered `http://localhost:5173/`, `?tab=rain`, and `?tab=about`
  with live API data, OpenStreetMap tiles loading under CSP, charts, district
  cards, and all three tabs' content present in the DOM.
- `pytest -q` -> **37 passed**.

See `SECURITY.md` for the full security checklist and remaining caveats.

## Data sources & reproducibility

All metrics and row counts in this README are measured from local pipeline runs against live **OpenAQ** and **Open-Meteo** APIs (no synthetic data). Data is credited to OpenAQ and Open-Meteo contributors; map tiles © OpenStreetMap contributors. GDACS, NASA EONET and OSM Overpass collectors are planned and not yet implemented.


**Never commit `infra/.env`.**
