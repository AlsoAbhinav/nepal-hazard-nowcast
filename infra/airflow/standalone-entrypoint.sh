#!/usr/bin/env bash
# Provision the 1-slot `warehouse_dbt` pool idempotently before Airflow starts,
# then delegate to the stock image entrypoint. Non-standalone invocations (e.g.
# `docker compose run ... airflow dags test ...`) pass straight through.
set -euo pipefail

if [ "$#" -gt 0 ] && [ "$1" != "standalone" ]; then
    exec /entrypoint "$@"
fi

migrated=0
for _attempt in $(seq 1 30); do
    if airflow db migrate; then
        migrated=1
        break
    fi
    sleep 2
done
if [ "$migrated" -ne 1 ]; then
    echo "ERROR: airflow db migrate failed after retries" >&2
    exit 1
fi

airflow pools set warehouse_dbt 1 "Serialize dbt builds across DAGs (prevents concurrent dbt __dbt_tmp rename collisions)"

exec /entrypoint standalone
