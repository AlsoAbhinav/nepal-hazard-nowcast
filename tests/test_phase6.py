"""Phase 6 unit tests (no network, no Postgres, no Airflow install needed).

Covers:
  - per-source poll timestamps and monotonic business watermarks
  - inter-process locking / lost-update protection on watermarks.json
  - polling-freshness gate evaluation (dedupe-safe, clock skew, optional sources)
  - dbt advisory-lock wrapper retry/timeout/command logic (fake cursor)
  - DAG wiring contracts via AST (runs without airflow installed on host)
"""

from __future__ import annotations

import ast
import importlib.util
import json
import multiprocessing as mp
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from collectors.common.watermark import WatermarkStore
from data_quality.check_freshness import (
    DEFAULT_REQUIRED_SOURCES,
    canonical_source,
    evaluate_freshness,
    summarize,
)

ROOT = Path(__file__).resolve().parents[1]


def _load_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


run_dbt = _load_module(ROOT / "scripts" / "run_dbt.py", "run_dbt_for_tests")


# ---------------------------------------------------------------------------
# WatermarkStore
# ---------------------------------------------------------------------------


def _mp_writer(path_str: str, prefix: str, count: int) -> None:
    store = WatermarkStore(Path(path_str))
    for i in range(count):
        src = f"{prefix}_{i}"
        store.set(src, f"2026-12-{i + 1:02d}")


def test_watermark_tracks_polled_at_per_source(tmp_path: Path):
    store = WatermarkStore(tmp_path / "watermarks.json")
    store.set("open_meteo_air_quality", "2026-12-30")
    snap1 = store.snapshot()
    assert snap1["open_meteo_air_quality"] == "2026-12-30"
    assert store.get_polled_at("open_meteo_air_quality") is not None

    store.set("open_meteo_monsoon_archive", "2026-12-29")
    assert store.get_polled_at("open_meteo_air_quality") == snap1["_polled_at"]["open_meteo_air_quality"]
    assert store.get_polled_at("open_meteo_monsoon_archive") is not None


def test_watermark_monotonic_backfill_does_not_regress_but_stamps_poll(tmp_path: Path):
    store = WatermarkStore(tmp_path / "watermarks.json")
    store.set("open_meteo_monsoon_archive", "2026-12-28", monotonic=True)
    first_poll = store.get_polled_at("open_meteo_monsoon_archive")

    # Older backfill window (e.g. 2025 dates) must not move business watermark backwards.
    store.set("open_meteo_monsoon_archive", "2025-08-10", monotonic=True)
    assert store.get("open_meteo_monsoon_archive") == "2026-12-28"
    assert store.get_polled_at("open_meteo_monsoon_archive") >= (first_poll or "")

    # Higher business watermark advances normally.
    store.set("open_meteo_monsoon_archive", "2026-12-30", monotonic=True)
    assert store.get("open_meteo_monsoon_archive") == "2026-12-30"


def test_watermark_legacy_file_without_polled_at(tmp_path: Path):
    p = tmp_path / "watermarks.json"
    p.write_text(json.dumps({"open_meteo_air_quality": "2026-12-01"}), encoding="utf-8")
    store = WatermarkStore(p)
    assert store.get_polled_at("open_meteo_air_quality") is None
    store.set("open_meteo_air_quality", "2026-12-02")
    assert store.get_polled_at("open_meteo_air_quality") is not None


@pytest.mark.skipif(mp.get_start_method(allow_none=True) == "fork" and False, reason="")
def test_watermark_concurrent_processes_no_lost_updates(tmp_path: Path):
    """10 processes x 8 sources concurrently -> all 80 keys must survive."""
    p = tmp_path / "watermarks.json"
    procs = [
        mp.Process(target=_mp_writer, args=(str(p), f"proc{c}", 8))
        for c in range(10)
    ]
    for proc in procs:
        proc.start()
    for proc in procs:
        proc.join(timeout=30)
        assert proc.exitcode == 0, f"writer exited with {proc.exitcode}"

    data = json.loads(p.read_text(encoding="utf-8"))
    for c in range(10):
        for i in range(8):
            key = f"proc{c}_{i}"
            assert data[key] == f"2026-12-{i + 1:02d}"
            assert key in data["_polled_at"]
    # No leftover temp files from atomic replace.
    assert list(tmp_path.glob("*.tmp")) == []


# ---------------------------------------------------------------------------
# Polling freshness gate
# ---------------------------------------------------------------------------


def test_freshness_dedupe_safe_when_poll_recent(tmp_path: Path):
    now = datetime.now(timezone.utc)
    store = WatermarkStore(tmp_path / "watermarks.json")
    for src in DEFAULT_REQUIRED_SOURCES:
        store.set(src, "2026-01-01")  # business watermark unchanged (deduped payload)
    results = evaluate_freshness(store.snapshot(), now=now, max_age_hours=6)
    passed, skipped, failed = summarize(results)
    assert (passed, skipped, failed) == (4, 1, 0)  # 4 required PASS, openaq SKIP
    assert all(r["status"] != "FAIL" for r in results)


def test_freshness_fails_on_stale_or_missing_required_poll():
    now = datetime(2026, 12, 31, 12, 0, tzinfo=timezone.utc)
    old = (now - timedelta(hours=7)).isoformat()
    fresh = (now - timedelta(hours=1)).isoformat()
    state = {
        "_polled_at": {
            "open_meteo_air_quality": fresh,
            "open_meteo_weather_archive": old,
            "open_meteo_elevation": fresh,
            # open_meteo_monsoon_archive intentionally missing
            "openaq": (now - timedelta(hours=100)).isoformat(),  # optional stale -> SKIP not FAIL
        }
    }
    results = evaluate_freshness(state, now=now, max_age_hours=6)
    by_src = {r["source"]: r["status"] for r in results}
    assert by_src["open_meteo_air_quality"] == "PASS"
    assert by_src["open_meteo_weather_archive"] == "FAIL"
    assert by_src["open_meteo_monsoon_archive"] == "FAIL"
    assert by_src["openaq"] == "SKIP"
    assert summarize(results) == (2, 1, 2)


def test_freshness_flags_future_timestamp_clock_skew():
    now = datetime(2026, 12, 31, 12, 0, tzinfo=timezone.utc)
    future = (now + timedelta(hours=2)).isoformat()
    r = evaluate_freshness(
        {"_polled_at": {"open_meteo_elevation": future}},
        required_sources=("open_meteo_elevation",),
        optional_sources=(),
        now=now,
    )
    assert r[0]["status"] == "FAIL"
    assert "clock skew" in r[0]["detail"]


def test_freshness_source_aliases():
    assert canonical_source("nepal_monsoon") == "open_meteo_monsoon_archive"
    assert canonical_source("open_meteo_aq") == "open_meteo_air_quality"
    assert canonical_source("unknown_custom") == "unknown_custom"


# ---------------------------------------------------------------------------
# dbt advisory-lock wrapper
# ---------------------------------------------------------------------------


class _FakeCursor:
    def __init__(self, answers: list[bool]):
        self.answers = list(answers)
        self.calls = 0

    def execute(self, sql, params=None):
        self.calls += 1

    def fetchone(self):
        return (self.answers.pop(0) if self.answers else True,)


def test_dbt_lock_acquires_after_contention():
    cur = _FakeCursor([False, False, True])
    clock = {"t": 0.0}

    def fake_sleep(seconds: float) -> None:
        clock["t"] += seconds

    ok = run_dbt.acquire_lock(
        cur,
        timeout_seconds=30.0,
        sleep_fn=fake_sleep,
        monotonic_fn=lambda: clock["t"],
    )
    assert ok is True
    assert cur.calls == 3


def test_dbt_lock_times_out_when_held():
    cur = _FakeCursor([False] * 100)
    clock = {"t": 0.0}

    def fake_sleep(seconds: float) -> None:
        clock["t"] += seconds

    ok = run_dbt.acquire_lock(
        cur,
        timeout_seconds=5.0,
        sleep_fn=fake_sleep,
        monotonic_fn=lambda: clock["t"],
    )
    assert ok is False
    assert clock["t"] >= 5.0


def test_dbt_build_command_includes_target_and_extra_args(tmp_path: Path):
    cmd = run_dbt.build_command(
        target="docker",
        project_dir=tmp_path / "warehouse",
        profiles_dir=tmp_path / "warehouse",
        extra_args=["--select", "fct_monsoon_daily_rainfall"],
    )
    assert cmd[:2] == ["dbt", "build"]
    assert "--target" in cmd and cmd[cmd.index("--target") + 1] == "docker"
    assert cmd[-2:] == ["--select", "fct_monsoon_daily_rainfall"]


# ---------------------------------------------------------------------------
# DAG wiring contracts (AST/source level - no Airflow package required)
# ---------------------------------------------------------------------------


def test_daily_dag_has_phase6_gates_and_serialization():
    text = (ROOT / "orchestration" / "dags" / "nepal_hazard_daily.py").read_text(encoding="utf-8")
    tree = ast.parse(text)
    task_ids: dict[str, str] = {}
    pools: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Name):
                if node.value.func.id in {"BashOperator", "PythonOperator"}:
                    task_ids[name] = name
                    for kw in node.value.keywords:
                        if kw.arg == "pool" and isinstance(kw.value, ast.Constant):
                            pools[name] = str(kw.value.value)

    for required in (
        "collect_aq",
        "collect_monsoon",
        "dbt_build",
        "quarantine",
        "quality_gate",
        "freshness_check",
        "train_pm25",
        "train_flood",
        "grant_roles",
        "warm_cache",
    ):
        assert required in task_ids, f"missing task {required}"

    assert pools.get("dbt_build") == "warehouse_dbt"
    assert "run_dbt.py --target docker" in text
    assert "monsoon_probe.sql" in text
    assert "python -m ml.train\"" in text or "ML_ENV + \"python -m ml.train\"" in text
    assert "python -m ml.train_flood" in text
    assert "MLFLOW_TRACKING_URI=" in text
    assert "python -m serving.cache_warmer" in text
    assert "python -m data_quality.check_freshness" in text

    # Linear downstream chain string in DAG file.
    assert "freshness_check >> train_pm25 >> train_flood >> grant_roles >> warm_cache" in text
    assert "max_active_runs=1" in text


def test_backfill_dag_shares_dbt_pool_and_guard():
    text = (ROOT / "orchestration" / "dags" / "nepal_hazard_backfill.py").read_text(encoding="utf-8")
    assert 'pool="warehouse_dbt"' in text
    assert "scripts/run_dbt.py --target docker" in text
    assert "nepal_monsoon" in text
    assert "max_active_runs=1" in text
