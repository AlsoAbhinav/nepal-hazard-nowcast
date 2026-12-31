"""Daily ELT + gated ML retraining + serving-cache refresh orchestration.

All tasks run inside the Airflow container (custom image with dbt, ML deps,
and redis client). Inside Docker, `POSTGRES_HOST=postgres`, `MINIO_ENDPOINT=minio:9000`,
`REDIS_URL=redis://redis:6379/0`, and the repo folders are mounted under /opt/airflow.
Bronze dedupe, silver natural-key dedupe, ML upserts, and full Redis snapshot
overwrite make every task safe to retry.

Build serialization: `dbt_build` runs through `scripts/run_dbt.py` (Postgres
advisory lock shared with host builds) and uses the 1-slot `warehouse_dbt` pool
(provisioned by the container entrypoint) so `dbt_build` in daily and backfill
DAGs cannot execute concurrently.
"""

from datetime import datetime, timedelta, timezone

from airflow import DAG
from airflow.operators.bash import BashOperator

DEFAULT_ARGS = {
    "owner": "data-eng",
    "retries": 2,
    "retry_delay": timedelta(minutes=5),
}

DBT = "python /opt/airflow/scripts/run_dbt.py --target docker"

# MLflow's file store writes absolute OS-specific artifact_location URIs into
# each experiment's meta.yaml, so a store created on Windows (file:///R:/...)
# cannot be written from Linux. Airflow uses its own gitignored store directory
# inside the same bind-mounted ml/ tree; model bundles (joblib/SHAP/metrics.json)
# still land in shared ml/artifacts and scores in shared Postgres tables.
# GIT_PYTHON_REFRESH=quiet silences MLflow's GitPython warning (no git binary).
ML_ENV = (
    "MLFLOW_TRACKING_URI=file:///opt/airflow/ml/mlruns-airflow "
    "GIT_PYTHON_REFRESH=quiet "
)

with DAG(
    dag_id="nepal_hazard_daily",
    description="Collect Nepal batches -> dbt -> 0-FAIL gates -> freshness -> retrain both models -> warm Redis",
    start_date=datetime(2026, 12, 1, tzinfo=timezone.utc),
    schedule="@daily",
    catchup=False,
    max_active_runs=1,
    default_args=DEFAULT_ARGS,
    tags=["nepal", "elt", "dbt", "ml"],
) as dag:

    collect_aq = BashOperator(
        task_id="collect_open_meteo_aq",
        bash_command="python -m collectors.run_collect --source open_meteo_aq --days 2",
    )

    collect_weather = BashOperator(
        task_id="collect_open_meteo_weather",
        bash_command="python -m collectors.run_collect --source open_meteo_weather --days 2",
    )

    collect_elevation = BashOperator(
        task_id="collect_open_meteo_elevation",
        bash_command="python -m collectors.run_collect --source open_meteo_elevation",
    )

    # --optional lets the DAG succeed (with a clear log line) until OPENAQ_API_KEY is set.
    collect_openaq = BashOperator(
        task_id="collect_openaq",
        bash_command="python -m collectors.run_collect --source openaq --days 2 --optional",
    )

    # Rolling 14-day window for 10 monsoon sites; silver natural-key
    # dedupe absorbs overlap with the historical archive already in bronze.
    collect_monsoon = BashOperator(
        task_id="collect_monsoon_rain",
        bash_command="python -m collectors.run_collect --source nepal_monsoon --days 14",
    )

    dbt_build = BashOperator(
        task_id="dbt_build",
        bash_command=DBT,
        pool="warehouse_dbt",
    )

    quarantine = BashOperator(
        task_id="load_quarantine",
        bash_command="python -m data_quality.load_quarantine",
    )

    # Exits non-zero on any FAIL check, blocking downstream consumers.
    quality_gate = BashOperator(
        task_id="quality_gate",
        bash_command=(
            "python -m data_quality.check_gate && "
            "python -m data_quality.check_gate --probe /opt/airflow/data_quality/monsoon_probe.sql"
        ),
    )

    # Verifies every required collector recorded a successful poll recently.
    # Checks _polled_at (not max(fetched_at)), so deduplicated no-change payloads
    # do not cause false freshness failures.
    freshness_check = BashOperator(
        task_id="freshness_check",
        bash_command="python -m data_quality.check_freshness --max-age-hours 6",
    )

    # Both trainers re-check SQL probes before fitting and upsert into Postgres.
    # Run sequentially: both write run metadata to the same local MLflow file
    # store (ml/mlruns-airflow in container); serial execution avoids concurrent
    # file-store writes.
    train_pm25 = BashOperator(
        task_id="train_pm25",
        bash_command=ML_ENV + "python -m ml.train",
    )

    train_flood = BashOperator(
        task_id="train_flood",
        bash_command=ML_ENV + "python -m ml.train_flood",
    )

    grant_roles = BashOperator(
        task_id="grant_roles",
        bash_command=(
            "psql -h postgres -U hazard -d hazard -v ON_ERROR_STOP=1 "
            "-f /opt/airflow/scripts/grant_roles.sql"
        ),
    )

    warm_cache = BashOperator(
        task_id="warm_cache",
        bash_command="python -m serving.cache_warmer",
    )

    [collect_aq, collect_weather, collect_elevation, collect_openaq, collect_monsoon] >> dbt_build
    dbt_build >> quarantine >> quality_gate >> freshness_check
    freshness_check >> train_pm25 >> train_flood >> grant_roles >> warm_cache
