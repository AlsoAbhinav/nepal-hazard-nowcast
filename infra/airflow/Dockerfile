# Custom Airflow image: collectors + dbt + Phase 6 in-container ML retraining
# and Redis cache warming. Stock apache/airflow:2.10.5 (Python 3.12).
FROM apache/airflow:2.10.5

USER root
# LightGBM links system OpenMP (libgomp.so.1), which the slim Airflow base image lacks.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY standalone-entrypoint.sh /usr/local/bin/hazard-airflow-standalone
RUN chmod 0755 /usr/local/bin/hazard-airflow-standalone

USER airflow
# Pins rationale:
# - numpy<2 keeps Airflow's preinstalled pandas 2.1 / SQLAlchemy 1.4 stack intact.
# - dbt-core==1.12.8 / dbt-postgres==1.11.0 match host .venv (protobuf>=6 comes from
#   dbt-core 1.12, same as the Phase 3-5 Airflow image; Airflow OTel metrics export
#   is disabled by default and does not load OTLP proto bindings).
# - opentelemetry-{api,sdk,semantic-conventions} stay at base 1.27.0/0.48b0 so
#   mlflow cannot upgrade OTel SDK to 1.46 (which conflicts with base OTLP
#   exporters pinned to ~=1.27.0).
RUN pip install --no-cache-dir \
      "numpy>=1.26,<2" \
      "opentelemetry-api==1.27.0" \
      "opentelemetry-sdk==1.27.0" \
      "opentelemetry-semantic-conventions==0.48b0" \
      "dbt-core==1.12.8" \
      "dbt-postgres==1.11.0" \
      "minio>=7.2" \
      "psycopg2-binary>=2.9" \
      "python-dotenv>=1.0" \
      "scikit-learn>=1.4,<1.8" \
      "lightgbm>=4.4" \
      "shap>=0.45" \
      "mlflow>=2.12,<3" \
      "matplotlib>=3.8,<4" \
      "joblib>=1.3" \
      "redis>=5.0,<7"
