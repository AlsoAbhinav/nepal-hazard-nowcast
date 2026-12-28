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
| Ingestion | Python collectors: OpenAQ, Open-Meteo, GDACS, EONET, OSM Overpass | your laptop (Python) |
| Bronze (raw lake) | Raw JSON files partitioned by source/date | MinIO object store (local Docker) + `data/bronze/` mirror |
| Ingest catalog | `bronze.raw_ingest` (metadata: source, hash, path, fetched_at, row_count) | Postgres |
| Warehouse (silver/gold) | Typed dbt models / star schema (PostGIS) | PostgreSQL 15 + PostGIS (local Docker) |
| Quality | dbt tests + `data_quality_probe.sql` (N PASS / 0 FAIL) | runs against Postgres |
| Orchestration | Airflow (standalone, LocalExecutor) | local Docker (metadata in its own Postgres DB) |
| ML | LightGBM + scikit-learn baselines, MLflow tracking, SHAP | local Python |
| Serving | Redis, NestJS, React + Leaflet, pdfkit daily brief | local Docker / local Node |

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

What gets built in Postgres:
- `silver.stg_*` (6 views): typed rows from raw JSONB, natural-key dedupe, `dq_flags` + `is_quarantined`.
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

Verified on this machine: `nepal_hazard_daily` 8/8 tasks SUCCESS (`dbt build`
45/45, gate `41 PASS / 0 SKIP / 0 FAIL`); `nepal_hazard_backfill` 5/5 SUCCESS.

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

## Data sources & reproducibility

All metrics and row counts in this README are measured from local pipeline runs against live **OpenAQ** and **Open-Meteo** APIs (no synthetic data). Data is credited to OpenAQ and Open-Meteo contributors; map tiles © OpenStreetMap contributors. GDACS, NASA EONET and OSM Overpass collectors are planned and not yet implemented.


**Never commit `infra/.env`.**
