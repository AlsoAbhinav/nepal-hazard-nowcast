"""Run `dbt build` while holding a Postgres session-level advisory lock.

Why: dbt's default table materialization creates temporary relations named
`<model>__dbt_tmp` inside the target schema and renames them into place. Two
concurrent `dbt build` processes against the same Postgres database (e.g. a
host run plus Airflow `dbt_build`, or two DAG runs) collide on those names.

An advisory lock keyed on `hashtext('nepal_hazard_dbt_build')` serializes builds
at the database level across containers, hosts and users, independent of
Airflow's scheduler state. Airflow DAGs also assign `dbt_build` to a 1-slot
`warehouse_dbt` pool so queued runs wait in the scheduler rather than holding
worker slots. Session locks auto-release if the process/connection dies.

Usage:
    python scripts/run_dbt.py --target dev
    python /opt/airflow/scripts/run_dbt.py --target docker
    python scripts/run_dbt.py --target dev -- --select fct_monsoon_daily_rainfall
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Callable

import psycopg2
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
LOCK_NAME = "nepal_hazard_dbt_build"
ACQUIRE_SQL = "SELECT pg_try_advisory_lock(hashtext(%s)::bigint)"
RELEASE_SQL = "SELECT pg_advisory_unlock(hashtext(%s)::bigint)"


def _connect():
    load_dotenv(ROOT / "infra" / ".env")
    conn = psycopg2.connect(
        host=os.getenv("POSTGRES_HOST", "localhost"),
        port=int(os.getenv("POSTGRES_PORT", "5432")),
        dbname=os.getenv("POSTGRES_DB", "hazard"),
        user=os.getenv("POSTGRES_USER", "hazard"),
        password=os.getenv("POSTGRES_PASSWORD", "hazard"),
    )
    # Session-level advisory locks must not live inside an open transaction.
    conn.autocommit = True
    return conn


def acquire_lock(
    cur,
    *,
    timeout_seconds: float,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
) -> bool:
    start = monotonic_fn()
    attempt = 0
    while True:
        attempt += 1
        cur.execute(ACQUIRE_SQL, (LOCK_NAME,))
        row = cur.fetchone()
        if row and row[0]:
            return True
        elapsed = monotonic_fn() - start
        remaining = timeout_seconds - elapsed
        if remaining <= 0:
            return False
        if attempt == 1 or attempt % 5 == 0:
            print(
                f"[dbt-guard] lock '{LOCK_NAME}' held by another build; "
                f"waiting ({elapsed:.0f}s elapsed, {timeout_seconds:g}s timeout)",
                flush=True,
            )
        sleep_fn(min(2.0, remaining))


def build_command(
    *,
    target: str,
    project_dir: Path,
    profiles_dir: Path,
    extra_args: list[str] | None = None,
) -> list[str]:
    cmd = [
        "dbt",
        "build",
        "--project-dir",
        str(project_dir),
        "--profiles-dir",
        str(profiles_dir),
        "--target",
        target,
    ]
    if extra_args:
        cmd.extend(extra_args)
    return cmd


def run_dbt_build(
    *,
    target: str,
    project_dir: Path,
    profiles_dir: Path,
    lock_timeout_seconds: float = 600.0,
    extra_args: list[str] | None = None,
) -> int:
    conn = _connect()
    cur = conn.cursor()
    acquired = False
    try:
        acquired = acquire_lock(cur, timeout_seconds=lock_timeout_seconds)
        if not acquired:
            print(
                f"[dbt-guard] timed out after {lock_timeout_seconds:g}s waiting for "
                f"advisory lock '{LOCK_NAME}'",
                file=sys.stderr,
                flush=True,
            )
            return 2
        print(f"[dbt-guard] acquired advisory lock '{LOCK_NAME}'", flush=True)
        cmd = build_command(
            target=target,
            project_dir=project_dir,
            profiles_dir=profiles_dir,
            extra_args=extra_args,
        )
        print(f"[dbt-guard] running: {' '.join(cmd)}", flush=True)
        proc = subprocess.run(cmd, cwd=str(project_dir))
        return int(proc.returncode)
    finally:
        try:
            if acquired:
                cur.execute(RELEASE_SQL, (LOCK_NAME,))
                print(f"[dbt-guard] released advisory lock '{LOCK_NAME}'", flush=True)
        except Exception as exc:  # pragma: no cover - defensive cleanup
            print(f"[dbt-guard] warning releasing lock: {exc}", file=sys.stderr)
        finally:
            cur.close()
            conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Run dbt build under a Postgres advisory lock")
    parser.add_argument("--target", default=os.getenv("DBT_TARGET", "dev"))
    parser.add_argument("--project-dir", type=Path, default=ROOT / "warehouse")
    parser.add_argument("--profiles-dir", type=Path, default=ROOT / "warehouse")
    parser.add_argument("--lock-timeout-seconds", type=float, default=600.0)
    parser.add_argument(
        "extra",
        nargs=argparse.REMAINDER,
        help="extra flags passed to `dbt build` (place after `--`)",
    )
    args = parser.parse_args()
    extra = list(args.extra or [])
    if extra and extra[0] == "--":
        extra = extra[1:]

    rc = run_dbt_build(
        target=args.target,
        project_dir=args.project_dir.resolve(),
        profiles_dir=args.profiles_dir.resolve(),
        lock_timeout_seconds=args.lock_timeout_seconds,
        extra_args=extra,
    )
    raise SystemExit(rc)


if __name__ == "__main__":
    main()
