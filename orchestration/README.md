# Orchestration (Phases 3–6)

Airflow runs in `hazard-airflow:2.10.5`, built from `infra/airflow/Dockerfile`
(stock `apache/airflow:2.10.5`, Python 3.12, plus `dbt-core==1.12.8`,
`dbt-postgres==1.11.0`, `minio`, `psycopg2-binary`, `python-dotenv`, `scikit-learn`,
`lightgbm`, `shap`, `mlflow<3`, `matplotlib`, `joblib`, `redis` and system `libgomp1`
for LightGBM).

All tasks execute **inside the container**, so service names replace `localhost`:
`POSTGRES_HOST=postgres`, `MINIO_ENDPOINT=minio:9000`, `REDIS_URL=redis://redis:6379/0`,
and `dbt` `--target docker`. Repo folders are bind-mounted under `/opt/airflow`
(`collectors`, `warehouse`, `data_quality`, `scripts`, `ml`, `serving`, `data`),
so `ml/artifacts` (model bundles, SHAP, `metrics.json`) and `ml/mlruns-airflow`
(MLflow file store for Linux runs) written inside Airflow persist to the host repo.
`infra` is mounted read-only (`infra/.env` provides credentials via `load_dotenv`,
and `os.environ` values from Compose always win because `load_dotenv` defaults to
`override=False`).

## DAGs

| DAG | Schedule | Tasks |
|---|---|---|
| `nepal_hazard_daily` | `@daily`, `catchup=False`, `max_active_runs=1` | **13 tasks**: 5 parallel collectors (`collect_open_meteo_aq`, `collect_open_meteo_weather`, `collect_open_meteo_elevation`, `collect_openaq --optional`, `collect_monsoon_rain`) → `dbt_build` → `load_quarantine` → `quality_gate` (both probes) → `freshness_check` → `train_pm25` → `train_flood` → `grant_roles` → `warm_cache` |
| `nepal_hazard_backfill` | manual (`schedule=None`), `max_active_runs=1` | 5 tasks: `validate_params` → `backfill_collect` (`source` in `open_meteo_aq`, `open_meteo_weather`, `openaq`, `nepal_monsoon`; `days` 1–30) → `dbt_build` → `load_quarantine` → `quality_gate` |

Default task retries: `retries=2`, `retry_delay=5m` (daily DAG).

### Task dependencies (`nepal_hazard_daily`)

```
collect_open_meteo_aq ───────────┐
collect_open_meteo_weather ──────┤
collect_open_meteo_elevation ────┼─► dbt_build ─► load_quarantine ─► quality_gate ─► freshness_check
collect_openaq (--optional) ─────┤                                                        │
collect_monsoon_rain ────────────┘                                                        ▼
                                                        train_pm25 ─► train_flood ─► grant_roles ─► warm_cache
```

Why `train_pm25` → `train_flood` run sequentially rather than in parallel: both
trainers write run metadata to the same MLflow file store on a bind mount
(`ml/mlruns-airflow` in Airflow — see below for why Airflow uses a separate
MLflow store directory from host `ml/mlruns`). Sequential execution avoids
concurrent MLflow file-store writes and LightGBM CPU contention; their Postgres
writes are idempotent upserts (`ml.fct_pm25_nowcast`, `ml.model_runs`,
`ml.fct_flood_risk`, `ml.flood_model_runs`). Both trainers also re-run the SQL
probes themselves and refuse to train if `FAIL > 0` (defense in depth after
`quality_gate`).

**Cross-OS MLflow store (`ml/mlruns-airflow`)**: MLflow file store records
absolute `file://` `artifact_location` URIs in `meta.yaml` when an experiment is
created. Experiments in `ml/mlruns` were created on Windows (`file:///R:/...`),
which Linux resolves as `/R:/...` — causing `PermissionError` on
`mlflow.log_artifact` inside the container (observed on `train_pm25` attempt 1 of
the first Phase 6 live run). Airflow therefore sets
`MLFLOW_TRACKING_URI=file:///opt/airflow/ml/mlruns-airflow` (and Compose sets it
container-wide, with `GIT_PYTHON_REFRESH=quiet` since `git` is not installed in
the image). Model bundles/SHAP/`metrics.json` are still written directly to the
shared `ml/artifacts` bind mount, and scores/run metadata still upsert to the
same Postgres tables, so serving behavior is identical. Browse Airflow MLflow
runs on the host with `mlflow ui --backend-store-uri ml/mlruns-airflow`.

### Gates

1. **`quality_gate`** runs both probes and exits non-zero on any `FAIL`:
   - `python -m data_quality.check_gate` → 41-check `data_quality_probe.sql`
   - `python -m data_quality.check_gate --probe /opt/airflow/data_quality/monsoon_probe.sql`
     → 6-check monsoon domain gate (`MN-01..06`)
   - `SKIP` is allowed (optional source not populated). Because
     `collect_monsoon_rain` is a hard upstream task of `quality_gate`, a green
     monsoon probe means monsoon silver/gold tables were rebuilt from real data.
2. **`freshness_check`** (`python -m data_quality.check_freshness --max-age-hours 6`):
   checks **collector poll freshness**, not data-change freshness.

   Why `_polled_at` instead of `max(bronze.raw_ingest.fetched_at)`: bronze dedupes
   on payload-only `payload_sha256`. When Open-Meteo returns an identical
   business payload (common for archive endpoints and small rolling windows),
   `INSERT ... ON CONFLICT DO NOTHING` inserts 0 rows and `max(fetched_at)` does
   not advance — gating on `fetched_at` would false-fail a perfectly healthy
   collector. Instead, `WatermarkStore.set()` stamps `_polled_at[source]` on
   **every successful poll**, even when the payload deduplicates.

   - Required sources (`max-age-hours 6`): `open_meteo_air_quality`,
     `open_meteo_weather_archive`, `open_meteo_elevation`, `open_meteo_monsoon_archive`.
     Missing/invalid timestamp, age > 6h, or future timestamp (>6 min clock skew) → `FAIL` (exit 1).
   - Optional source: `openaq` (collected with `--optional`; no `OPENAQ_API_KEY`
     configured locally) → missing or stale `openaq` poll is `SKIP`, never `FAIL`.
   - Output format matches `check_gate.py`: `N PASS / M SKIP / K FAIL`.

## Build serialization: pool + Postgres advisory lock

In Phase 5 a host `dbt build` running concurrently with Airflow's `dbt_build`
collided on dbt's `<model>__dbt_tmp` temp-table renames. Phase 6 prevents this at
two independent layers:

1. **Airflow pool `warehouse_dbt` (1 slot)** assigned to `dbt_build` in both DAGs,
   so scheduler runs of daily and backfill DAGs never overlap `dbt_build` (and
   queued tasks wait in the scheduler instead of holding worker slots).
   `max_active_runs=1` on both DAGs additionally prevents overlapping runs of the
   same DAG. The pool is provisioned automatically by the container entrypoint
   wrapper `infra/airflow/standalone-entrypoint.sh` (runs `airflow db migrate`
   with retries, then idempotent `airflow pools set warehouse_dbt 1 ...`, then
   execs the stock `/entrypoint standalone`), so fresh setups do not depend on
   manual UI steps. Other CLI invocations (e.g. `airflow dags test`) pass straight
   through to `/entrypoint`.
2. **Postgres session-level advisory lock** in `scripts/run_dbt.py` (used by
   `dbt_build` in both DAGs):
   `pg_try_advisory_lock(hashtext('nepal_hazard_dbt_build')::bigint)` with a
   600s poll timeout (exits `2` on timeout). Because this lock lives in Postgres
   rather than Airflow metadata, it also serializes:
   - host builds run via `python scripts/run_dbt.py --target dev` (see below),
   - `airflow dags test` runs (which execute tasks in-process and bypass pools).

   The lock is held on an `autocommit` connection for the lifetime of the child
   `dbt build` process and released in `finally` (and automatically by Postgres
   if the process dies). All DAGs use `scripts/run_dbt.py` rather than raw
   `dbt build` — on the host, prefer `python scripts/run_dbt.py --target dev`
   over bare `dbt build` so host runs respect the same lock.

## Watermark concurrency and backfill safety

Parallel collector tasks in the same Airflow container write the shared JSON
file `data/state/watermarks.json`. `collectors/common/watermark.py` serializes
read-modify-write cycles with an OS-level lock file (`watermarks.json.lock`,
`fcntl.flock` on Linux / `msvcrt.locking` on Windows) and writes via a unique
per-process/per-call temp file + atomic `os.replace`, preventing lost keys and
`.tmp` rename collisions. Each `set()` records `_polled_at[source]` separately
from the source's business watermark.

Monsoon watermarks use `monotonic=True`, so a historical `--start-date/--end-date`
backfill (e.g. 2025 dates) updates `_polled_at` without regressing the business
watermark to an older date.

`nepal_hazard_backfill` supports `nepal_monsoon` in addition to
`open_meteo_aq`, `open_meteo_weather`, `openaq` (`days` 1–30 lookback), shares
`warehouse_dbt` pool + `run_dbt.py` advisory lock, and runs the monsoon probe in
`quality_gate` when `params.source == 'nepal_monsoon'`.

Local bronze mirror note: `collectors/common/raw_writer.py` anchors local mirror
files to `<repo>/data/bronze` (not cwd, since `BashOperator` runs in
`/tmp/airflowtmp*`) and only writes local files / uploads to MinIO when Postgres
`inserted=True`, keeping files 1:1 with deduplicated `bronze.raw_ingest` batches.

## Airflow image dependency pins (verified constraints)

Building `dbt` + `mlflow` on `apache/airflow:2.10.5` surfaced real resolver
conflicts that the Dockerfile pins explicitly address:

- **LightGBM `libgomp.so.1`**: the slim Debian Airflow image lacks OpenMP runtime;
  `libgomp1` is installed via `apt-get` as root or `import lightgbm` fails with
  `OSError: libgomp.so.1: cannot open shared object file`.
- **`numpy<2`**: keeps base `numpy 1.26.4` / `pandas 2.1.4` / `SQLAlchemy 1.4.x`.
- **`mlflow<3` pulls OpenTelemetry SDK 1.46 and `databricks-sdk`**: unpinned this
  upgrades `opentelemetry-sdk` from Airflow's `1.27.0` to `1.46.2`, conflicting
  with preinstalled `opentelemetry-exporter-otlp-* 1.27.0` (`~=1.27.0`). Dockerfile
  pins `opentelemetry-api==1.27.0`, `opentelemetry-sdk==1.27.0`,
  `opentelemetry-semantic-conventions==0.48b0`.
- **`dbt-core==1.12.8` / `dbt-postgres==1.11.0`**: matches host `.venv`. Note
  dbt-core 1.10+ requires `protobuf>=6`, whereas base Airflow ships `protobuf 4.25.6`
  for its OTLP proto bindings. Pinning `protobuf<5` makes pip backtrack dbt-core
  all the way to 1.8.8 (and a mismatched `dbt-postgres 1.9.1`), so `protobuf` is
  left at dbt-core's `6.x`. Airflow's OpenTelemetry metrics export is disabled by
  default and does not load the OTLP protobuf bindings; scheduler, webserver,
  `airflow db migrate`, collectors, dbt and both ML trainers run in this image.

## Build & run (from repo root)

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml build airflow
docker compose --env-file infra\.env -f infra\docker-compose.yml up -d --wait airflow
```

Airflow UI: `http://localhost:8080` (standalone generates an admin password —
see `docker compose --env-file infra\.env -f infra\docker-compose.yml logs airflow`
or the logs for line `standalone | Airflow is ready`; the password is not
written to a file in `/opt/airflow` by default). The entrypoint creates `warehouse_dbt` (1 slot)
automatically; if `nepal_hazard_daily` is paused on a fresh metadata DB:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags unpause nepal_hazard_daily
```

Trigger a real scheduler run (uses pools, `LocalExecutor`, task retries, run history):

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags trigger nepal_hazard_daily
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow tasks states-for-dag-run nepal_hazard_daily <run_id>
```

Or run once locally inside the container without scheduler queueing:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags test nepal_hazard_daily 2026-12-31
```

Host `dbt build` under the same Postgres advisory lock:

```powershell
python scripts\run_dbt.py --target dev
```

Trigger a manual backfill from the UI (**Trigger DAG w/ config**) with e.g.:

```json
{"days": 14, "source": "nepal_monsoon"}
```

or from the CLI:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags trigger nepal_hazard_backfill --conf '{"days": 5, "source": "open_meteo_aq"}'
```

## Why this design

- **Custom image, not host executors.** Airflow's LocalExecutor runs tasks in the
  same container; giving that container dbt + ML + Redis deps lets one codebase
  run end-to-end without host Python installs or SSH/DockerOperator sockets.
- **Native dbt target.** `warehouse/profiles.yml` has `dev` (`host: localhost`,
  run from your host venv) and `docker` (`host: postgres`, run from Airflow) —
  no duplicated SQL or fragile host-path hacks.
- **Gated ML lifecycle in one DAG.** Collectors → dbt → quarantine → dual SQL
  probes → poll-freshness gate → both retrains → role grants → Redis cache warm.
  Failed gates block training and cache refresh; retries are safe at every step.
- **Idempotent retries.** Bronze `UNIQUE (source, endpoint, payload_sha256)` +
  silver natural-key dedupe + ML `ON CONFLICT DO UPDATE` + full Redis snapshot
  overwrite make re-running any task or backfill safe.
- **Bounded backfills.** 30-day cap protects vendor rate limits and keeps runs cheap.

## Verified live runs (2026-12-31 UTC)

- Container image builds cleanly; `warehouse_dbt` auto-provisioned at 1 slot;
  `airflow dags list-import-errors` empty; both DAGs load (daily = 13 tasks,
  backfill = 5 tasks).
- Unassisted real scheduler run `manual__2026-12-31T05:54:37+00:00`
  (`airflow dags trigger`, `LocalExecutor`, pools enforced): **`success` in 68.7s**
  (`05:54:38.657` → `05:55:47.335` UTC) with **all 13 tasks `success` on attempt 1**.
  `dbt_build` logged `[dbt-guard] acquired advisory lock` → `Done. PASS=60
  WARN=0 ERROR=0 SKIP=0` → `released advisory lock`; `quality_gate` logged
  `41 PASS / 0 SKIP / 0 FAIL` and `6 PASS / 0 SKIP / 0 FAIL`; `freshness_check`
  logged `5 PASS / 0 SKIP / 0 FAIL`; `warm_cache` set Redis snapshot
  (`ttl=3600s`, run `161c85fab32c4cef85aeffbd13a7bfcb`).
- Cross-OS MLflow store conflict (host `ml/mlruns` `file:///R:/...` vs Linux
  container) surfaced on the first run's `train_pm25` attempt 1 and was resolved
  by `MLFLOW_TRACKING_URI=file:///opt/airflow/ml/mlruns-airflow`; the run's
  cleared `train_pm25` retry and downstream tasks all succeeded (also verifying
  task-clear recovery on `max_active_runs=1` DAGs).
