"""Phase 1 unit tests (no network, no DB).

Run: pytest -q
These tests prove the pure logic works. Integration (real APIs + Postgres)
is verified manually with the collector runner.
"""

from __future__ import annotations

import json
from pathlib import Path

from collectors.common.watermark import WatermarkStore
from collectors.common.raw_writer import _dedupe_hash, _sha256


def test_sha256_is_stable_for_same_payload():
    payload = {"a": 1, "b": [2, 3], "nested": {"x": "y"}}
    assert _sha256(payload) == _sha256(json.loads(json.dumps(payload)))


def test_sha256_changes_when_payload_changes():
    assert _sha256({"value": 1}) != _sha256({"value": 2})


def test_dedupe_hash_ignores_volatile_server_timing():
    """Regression test for the Open-Meteo generationtime_ms bug."""
    a = {"generationtime_ms": 0.4613, "hourly": {"pm2_5": [42.1, 39.8]}}
    b = {"generationtime_ms": 0.5915, "hourly": {"pm2_5": [42.1, 39.8]}}
    assert _sha256(a) != _sha256(b)      # raw responses differ
    assert _dedupe_hash(a) == _dedupe_hash(b)  # business content is identical


def test_watermark_round_trip(tmp_path: Path):
    store = WatermarkStore(tmp_path / "state" / "watermarks.json")
    assert store.get("openaq") is None

    store.set("openaq", "2026-12-22T00:00:00+00:00")
    store.set("open_meteo_air_quality", "2026-12-22")

    assert store.get("openaq") == "2026-12-22T00:00:00+00:00"
    assert store.get("open_meteo_air_quality") == "2026-12-22"

    # Re-read from disk to prove it persisted.
    store2 = WatermarkStore(tmp_path / "state" / "watermarks.json")
    assert store2.get("openaq") == "2026-12-22T00:00:00+00:00"
