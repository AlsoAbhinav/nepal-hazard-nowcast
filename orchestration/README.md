# Phase 3 — Orchestration

Airflow runs in `hazard-airflow:2.10.5`, built from `infra/airflow/Dockerfile`
(stock `apache/airflow:2.10.5` + `dbt-core` + `dbt-postgres` + `minio`).
All tasks execute **inside the container**, so service names replace `localhost`:
`POSTGRES_HOST=postgres`, `MINIO_ENDPOINT=minio:9000`, `DBT_TARGET=docker`.

## DAGs

| DAG | Schedule | What it does |
|---|---|---|
| `nepal_hazard_daily` | `@daily` | 5 parallel collectors (4 Phase 3 collectors + `collect_monsoon_rain` added in Phase 5) → `dbt build` → `load_quarantine` → `check_gate` → `grant_roles` |
| `nepal_hazard_backfill` | manual (`schedule=None`) | 1 bounded collector (`days` 1–30) → `dbt build` → `load_quarantine` → `check_gate` |

The quality gate runs `python -m data_quality.check_gate` (the 41-check
`data_quality_probe.sql`) and, after Phase 5, also
`python -m data_quality.check_gate --probe /opt/airflow/data_quality/monsoon_probe.sql`
(the 6-check monsoon domain gate). Both exit non-zero on any `FAIL`.
`SKIP` checks (optional source not yet populated) are allowed so the pipeline
can run on what is available today.

Note on task counts: Phase 3 verified `nepal_hazard_daily` at **8 tasks** (4
collectors). Phase 5 adds `collect_monsoon_rain` (`--source nepal_monsoon
--days 14`) and extends `quality_gate` to run both probes, making it **9 tasks**.
Because `quality_gate` runs `monsoon_probe.sql`, `collect_monsoon_rain` is a hard
upstream task so a green gate always means monsoon data exists too. Also note:
never run a host `dbt build` at the same time as Airflow's `dbt_build` against the
same Postgres schemas — concurrent runs collide on dbt's `__dbt_tmp` renames
(observed in local runs on 2026-12-29).

Local bronze mirror note: `collectors/common/raw_writer.py` anchors local mirror
files to `<repo>/data/bronze` (not cwd, since `BashOperator` runs in
`/tmp/airflowtmp*`) and only writes local files / uploads to MinIO when Postgres
`inserted=True`, keeping files 1:1 with deduplicated `bronze.raw_ingest` batches.

Verified locally (2026-12-29): 9-task `nepal_hazard_daily` ran **9/9
SUCCESS** on `scheduled__2026-12-28T00:00:00+00:00` (`dbt build --target docker`
→ `PASS=60 WARN=0 ERROR=0 SKIP=0 TOTAL=60`, `quality_gate` green on both probes).
One earlier `dbt_build` attempt hit `up_for_retry` because a host `dbt build` ran
concurrently against the same Postgres schema; clearing the task without concurrent host dbt runs, the retry passed in ~12s. Also `quality_gate` reads
`/opt/airflow/data_quality/monsoon_probe.sql` via the bind mount
(`../data_quality:/opt/airflow/data_quality` in `infra/docker-compose.yml`).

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
