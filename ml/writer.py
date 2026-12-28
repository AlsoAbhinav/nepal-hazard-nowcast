"""Write Phase 4 nowcast predictions and run metadata back to Postgres.

Idempotent: the same (location_key, target_at_utc) row is updated, never
duplicated. `hazard_app` gets SELECT-only via scripts/grant_roles.sql.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
import psycopg2
from dotenv import load_dotenv
from sqlalchemy import create_engine

ROOT = Path(__file__).resolve().parents[1]

NOWCAST_DDL = """
CREATE SCHEMA IF NOT EXISTS ml;

CREATE TABLE IF NOT EXISTS ml.fct_pm25_nowcast (
    location_key         text NOT NULL,
    observed_at_utc      timestamptz NOT NULL,  -- feature hour t
    target_at_utc        timestamptz NOT NULL,  -- forecast hour t+1
    actual_pm25          double precision,
    actual_us_aqi        double precision,
    predicted_pm25       double precision NOT NULL,
    predicted_us_aqi     double precision NOT NULL,
    predicted_aqi_category text NOT NULL,
    baseline_pm25        double precision,      -- persistence (PM2.5 at t)
    model_name           text NOT NULL,
    run_id               text NOT NULL,
    scored_at_utc        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (location_key, target_at_utc)
);

CREATE INDEX IF NOT EXISTS idx_fct_pm25_nowcast_target
    ON ml.fct_pm25_nowcast (target_at_utc DESC);

CREATE TABLE IF NOT EXISTS ml.model_runs (
    run_id           text PRIMARY KEY,
    model_name       text NOT NULL,
    trained_at_utc   timestamptz NOT NULL DEFAULT now(),
    train_rows       integer NOT NULL,
    test_rows        integer NOT NULL,
    test_mae_pm25    double precision NOT NULL,
    test_rmse_pm25   double precision NOT NULL,
    test_r2_pm25     double precision,
    baseline_mae_pm25 double precision NOT NULL,
    mlflow_run_id    text,
    top_features     jsonb NOT NULL DEFAULT '[]'::jsonb
);
"""


def make_engine():
    """SQLAlchemy engine for pandas reads (avoids DBAPI2 read_sql warning)."""
    load_dotenv(ROOT / "infra" / ".env")
    return create_engine(
        "postgresql+psycopg2://{user}:{password}@{host}:{port}/{dbname}".format(
            user=os.getenv("POSTGRES_USER", "hazard"),
            password=os.getenv("POSTGRES_PASSWORD", "hazard"),
            host=os.getenv("POSTGRES_HOST", "localhost"),
            port=os.getenv("POSTGRES_PORT", "5432"),
            dbname=os.getenv("POSTGRES_DB", "hazard"),
        ),
        future=True,
    )


def connect() -> psycopg2.extensions.connection:
    load_dotenv(ROOT / "infra" / ".env")
    return psycopg2.connect(
        host=os.getenv("POSTGRES_HOST", "localhost"),
        port=int(os.getenv("POSTGRES_PORT", "5432")),
        dbname=os.getenv("POSTGRES_DB", "hazard"),
        user=os.getenv("POSTGRES_USER", "hazard"),
        password=os.getenv("POSTGRES_PASSWORD", "hazard"),
    )


def ensure_tables(conn: psycopg2.extensions.connection) -> None:
    with conn:
        with conn.cursor() as cur:
            cur.execute(NOWCAST_DDL)


def write_run(
    conn: psycopg2.extensions.connection,
    *,
    run_id: str,
    model_name: str,
    train_rows: int,
    test_rows: int,
    test_mae_pm25: float,
    test_rmse_pm25: float,
    test_r2_pm25: float | None,
    baseline_mae_pm25: float,
    mlflow_run_id: str | None,
    top_features: list[str],
) -> None:
    with conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO ml.model_runs (
                    run_id, model_name, train_rows, test_rows,
                    test_mae_pm25, test_rmse_pm25, test_r2_pm25,
                    baseline_mae_pm25, mlflow_run_id, top_features
                ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb)
                ON CONFLICT (run_id) DO UPDATE SET
                    test_mae_pm25 = EXCLUDED.test_mae_pm25,
                    test_rmse_pm25 = EXCLUDED.test_rmse_pm25,
                    test_r2_pm25 = EXCLUDED.test_r2_pm25,
                    baseline_mae_pm25 = EXCLUDED.baseline_mae_pm25,
                    mlflow_run_id = EXCLUDED.mlflow_run_id,
                    top_features = EXCLUDED.top_features
                """,
                (
                    run_id, model_name, train_rows, test_rows,
                    test_mae_pm25, test_rmse_pm25, test_r2_pm25,
                    baseline_mae_pm25, mlflow_run_id, json.dumps(top_features),
                ),
            )


def write_predictions(
    conn: psycopg2.extensions.connection,
    predictions: pd.DataFrame,
    *,
    run_id: str,
    model_name: str,
) -> int:
    """Upsert scored rows. `predictions` has one row per (location_key, target_at_utc)."""
    cols = [
        "location_key", "observed_at_utc", "target_at_utc",
        "actual_pm25", "actual_us_aqi", "predicted_pm25", "predicted_us_aqi",
        "predicted_aqi_category", "baseline_pm25",
    ]
    records = [
        (
            str(r.location_key),
            r.observed_at_utc.to_pydatetime(),
            r.target_at_utc.to_pydatetime(),
            None if pd.isna(r.actual_pm25) else float(r.actual_pm25),
            None if pd.isna(r.actual_us_aqi) else float(r.actual_us_aqi),
            float(r.predicted_pm25),
            float(r.predicted_us_aqi),
            str(r.predicted_aqi_category),
            None if pd.isna(r.baseline_pm25) else float(r.baseline_pm25),
        )
        for r in predictions[cols].itertuples(index=False)
    ]
    with conn:
        with conn.cursor() as cur:
            cur.executemany(
                """
                INSERT INTO ml.fct_pm25_nowcast (
                    location_key, observed_at_utc, target_at_utc,
                    actual_pm25, actual_us_aqi, predicted_pm25, predicted_us_aqi,
                    predicted_aqi_category, baseline_pm25, model_name, run_id
                ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (location_key, target_at_utc) DO UPDATE SET
                    actual_pm25 = EXCLUDED.actual_pm25,
                    actual_us_aqi = EXCLUDED.actual_us_aqi,
                    predicted_pm25 = EXCLUDED.predicted_pm25,
                    predicted_us_aqi = EXCLUDED.predicted_us_aqi,
                    predicted_aqi_category = EXCLUDED.predicted_aqi_category,
                    baseline_pm25 = EXCLUDED.baseline_pm25,
                    model_name = EXCLUDED.model_name,
                    run_id = EXCLUDED.run_id,
                    scored_at_utc = now()
                """,
                [(rec + (model_name, run_id)) for rec in records],
            )
    return len(records)


def latest_run(conn: psycopg2.extensions.connection) -> dict[str, Any] | None:
    with conn.cursor() as cur:
        cur.execute("SELECT * FROM ml.model_runs ORDER BY trained_at_utc DESC LIMIT 1")
        row = cur.fetchone()
        if row is None:
            return None
        cols = [d[0] for d in cur.description]
    return dict(zip(cols, row, strict=True))
