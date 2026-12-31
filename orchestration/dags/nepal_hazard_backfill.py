"""Phase 3: bounded, manual, idempotent backfill DAG.

Trigger from the Airflow UI with Configuration JSON, e.g.:
    {"days": 5, "source": "open_meteo_aq"}

Why bound it to 30 days? Respect vendor rate limits and keep each run cheap.
Why is re-running safe? Bronze dedupes on payload_sha256 and silver dedupes on
(latitude, longitude, observed_at_utc), so overlapping windows cannot duplicate rows.
"""

from datetime import datetime, timezone

from airflow import DAG
from airflow.models.param import Param
from airflow.operators.bash import BashOperator
from airflow.operators.python import PythonOperator

DBT = "python /opt/airflow/scripts/run_dbt.py --target docker"


def _validate_params(**context) -> None:
    params = context["params"]
    days = int(params["days"])
    if not 1 <= days <= 30:
        raise ValueError(f"days must be in [1, 30], got {days}")
    print(f"[backfill] source={params['source']} days={days}")


with DAG(
    dag_id="nepal_hazard_backfill",
    description="Manual bounded backfill for one collector, followed by dbt + quality gate",
    start_date=datetime(2026, 12, 1, tzinfo=timezone.utc),
    schedule=None,  # manual trigger only
    catchup=False,
    max_active_runs=1,
    params={
        "days": Param(7, type="integer", minimum=1, maximum=30),
        "source": Param(
            "open_meteo_aq",
            type="string",
            enum=["open_meteo_aq", "open_meteo_weather", "openaq", "nepal_monsoon"],
        ),
    },
    tags=["nepal", "backfill"],
) as dag:

    validate_params = PythonOperator(
        task_id="validate_params",
        python_callable=_validate_params,
    )

    backfill_collect = BashOperator(
        task_id="backfill_collect",
        bash_command=(
            "python -m collectors.run_collect "
            "--source {{ params.source }} --days {{ params.days }} --optional"
        ),
    )

    dbt_build = BashOperator(task_id="dbt_build", bash_command=DBT, pool="warehouse_dbt")
    quarantine = BashOperator(task_id="load_quarantine", bash_command="python -m data_quality.load_quarantine")
    # Monsoon backfills also enforce the monsoon domain probe (MN-01..06).
    quality_gate = BashOperator(
        task_id="quality_gate",
        bash_command=(
            "python -m data_quality.check_gate"
            "{% if params.source == 'nepal_monsoon' %} && "
            "python -m data_quality.check_gate --probe /opt/airflow/data_quality/monsoon_probe.sql{% endif %}"
        ),
    )

    validate_params >> backfill_collect >> dbt_build >> quarantine >> quality_gate
