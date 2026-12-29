"""Phase 5 Postgres writer for rainfall-trigger risk predictions and run metadata.

Idempotent upsert on (site_key, target_date) for ml.fct_flood_risk and on run_id
for ml.flood_model_runs. hazard_app gets SELECT via scripts/grant_roles.sql
(which grants SELECT on ALL TABLES IN SCHEMA ml).
"""

from __future__ import annotations

import json
from typing import Any

import pandas as pd
import psycopg2.extensions

FLOOD_DDL = """
CREATE SCHEMA IF NOT EXISTS ml;

CREATE TABLE IF NOT EXISTS ml.fct_flood_risk (
    site_key                  text NOT NULL,
    district                  text NOT NULL,
    observed_date             date NOT NULL,          -- feature date t
    target_date               date NOT NULL,          -- forecast date t+1 (UTC day)
    latitude                  double precision NOT NULL,
    longitude                 double precision NOT NULL,
    elevation_m               double precision,
    rain_today_mm             double precision NOT NULL,
    rain_sum_7d_mm            double precision,
    soil_moisture_surface     double precision,
    prob_heavy_rain           double precision NOT NULL,  -- P(rain(t+1) >= threshold_mm)
    expected_rain_mm          double precision NOT NULL,  -- E[rain(t+1)]
    actual_rain_next_mm       double precision,           -- null when t+1 not observed yet
    actual_heavy_rain         boolean,
    risk_band                 text NOT NULL,              -- low/moderate/high/extreme
    threshold_mm              double precision NOT NULL,
    cls_model_name            text NOT NULL,
    reg_model_name            text NOT NULL,
    run_id                    text NOT NULL,
    scored_at_utc             timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (site_key, target_date)
);

CREATE INDEX IF NOT EXISTS idx_fct_flood_risk_target
    ON ml.fct_flood_risk (target_date DESC);

CREATE TABLE IF NOT EXISTS ml.flood_model_runs (
    run_id              text PRIMARY KEY,
    trained_at_utc      timestamptz NOT NULL DEFAULT now(),
    threshold_mm        double precision NOT NULL,
    train_start         date NOT NULL,
    train_end           date NOT NULL,
    test_start          date NOT NULL,
    test_end            date NOT NULL,
    train_rows          integer NOT NULL,
    test_rows           integer NOT NULL,
    test_base_rate      double precision NOT NULL,
    cls_model_name      text NOT NULL,
    test_roc_auc        double precision NOT NULL,
    test_pr_auc         double precision NOT NULL,
    test_brier          double precision NOT NULL,
    baseline_pr_auc     double precision NOT NULL,
    brier_skill_score   double precision NOT NULL,
    reg_model_name      text NOT NULL,
    test_rain_mae       double precision NOT NULL,
    baseline_rain_mae   double precision NOT NULL,
    mlflow_run_id       text,
    metrics             jsonb NOT NULL DEFAULT '{}'::jsonb,
    top_features        jsonb NOT NULL DEFAULT '[]'::jsonb
);
"""


def ensure_flood_tables(conn: psycopg2.extensions.connection) -> None:
    with conn:
        with conn.cursor() as cur:
            cur.execute(FLOOD_DDL)


def _opt_float(v: Any) -> float | None:
    return None if v is None or pd.isna(v) else float(v)


def _opt_date(v: Any):
    return None if v is None or pd.isna(v) else pd.Timestamp(v).date()


def write_flood_run(
    conn: psycopg2.extensions.connection,
    *,
    run_id: str,
    threshold_mm: float,
    train: pd.DataFrame,
    test: pd.DataFrame,
    cls_model_name: str,
    reg_model_name: str,
    metrics: dict[str, Any],
    mlflow_run_id: str | None,
    top_features: list[str],
) -> None:
    cm = metrics["classification"]
    rm = metrics["regression"]
    cls_m = cm["models"][cls_model_name]
    reg_m = rm["models"][reg_model_name]
    with conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO ml.flood_model_runs (
                    run_id, threshold_mm, train_start, train_end, test_start, test_end,
                    train_rows, test_rows, test_base_rate,
                    cls_model_name, test_roc_auc, test_pr_auc, test_brier,
                    baseline_pr_auc, brier_skill_score,
                    reg_model_name, test_rain_mae, baseline_rain_mae,
                    mlflow_run_id, metrics, top_features
                ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb)
                ON CONFLICT (run_id) DO UPDATE SET
                    threshold_mm = EXCLUDED.threshold_mm,
                    cls_model_name = EXCLUDED.cls_model_name,
                    test_roc_auc = EXCLUDED.test_roc_auc,
                    test_pr_auc = EXCLUDED.test_pr_auc,
                    test_brier = EXCLUDED.test_brier,
                    baseline_pr_auc = EXCLUDED.baseline_pr_auc,
                    brier_skill_score = EXCLUDED.brier_skill_score,
                    reg_model_name = EXCLUDED.reg_model_name,
                    test_rain_mae = EXCLUDED.test_rain_mae,
                    baseline_rain_mae = EXCLUDED.baseline_rain_mae,
                    mlflow_run_id = EXCLUDED.mlflow_run_id,
                    metrics = EXCLUDED.metrics,
                    top_features = EXCLUDED.top_features
                """,
                (
                    run_id, threshold_mm,
                    train["rain_date"].min().date(), train["target_date"].max().date(),
                    test["rain_date"].min().date(), test["target_date"].max().date(),
                    len(train), len(test), float(test["heavy_rain_next"].mean()),
                    cls_model_name, cls_m["roc_auc"], cls_m["pr_auc"], cls_m["brier"],
                    cm["models"]["prior"]["pr_auc"], cls_m["brier_skill_score"],
                    reg_model_name, reg_m["mae"], rm["models"]["persistence"]["mae"],
                    mlflow_run_id, json.dumps(metrics), json.dumps(top_features),
                ),
            )


def write_flood_predictions(
    conn: psycopg2.extensions.connection,
    predictions: pd.DataFrame,
) -> int:
    records = [
        (
            str(r.site_key), str(r.district),
            pd.Timestamp(r.observed_date).date(), pd.Timestamp(r.target_date).date(),
            float(r.latitude), float(r.longitude), _opt_float(r.elevation_m),
            float(r.rain_today_mm), _opt_float(r.rain_sum_7d_mm), _opt_float(r.soil_moisture_surface),
            float(r.prob_heavy_rain), float(r.expected_rain_mm),
            _opt_float(r.actual_rain_next_mm),
            None if pd.isna(r.actual_heavy_rain) else bool(r.actual_heavy_rain),
            str(r.risk_band), float(r.threshold_mm),
            str(r.cls_model_name), str(r.reg_model_name), str(r.run_id),
        )
        for r in predictions.itertuples(index=False)
    ]
    with conn:
        with conn.cursor() as cur:
            cur.executemany(
                """
                INSERT INTO ml.fct_flood_risk (
                    site_key, district, observed_date, target_date,
                    latitude, longitude, elevation_m,
                    rain_today_mm, rain_sum_7d_mm, soil_moisture_surface,
                    prob_heavy_rain, expected_rain_mm,
                    actual_rain_next_mm, actual_heavy_rain, risk_band, threshold_mm,
                    cls_model_name, reg_model_name, run_id
                ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (site_key, target_date) DO UPDATE SET
                    district = EXCLUDED.district,
                    observed_date = EXCLUDED.observed_date,
                    rain_today_mm = EXCLUDED.rain_today_mm,
                    rain_sum_7d_mm = EXCLUDED.rain_sum_7d_mm,
                    soil_moisture_surface = EXCLUDED.soil_moisture_surface,
                    prob_heavy_rain = EXCLUDED.prob_heavy_rain,
                    expected_rain_mm = EXCLUDED.expected_rain_mm,
                    actual_rain_next_mm = EXCLUDED.actual_rain_next_mm,
                    actual_heavy_rain = EXCLUDED.actual_heavy_rain,
                    risk_band = EXCLUDED.risk_band,
                    threshold_mm = EXCLUDED.threshold_mm,
                    cls_model_name = EXCLUDED.cls_model_name,
                    reg_model_name = EXCLUDED.reg_model_name,
                    run_id = EXCLUDED.run_id,
                    scored_at_utc = now()
                """,
                records,
            )
    return len(records)
