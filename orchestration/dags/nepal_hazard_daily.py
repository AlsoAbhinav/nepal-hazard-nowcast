"""Phase 3: daily ELT orchestration from bronze ingestion to the quality gate.

All tasks run inside the Airflow container (custom image with dbt + minio).
Inside Docker, `POSTGRES_HOST=postgres`, `MINIO_ENDPOINT=minio:9000`, and the
repo folders are mounted under /opt/airflow. Bronze dedupe + silver natural-key
dedupe make every task safe to retry.
"""

from datetime import datetime, timedelta, timezone

from airflow import DAG
from airflow.operators.bash import BashOperator

DEFAULT_ARGS = {
    "owner": "data-eng",
    "retries": 2,
    "retry_delay": timedelta(minutes=5),
}

DBT = "dbt build --project-dir /opt/airflow/warehouse --profiles-dir /opt/airflow/warehouse --target docker"

with DAG(
    dag_id="nepal_hazard_daily",
    description="Collect Nepal air-quality/weather bronze batches, build silver/gold, enforce 0-FAIL gate",
    start_date=datetime(2026, 12, 1, tzinfo=timezone.utc),
    schedule="@daily",
    catchup=False,
    max_active_runs=1,
    default_args=DEFAULT_ARGS,
    tags=["nepal", "elt", "dbt"],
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

    # Phase 5: rolling 14-day window for 10 monsoon sites; silver natural-key
    # dedupe absorbs overlap with the historical archive already in bronze.
    collect_monsoon = BashOperator(
        task_id="collect_monsoon_rain",
        bash_command="python -m collectors.run_collect --source nepal_monsoon --days 14",
    )

    dbt_build = BashOperator(task_id="dbt_build", bash_command=DBT)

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

    grant_roles = BashOperator(
        task_id="grant_roles",
        bash_command=(
            "psql -h postgres -U hazard -d hazard -v ON_ERROR_STOP=1 "
            "-f /opt/airflow/scripts/grant_roles.sql"
        ),
    )

    [collect_aq, collect_weather, collect_elevation, collect_openaq, collect_monsoon] >> dbt_build
    dbt_build >> quarantine >> quality_gate >> grant_roles
