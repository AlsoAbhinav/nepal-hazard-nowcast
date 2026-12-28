# Extend the stock Airflow image with the exact same Python deps our collectors
# and dbt project need. Installed as the `airflow` user into ~/.local (PIP_USER=true).
FROM apache/airflow:2.10.5

USER airflow
RUN pip install --no-cache-dir \
      "dbt-core>=1.8,<1.13" \
      "dbt-postgres>=1.8,<1.12" \
      "minio>=7.2"
