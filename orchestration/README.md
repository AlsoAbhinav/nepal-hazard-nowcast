# Phase 3 — Orchestration

Airflow runs in `hazard-airflow:2.10.5`, built from `infra/airflow/Dockerfile`
(stock `apache/airflow:2.10.5` + `dbt-core` + `dbt-postgres` + `minio`).
All tasks execute **inside the container**, so service names replace `localhost`:
`POSTGRES_HOST=postgres`, `MINIO_ENDPOINT=minio:9000`, `DBT_TARGET=docker`.

## DAGs

| DAG | Schedule | What it does |
|---|---|---|
| `nepal_hazard_daily` | `@daily` | 4 parallel collectors → `dbt build` → `load_quarantine` → `check_gate` → `grant_roles` |
| `nepal_hazard_backfill` | manual (`schedule=None`) | 1 bounded collector (`days` 1–30) → `dbt build` → `load_quarantine` → `check_gate` |

The quality gate (`python -m data_quality.check_gate`) executes the same
`data_quality_probe.sql` and exits non-zero on any `FAIL`.
`SKIP` checks (weather archive / OpenAQ key not yet populated) are allowed so
the pipeline can run on what is available today.

## Build & run (from repo root)

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml build airflow
docker compose --env-file infra\.env -f infra\docker-compose.yml up -d --wait airflow
```

Airflow UI: `http://localhost:8080` (standalone generates an admin password —
see `docker compose ... logs airflow`). Unpause `nepal_hazard_daily` in the UI
or from the CLI:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags unpause nepal_hazard_daily
```

Run a DAG once immediately without waiting for the scheduler:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags test nepal_hazard_daily 2026-12-25
```

Trigger a manual backfill from the UI (**Trigger DAG w/ config**) with e.g.:

```json
{"days": 5, "source": "open_meteo_aq"}
```

or from the CLI:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags trigger nepal_hazard_backfill --conf '{"days": 5, "source": "open_meteo_aq"}'
```

## Why this design

- **Custom image, not host executors.** Airflow's LocalExecutor runs tasks in the
  same container; giving that container the exact same Python deps as your host
  venv means one codebase works from both places.
- **Native dbt target.** `warehouse/profiles.yml` has `dev` (`host: localhost`,
  run from your host venv) and `docker` (`host: postgres`, run from Airflow) —
  no duplicated SQL or fragile host-path hacks.
- **Idempotent retries.** Bronze `UNIQUE (source, endpoint, payload_sha256)` +
  silver natural-key dedupe make re-running any task or backfill safe.
- **Bounded backfills.** 30-day cap protects vendor rate limits and keeps runs cheap.
