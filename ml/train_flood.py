"""Phase 5: train and publish the Nepal rainfall-trigger flood/landslide model.

What is predicted:
  - P(rainfall on day t+1 >= threshold_mm)  (classification; default 25 mm/day)
  - expected rainfall on day t+1 in mm     (regression)

Honesty notes:
  - Labels are REAL future rainfall from Open-Meteo ERA5-Land archive in
    gold.fct_monsoon_daily_rainfall — NOT landslide inventory labels. This is a
    rainfall-trigger hazard model, a driver of floods/landslides, not an
    official Nepal DFO warning system.
  - Hard gate: both data_quality_probe.sql (41 checks) and monsoon_probe.sql
    (6 checks) must report FAIL = 0 before any training.
  - Chronological split by calendar date with a 1-day target embargo. Default
    supervised window ends 2026-09-30 so the holdout tests monsoon 2026 rather
    than dry winter months. Live map scoring also scores the latest dates in gold.

Usage:
    python -m ml.train_flood
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import uuid
import warnings
from datetime import datetime, timezone
from pathlib import Path

import joblib
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import mlflow
import numpy as np
import pandas as pd
import shap
from lightgbm import LGBMClassifier, LGBMRegressor, early_stopping
from sklearn.dummy import DummyClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.metrics import (
    average_precision_score,
    brier_score_loss,
    confusion_matrix,
    f1_score,
    mean_absolute_error,
    mean_squared_error,
    precision_score,
    r2_score,
    recall_score,
    roc_auc_score,
)
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from data_quality.check_gate import run_probe  # noqa: E402
from ml.flood_features import (  # noqa: E402
    FEATURE_COLUMNS,
    THRESHOLD_MM_DEFAULT,
    build_flood_features,
    chronological_split,
    load_monsoon_daily,
    risk_band,
    supervised_frame,
)  # noqa: E402
from ml.flood_writer import (  # noqa: E402
    ensure_flood_tables,
    write_flood_predictions,
    write_flood_run,
)  # noqa: E402
from ml.writer import connect, make_engine  # noqa: E402

MLRUNS = ROOT / "ml" / "mlruns"
ARTIFACTS = ROOT / "ml" / "artifacts" / "flood"
PROBE_DIR = ROOT / "data_quality"


def enforce_gates() -> None:
    for name in ("data_quality_probe.sql", "monsoon_probe.sql"):
        passed, skipped, failed = run_probe((PROBE_DIR / name).read_text(encoding="utf-8"))
        print(f"[train-flood] {name}: {passed} PASS / {skipped} SKIP / {failed} FAIL")
        if failed > 0:
            raise SystemExit(f"[train-flood] gate {name} FAIL={failed}; refusing to train")


def _cls_metrics(y_true: np.ndarray, proba: np.ndarray, prior_brier: float) -> dict:
    pred = (proba >= 0.5).astype(int)
    tn, fp, fn, tp = confusion_matrix(y_true, pred, labels=[0, 1]).ravel()
    brier = float(brier_score_loss(y_true, proba))
    return {
        "roc_auc": float(roc_auc_score(y_true, proba)),
        "pr_auc": float(average_precision_score(y_true, proba)),
        "brier": brier,
        "brier_skill_score": float(1.0 - brier / prior_brier) if prior_brier > 0 else 0.0,
        "precision_at_05": float(precision_score(y_true, pred, zero_division=0)),
        "recall_at_05": float(recall_score(y_true, pred, zero_division=0)),
        "f1_at_05": float(f1_score(y_true, pred, zero_division=0)),
        "tp": int(tp), "fp": int(fp), "tn": int(tn), "fn": int(fn),
    }


def _reg_metrics(y_true: np.ndarray, pred: np.ndarray) -> dict:
    return {
        "mae": float(mean_absolute_error(y_true, pred)),
        "rmse": float(np.sqrt(mean_squared_error(y_true, pred))),
        "r2": float(r2_score(y_true, pred)),
    }


def run(threshold_mm: float, supervised_end_date: str) -> dict:
    enforce_gates()
    ARTIFACTS.mkdir(parents=True, exist_ok=True)

    engine = make_engine()
    raw = load_monsoon_daily(engine, end_date=None)
    features = build_flood_features(raw, threshold_mm=threshold_mm)
    sup = supervised_frame(features, end_date=supervised_end_date)
    train, test = chronological_split(sup, test_fraction=0.2)

    X_train, y_cls_train = train[FEATURE_COLUMNS], train["heavy_rain_next"].to_numpy(dtype=int)
    X_test, y_cls_test = test[FEATURE_COLUMNS], test["heavy_rain_next"].to_numpy(dtype=int)
    y_reg_train = train["target_rain_next_mm"].to_numpy(dtype=float)
    y_reg_test = test["target_rain_next_mm"].to_numpy(dtype=float)

    # ---- 1. Classification: P(rain(t+1) >= threshold_mm) ----
    # Unweighted log-loss on purpose: we publish prob_heavy_rain as a PROBABILITY
    # on a map and score Brier skill, so we must not distort class priors with
    # class_weight='balanced' (which forces predicted mean toward 0.5 and wrecks
    # calibration — verified in our first run where Brier rose to 0.39 vs 0.18 prior).
    # LightGBM tree count is early-stopped on a monsoon-2025 validation slice
    # (2025-08-17..2025-09-30) INSIDE train, then refit on the full train set.
    val_mask = (train["rain_date"] >= "2025-08-17") & (train["rain_date"] <= "2025-09-30")
    lgbm_cls = LGBMClassifier(
        n_estimators=600, learning_rate=0.03, num_leaves=15, min_child_samples=50,
        colsample_bytree=0.8, subsample=0.8, subsample_freq=1,
        random_state=42, verbose=-1,
    )
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message=".*eval_set.*is deprecated.*")
        lgbm_cls.fit(
            train.loc[~val_mask, FEATURE_COLUMNS].to_numpy(),
            train.loc[~val_mask, "heavy_rain_next"].to_numpy(dtype=int),
            eval_set=[(
                train.loc[val_mask, FEATURE_COLUMNS].to_numpy(),
                train.loc[val_mask, "heavy_rain_next"].to_numpy(dtype=int),
            )],
            callbacks=[early_stopping(50, verbose=False)],
        )
    lgbm_best_iter = int(lgbm_cls.best_iteration_ or 100)
    lgbm_cls.set_params(n_estimators=max(20, lgbm_best_iter))
    lgbm_cls.fit(X_train, y_cls_train)

    cls_models = {
        "prior": DummyClassifier(strategy="prior"),
        "logreg": Pipeline([
            ("imputer", SimpleImputer(strategy="median")),
            ("scaler", StandardScaler()),
            ("clf", LogisticRegression(C=1.0, max_iter=2000, random_state=42)),
        ]),
        "lgbm": lgbm_cls,
    }
    cls_metrics: dict[str, dict] = {}
    prior_brier = 0.0
    for name, model in cls_models.items():
        if name != "lgbm":  # lgbm already fit on full train above
            model.fit(X_train, y_cls_train)
        proba = model.predict_proba(X_test)[:, 1]
        if name == "prior":
            prior_brier = float(brier_score_loss(y_cls_test, proba))
        cls_metrics[name] = _cls_metrics(y_cls_test, proba, prior_brier)

    # Winner chosen by PR-AUC (more informative than ROC-AUC on imbalanced events).
    cls_best_name = max(("logreg", "lgbm"), key=lambda n: cls_metrics[n]["pr_auc"])

    # ---- 2. Regression: expected 24h rainfall on day t+1 ----
    reg_models = {
        "ridge": Pipeline([
            ("imputer", SimpleImputer(strategy="median")),
            ("scaler", StandardScaler()),
            ("reg", Ridge(alpha=1.0)),
        ]),
        # regression_l1 directly optimizes MAE, robust to heavy right tail of rain.
        "lgbm": LGBMRegressor(
            objective="regression_l1",
            n_estimators=500, learning_rate=0.05, num_leaves=31, min_child_samples=20,
            colsample_bytree=0.8, subsample=0.8, subsample_freq=1,
            random_state=42, verbose=-1,
        ),
    }
    reg_metrics: dict[str, dict] = {
        "persistence": _reg_metrics(y_reg_test, test["rain_sum_mm"].to_numpy(dtype=float)),
    }
    for name, model in reg_models.items():
        model.fit(X_train, y_reg_train)
        pred = np.maximum(model.predict(X_test), 0.0)
        reg_metrics[name] = _reg_metrics(y_reg_test, pred)
    reg_best_name = min(("ridge", "lgbm"), key=lambda n: reg_metrics[n]["mae"])

    # ---- SHAP on the LightGBM classifier (tree explainability reference) ----
    explainer = shap.TreeExplainer(cls_models["lgbm"])
    shap_values = explainer.shap_values(X_test)
    if isinstance(shap_values, list):  # older shap list output for binary clf
        shap_values = shap_values[1]
    if shap_values.ndim == 3:
        shap_values = shap_values[:, :, 1]
    mean_abs = np.abs(shap_values).mean(axis=0)
    shap_df = (
        pd.DataFrame({"feature": FEATURE_COLUMNS, "mean_abs_shap": mean_abs})
        .sort_values("mean_abs_shap", ascending=False)
        .reset_index(drop=True)
    )
    shap_df.to_csv(ARTIFACTS / "shap_importance.csv", index=False)
    top_features = shap_df["feature"].head(10).tolist()

    plt.figure(figsize=(8, 4.5))
    top10 = shap_df.head(10).iloc[::-1]
    plt.barh(top10["feature"], top10["mean_abs_shap"], color="#0ea5e9")
    plt.title(f"SHAP mean(|value|) — lgbm classifier (heavy rain >= {threshold_mm:g} mm)")
    plt.tight_layout()
    plt.savefig(ARTIFACTS / "shap_bar.png", dpi=120)
    plt.close()

    joblib.dump(cls_models[cls_best_name], ARTIFACTS / f"cls_{cls_best_name}.joblib")
    joblib.dump(reg_models[reg_best_name], ARTIFACTS / f"reg_{reg_best_name}.joblib")

    metrics = {
        "threshold_mm": threshold_mm,
        "supervised_end_date": supervised_end_date,
        "selection_rule": {"classification": "max test PR-AUC", "regression": "min test MAE"},
        "shap_model": "lgbm_classifier",
        "lgbm_best_iteration": lgbm_best_iter,
        "classification": {"models": cls_metrics, "selected": cls_best_name},
        "regression": {"models": reg_metrics, "selected": reg_best_name},
    }
    (ARTIFACTS / "metrics.json").write_text(json.dumps(metrics, indent=2), encoding="utf-8")

    # ---- Score all dates with full 14d feature history for serving/history ----
    score_df = features.dropna(subset=["rain_sum_14d"]).copy().reset_index(drop=True)
    score_X = score_df[FEATURE_COLUMNS]
    prob_all = cls_models[cls_best_name].predict_proba(score_X)[:, 1]
    rain_pred_all = np.maximum(reg_models[reg_best_name].predict(score_X), 0.0)

    run_id = uuid.uuid4().hex[:12]
    out_df = pd.DataFrame({
        "site_key": score_df["site_key"],
        "district": score_df["district"],
        "observed_date": score_df["rain_date"],
        "target_date": score_df["target_date"],
        "latitude": score_df["latitude"],
        "longitude": score_df["longitude"],
        "elevation_m": score_df["elevation_m"],
        "rain_today_mm": score_df["rain_sum_mm"],
        "rain_sum_7d_mm": score_df["rain_sum_7d"],
        "soil_moisture_surface": score_df["soil_moisture_surface_mean"],
        "prob_heavy_rain": prob_all,
        "expected_rain_mm": rain_pred_all,
        "actual_rain_next_mm": score_df["target_rain_next_mm"],
        "actual_heavy_rain": score_df["heavy_rain_next"].map(
            lambda v: None if pd.isna(v) else bool(v == 1)
        ),
        "risk_band": [risk_band(p) for p in prob_all],
        "threshold_mm": threshold_mm,
        "cls_model_name": cls_best_name,
        "reg_model_name": reg_best_name,
        "run_id": run_id,
    })

    mlflow.set_tracking_uri(os.getenv("MLFLOW_TRACKING_URI") or MLRUNS.as_uri())
    mlflow.set_experiment("nepal-flood-rainfall-trigger")
    with mlflow.start_run(run_name=f"flood_{cls_best_name}_{datetime.now(timezone.utc):%Y%m%dT%H%M%S}") as run_info:
        mlflow.log_param("threshold_mm", threshold_mm)
        mlflow.log_param("source", "gold.fct_monsoon_daily_rainfall")
        mlflow.log_param("supervised_end_date", supervised_end_date)
        mlflow.log_param("n_features", len(FEATURE_COLUMNS))
        mlflow.log_param("train_rows", len(train))
        mlflow.log_param("test_rows", len(test))
        mlflow.log_param("selected_cls", cls_best_name)
        mlflow.log_param("selected_reg", reg_best_name)
        for cname, cmvals in cls_metrics.items():
            for k, v in cmvals.items():
                mlflow.log_metric(f"cls_{cname}_{k}", v)
        for rname, rmvals in reg_metrics.items():
            for k, v in rmvals.items():
                mlflow.log_metric(f"reg_{rname}_{k}", v)
        mlflow.log_artifact(str(ARTIFACTS / "metrics.json"))
        mlflow.log_artifact(str(ARTIFACTS / "shap_importance.csv"))
        mlflow.log_artifact(str(ARTIFACTS / "shap_bar.png"))
        mlflow_run_id = run_info.info.run_id

    conn = connect()
    try:
        ensure_flood_tables(conn)
        write_flood_run(
            conn,
            run_id=run_id,
            threshold_mm=threshold_mm,
            train=train,
            test=test,
            cls_model_name=cls_best_name,
            reg_model_name=reg_best_name,
            metrics=metrics,
            mlflow_run_id=mlflow_run_id,
            top_features=top_features,
        )
        n = write_flood_predictions(conn, out_df)
    finally:
        conn.close()

    print(
        f"[train-flood] split: train {len(train)} rows "
        f"(features {train['rain_date'].min().date()}..{train['rain_date'].max().date()}) | "
        f"test {len(test)} rows (features {test['rain_date'].min().date()}..{test['rain_date'].max().date()})"
    )
    print(
        f"[train-flood] cls test base rate={test['heavy_rain_next'].mean():.3f} | "
        f"winner={cls_best_name}: PR-AUC={cls_metrics[cls_best_name]['pr_auc']:.3f} "
        f"(prior {cls_metrics['prior']['pr_auc']:.3f}, logreg {cls_metrics['logreg']['pr_auc']:.3f}, "
        f"lgbm {cls_metrics['lgbm']['pr_auc']:.3f}), "
        f"ROC-AUC={cls_metrics[cls_best_name]['roc_auc']:.3f}, "
        f"Brier={cls_metrics[cls_best_name]['brier']:.4f}"
    )
    print(
        f"[train-flood] reg winner={reg_best_name}: MAE={reg_metrics[reg_best_name]['mae']:.3f} mm "
        f"(persistence {reg_metrics['persistence']['mae']:.3f}, "
        f"ridge {reg_metrics['ridge']['mae']:.3f}, lgbm {reg_metrics['lgbm']['mae']:.3f} mm)"
    )
    print(f"[train-flood] published {n} site-day rows to ml.fct_flood_risk; mlflow run={mlflow_run_id}")
    print(f"[train-flood] top SHAP: {', '.join(top_features)}")
    return metrics


def main() -> None:
    parser = argparse.ArgumentParser(description="Train Phase 5 monsoon rainfall-trigger model")
    parser.add_argument("--threshold-mm", type=float, default=THRESHOLD_MM_DEFAULT)
    parser.add_argument("--supervised-end-date", type=str, default="2026-09-30")
    args = parser.parse_args()
    run(threshold_mm=args.threshold_mm, supervised_end_date=args.supervised_end_date)


if __name__ == "__main__":
    main()
