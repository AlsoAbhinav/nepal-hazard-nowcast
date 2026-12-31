"""Phase 4: train, evaluate, explain, and publish the Kathmandu PM2.5 nowcast.

Run from repo root with .venv active:
    python -m ml.train

Hard prerequisite: data_quality.check_gate must report 0 FAIL. Chronological
80/20 split, causal features only, baselines compared honestly (no fabricated
lifts), MLflow local file tracking, SHAP explanation, and idempotent Postgres
writeback to ml.fct_pm25_nowcast + ml.model_runs.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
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
from lightgbm import LGBMRegressor, early_stopping
from sklearn.impute import SimpleImputer
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from data_quality.check_gate import run_probe  # noqa: E402
from ml.features import (  # noqa: E402
    FEATURE_COLUMNS,
    TARGETS,
    aqi_category_from_us_aqi,
    build_features,
    chronological_split,
    load_gold_hourly,
)
from ml.writer import (  # noqa: E402
    connect,
    ensure_tables,
    make_engine,
    write_predictions,
    write_run,
)

ARTIFACTS = ROOT / "ml" / "artifacts"
MLRUNS = ROOT / "ml" / "mlruns"
MODEL_NAME = "lightgbm_pm25_nowcast_v1"


class PersistenceModel:
    """Honest domain baseline: predict next hour equals current hour."""

    def __init__(self, feature: str) -> None:
        self.feature = feature

    def fit(self, X: pd.DataFrame, y: pd.Series | None = None) -> "PersistenceModel":
        return self

    def predict(self, X: pd.DataFrame) -> np.ndarray:
        return X[self.feature].ffill().to_numpy(dtype=float)


def metrics(y_true: pd.Series, y_pred: np.ndarray) -> dict[str, float]:
    mask = np.isfinite(y_true.to_numpy()) & np.isfinite(y_pred)
    yt = y_true.to_numpy()[mask]
    yp = y_pred[mask]
    return {
        "mae": float(mean_absolute_error(yt, yp)),
        "rmse": float(math.sqrt(mean_squared_error(yt, yp))),
        "r2": float(r2_score(yt, yp)) if len(yt) > 2 else float("nan"),
    }


def make_ridge() -> Pipeline:
    return Pipeline([
        ("impute", SimpleImputer(strategy="median")),
        ("scale", StandardScaler()),
        ("ridge", Ridge(alpha=10.0)),
    ])


def make_lgbm() -> LGBMRegressor:
    return LGBMRegressor(
        n_estimators=300,
        learning_rate=0.05,
        num_leaves=15,
        min_child_samples=20,
        subsample=0.8,
        subsample_freq=1,
        colsample_bytree=0.8,
        reg_alpha=0.1,
        reg_lambda=1.0,
        random_state=42,
        n_jobs=2,
        verbosity=-1,
    )


def fit_lgbm_early_stop(
    model: LGBMRegressor,
    X_train: pd.DataFrame,
    y_train: pd.Series,
) -> LGBMRegressor:
    """Choose n_estimators on a chronological inner validation tail, then refit."""
    cut = int(len(X_train) * 0.85)
    model.set_params(n_estimators=600)
    model.fit(
        X_train.iloc[:cut], y_train.iloc[:cut],
        eval_X=X_train.iloc[cut:], eval_y=y_train.iloc[cut:],
        callbacks=[early_stopping(40, verbose=False)],
    )
    best = model.best_iteration_ or 150
    model.set_params(n_estimators=best)
    model.fit(X_train, y_train)
    return model


def shap_report(
    model: LGBMRegressor,
    X_test: pd.DataFrame,
    out_dir: Path,
) -> list[str]:
    """Mean |SHAP| ranking + bar chart for the primary PM2.5 model."""
    sample = X_test.dropna(subset=["pm2_5"]).tail(200)
    explainer = shap.TreeExplainer(model)
    values = explainer.shap_values(sample)
    explanation = shap.Explanation(
        values=np.asarray(values),
        base_values=explainer.expected_value,
        data=sample.to_numpy(),
        feature_names=list(sample.columns),
    )
    mean_abs = np.abs(np.asarray(values)).mean(axis=0)
    ranking = (
        pd.DataFrame({"feature": sample.columns, "mean_abs_shap": mean_abs})
        .sort_values("mean_abs_shap", ascending=False)
    )
    ranking.to_csv(out_dir / "shap_importance.csv", index=False)

    shap.plots.bar(explanation, show=False)
    plt.tight_layout()
    plt.savefig(out_dir / "shap_bar.png", dpi=110)
    plt.close("all")
    return ranking["feature"].head(10).tolist()


def build_scoreboard(
    features: pd.DataFrame,
    models: dict[str, dict[str, object]],
    selected: dict[str, str],
    run_id: str,
    hours: int = 168,
) -> pd.DataFrame:
    """One-step-ahead scores for the last `hours` feature rows plus the next hour."""
    tail = features.tail(hours).copy()
    X = tail[FEATURE_COLUMNS]
    pred_pm25 = np.clip(models["pm2_5_next"][selected["pm2_5_next"]].predict(X), 0.0, None)
    pred_aqi = np.clip(models["us_aqi_next"][selected["us_aqi_next"]].predict(X), 0.0, 500.0)
    out = pd.DataFrame({
        "location_key": tail["location_key"].to_numpy(),
        "observed_at_utc": tail["observed_at_utc"].to_numpy(),
        "target_at_utc": tail["observed_at_utc"] + pd.Timedelta(hours=1),
        "actual_pm25": tail["pm2_5_next"].to_numpy(),
        "actual_us_aqi": tail["us_aqi_next"].to_numpy(),
        "predicted_pm25": pred_pm25,
        "predicted_us_aqi": pred_aqi,
        "predicted_aqi_category": [aqi_category_from_us_aqi(v) for v in pred_aqi],
        "baseline_pm25": tail["pm2_5"].to_numpy(),
        "model_name": MODEL_NAME,
        "run_id": run_id,
    })
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="Train and publish the Nepal air-quality nowcast")
    parser.add_argument(
        "--hours-to-publish", type=int, default=168,
        help="number of recent feature hours to score and publish (default 168 = 7 days)",
    )
    args = parser.parse_args()

    # Hard dependency: never train on an ungated batch.
    passed, skipped, failed = run_probe((ROOT / "data_quality" / "data_quality_probe.sql").read_text(encoding="utf-8"))
    print(f"[train] quality gate: {passed} PASS / {skipped} SKIP / {failed} FAIL")
    if failed > 0:
        raise SystemExit(f"[train] gate FAIL={failed}; refusing to train on bad data")

    with make_engine().connect() as conn:
        raw = load_gold_hourly(conn)

    features = build_features(raw)
    train_df, test_df = chronological_split(features, test_fraction=0.2)
    train_df = train_df.dropna(subset=list(TARGETS))
    test_df = test_df.dropna(subset=list(TARGETS))
    X_train, X_test = train_df[FEATURE_COLUMNS], test_df[FEATURE_COLUMNS]

    models: dict[str, dict[str, object]] = {}
    results: dict[str, dict[str, dict[str, float]]] = {}
    for target in TARGETS:
        y_train, y_test = train_df[target], test_df[target]
        persistence = PersistenceModel("pm2_5" if target == "pm2_5_next" else "us_aqi")
        ridge = make_ridge().fit(X_train, y_train)
        lgbm = fit_lgbm_early_stop(make_lgbm(), X_train, y_train)
        models[target] = {"persistence": persistence, "ridge": ridge, "lgbm": lgbm}
        results[target] = {
            name: metrics(y_test, m.predict(X_test))
            for name, m in models[target].items()
        }
        print(
            f"[train] {target}: "
            f"persistence MAE={results[target]['persistence']['mae']:.3f}, "
            f"ridge MAE={results[target]['ridge']['mae']:.3f}, "
            f"lgbm MAE={results[target]['lgbm']['mae']:.3f} "
            f"(n_train={len(train_df)}, n_test={len(test_df)})"
        )

    # Honest model selection per target: publish whichever wins on the
    # chronological holdout (persistence beats LightGBM on the near-constant
    # us_aqi_next series, so we don't force a worse model into production).
    selected = {
        target: min(by_model, key=lambda name: by_model[name]["mae"])
        for target, by_model in results.items()
    }
    print(f"[train] selected models by holdout MAE: {selected}")

    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    # MLFLOW_TRACKING_URI lets Linux containers keep a container-local MLflow
    # file store (MLflow file store persists absolute OS-specific artifact
    # URIs in meta.yaml, so a store created on Windows has file:///R:/... paths).
    mlflow.set_tracking_uri(os.getenv("MLFLOW_TRACKING_URI") or MLRUNS.as_uri())
    mlflow.set_experiment("nepal-air-quality-nowcast")
    with mlflow.start_run(run_name=f"{MODEL_NAME}_{datetime.now(timezone.utc):%Y%m%dT%H%M%S}") as run:
        mlflow.log_param("model", MODEL_NAME)
        mlflow.log_param("source", "gold.fct_hourly_air_quality")
        mlflow.log_param("split", "chronological 80/20")
        mlflow.log_param("n_features", len(FEATURE_COLUMNS))
        mlflow.log_param("train_rows", len(train_df))
        mlflow.log_param("test_rows", len(test_df))
        mlflow.log_param("lgbm_n_estimators_pm25", models["pm2_5_next"]["lgbm"].n_estimators)
        for target, name in selected.items():
            mlflow.log_param(f"selected_{target}", name)
        for target, by_model in results.items():
            for name, m in by_model.items():
                for metric, val in m.items():
                    mlflow.log_metric(f"{target}_{name}_{metric}", val)

        top_features = shap_report(models["pm2_5_next"]["lgbm"], X_test, ARTIFACTS)
        mlflow.log_param("top_10_shap_features", ",".join(top_features))

        for target, bundle in models.items():
            suffix = "pm25" if target == "pm2_5_next" else "aqi"
            joblib.dump(bundle["lgbm"], ARTIFACTS / f"lgbm_{suffix}.joblib")
            mlflow.log_artifact(str(ARTIFACTS / f"lgbm_{suffix}.joblib"))
        mlflow.log_artifact(str(ARTIFACTS / "shap_importance.csv"))
        mlflow.log_artifact(str(ARTIFACTS / "shap_bar.png"))

        summary = {
            "mlflow_run_id": run.info.run_id,
            "model": MODEL_NAME,
            "train_rows": len(train_df),
            "test_rows": len(test_df),
            "metrics": results,
            "selected": selected,
            "top_10_shap_features": top_features,
            "gate": {"pass": passed, "skip": skipped, "fail": failed},
        }
        (ARTIFACTS / "metrics.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
        mlflow.log_artifact(str(ARTIFACTS / "metrics.json"))

    scoreboard = build_scoreboard(features, models, selected, run.info.run_id, args.hours_to_publish)
    conn = connect()
    try:
        ensure_tables(conn)
        write_run(
            conn,
            run_id=run.info.run_id,
            model_name=MODEL_NAME,
            train_rows=len(train_df),
            test_rows=len(test_df),
            test_mae_pm25=results["pm2_5_next"]["lgbm"]["mae"],
            test_rmse_pm25=results["pm2_5_next"]["lgbm"]["rmse"],
            test_r2_pm25=results["pm2_5_next"]["lgbm"]["r2"],
            baseline_mae_pm25=results["pm2_5_next"]["persistence"]["mae"],
            mlflow_run_id=run.info.run_id,
            top_features=top_features,
        )
        n = write_predictions(conn, scoreboard, run_id=run.info.run_id, model_name=MODEL_NAME)
    finally:
        conn.close()

    print(f"[train] published {n} scored hours to ml.fct_pm25_nowcast; mlflow run={run.info.run_id}")
    print(f"[train] top SHAP features: {', '.join(top_features)}")


if __name__ == "__main__":
    main()
