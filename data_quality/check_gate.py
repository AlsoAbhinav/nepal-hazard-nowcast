"""Run data_quality_probe.sql against Postgres and enforce the 0-FAIL gate.

This is the Airflow quality-gate task. It executes the core SQL probe directly
against Postgres, parses the `N PASS / M SKIP / K FAIL` verdict row, and
exits non-zero on any FAIL so downstream ML/serving never sees a bad batch.

Usage:
    python -m data_quality.check_gate
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

import psycopg2
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

GATE_RE = re.compile(r"(\d+)\s+PASS\s*/\s*(\d+)\s+SKIP\s*/\s*(\d+)\s+FAIL")


def parse_gate(line: str) -> tuple[int, int, int] | None:
    """Extract (passed, skipped, failed) from the probe's verdict line."""
    match = GATE_RE.search(line)
    if not match:
        return None
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def _connect():
    load_dotenv(ROOT / "infra" / ".env")
    return psycopg2.connect(
        host=os.getenv("POSTGRES_HOST", "localhost"),
        port=int(os.getenv("POSTGRES_PORT", "5432")),
        dbname=os.getenv("POSTGRES_DB", "hazard"),
        user=os.getenv("POSTGRES_USER", "hazard"),
        password=os.getenv("POSTGRES_PASSWORD", "hazard"),
    )


def run_probe(sql: str) -> tuple[int, int, int]:
    """Execute multi-statement probe SQL and return the final gate counts."""
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(sql)
            while True:
                if cur.description:
                    for row in cur.fetchall():
                        # Verdict row is a single-column string like '37 PASS / 4 SKIP / 0 FAIL'.
                        if row and isinstance(row[-1], str):
                            counts = parse_gate(row[-1])
                            if counts is not None:
                                return counts
                if not cur.nextset():
                    break
    raise RuntimeError("data_quality_probe.sql did not return a PASS/SKIP/FAIL gate line")


def main() -> None:
    parser = argparse.ArgumentParser(description="Enforce the Phase 2 data-quality gate")
    parser.add_argument("--probe", type=Path, default=Path(__file__).parent / "data_quality_probe.sql")
    parser.add_argument("--fail-on-skip", action="store_true", help="treat SKIP checks as failures")
    args = parser.parse_args()

    passed, skipped, failed = run_probe(args.probe.read_text(encoding="utf-8"))
    print(f"[quality-gate] {passed} PASS / {skipped} SKIP / {failed} FAIL")
    if failed > 0 or (args.fail_on_skip and skipped > 0):
        raise SystemExit(1)
    print("[quality-gate] OK — gold layer cleared for ML/serving")


if __name__ == "__main__":
    main()
