"""Unit tests for the quality-gate verdict parser (no DB needed)."""

from data_quality.check_gate import parse_gate


def test_parse_gate_reads_counts():
    assert parse_gate("37 PASS / 4 SKIP / 0 FAIL") == (37, 4, 0)


def test_parse_gate_ignores_unrelated_text():
    assert parse_gate("check_id | status") is None
