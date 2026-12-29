# Nepal Hazard Nowcast

> A $0 near-real-time ELT + PostGIS warehouse with dual environmental risk models
> and a data-quality gate, built for Nepal's monsoon floods/landslides and
> Kathmandu Valley's air quality.

## The architecture in one sentence

APIs → immutable bronze raw files → dbt builds silver/gold tables in Postgres →
Airflow schedules runs → ML writes risk scores back to Postgres → Redis → API → React map.

## Stack (all $0, runs locally on your laptop via Docker)

| Layer | Tool | Where it lives |
|---|---|---|
| Ingestion | Python collectors: OpenAQ + Open-Meteo (GDACS, NASA EONET, OSM Overpass are **planned**, not yet wired) | your laptop + Airflow container (Python) |
| Bronze (raw lake) | Envelope JSON files partitioned by `source/date` | MinIO object store (local Docker, bucket `hazard-bronze`) + `data/bronze/` mirror |
| Ingest + source of truth | `bronze.raw_ingest` (JSONB `payload` + `payload_sha256` + metadata) — **what dbt reads** | Postgres |
| Warehouse (silver/gold) | Typed dbt models / star schema (PostGIS) | PostgreSQL 15 + PostGIS (local Docker) |
| Quality | dbt tests + `data_quality_probe.sql` (41 checks) + `monsoon_probe.sql` (6 checks, Phase 5) | runs against Postgres |
| Orchestration | Airflow (standalone, LocalExecutor) | local Docker (metadata in its own Postgres DB) |
| ML | LightGBM + scikit-learn baselines, MLflow tracking, SHAP | local Python |
| Serving | Redis, NestJS, React + Leaflet (pdfkit daily brief is **Phase 6, planned**) | local Docker |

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

Airflow `standalone` prints a generated admin password in its logs:
`docker compose --env-file infra\.env -f infra\docker-compose.yml logs airflow`

## Project status

- [x] **Foundation** — Docker Compose stack, PostGIS, least-privilege DB roles, bootstrap script
- [x] **Bronze ingestion** — OpenAQ + Open-Meteo collectors, payload SHA-256 dedupe, watermarks, regression tests
- [x] **dbt warehouse + quality gates** — PostGIS silver/gold models, quarantine loader, 41-check SQL quality probe
- [x] **Airflow orchestration** — custom Airflow image, daily DAG + bounded backfill DAG, hard quality-gate task
- [x] **Air-quality nowcast + serving** — PM2.5/AQI models, MLflow tracking, Redis snapshot, NestJS API, React/Leaflet map
- [x] **Monsoon heavy-rain model** — rainfall-trigger classification and rainfall regression for 10 Nepal sites (not official warnings or direct landslide labels)
- [ ] **Next** — automated retraining in Airflow, pdfkit daily brief, expanded docs


## Warehouse build & quality gate

All commands from the repo root with `.venv` active:

```powershell
dbt debug --project-dir warehouse --profiles-dir warehouse
dbt build --project-dir warehouse --profiles-dir warehouse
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

## Airflow orchestration

All Docker commands from the repo root:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml build airflow
docker compose --env-file infra\.env -f infra\docker-compose.yml up -d --wait airflow
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags test nepal_hazard_daily 2026-12-25
```

`orchestration/dags/nepal_hazard_daily.py` wires parallel collectors → `dbt build
--target docker` → `load_quarantine` → `check_gate` → `grant_roles`;
`nepal_hazard_backfill.py` is a manual, 30-day-capped backfill. Details and
trigger commands: `orchestration/README.md`.

Verified baseline (Phase 3): `nepal_hazard_daily` 8/8 tasks
SUCCESS (`dbt build` 45/45, gate `41 PASS / 0 SKIP / 0 FAIL`);
`nepal_hazard_backfill` 5/5 SUCCESS. In Phase 5 `nepal_hazard_daily` expands to
**9 tasks** (adds `collect_monsoon_rain`) and `quality_gate` runs **both**
probes (`41`-check and `6`-check monsoon gate).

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
- `pytest -q` → **24 passed** (causality/future-tamper, target gap safety,
  global-date split non-overlap, risk band boundaries).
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

## Data sources & reproducibility

All metrics and row counts in this README are measured from local pipeline runs against live **OpenAQ** and **Open-Meteo** APIs (no synthetic data). Data is credited to OpenAQ and Open-Meteo contributors; map tiles © OpenStreetMap contributors. GDACS, NASA EONET and OSM Overpass collectors are planned and not yet implemented.


**Never commit `infra/.env`.**
