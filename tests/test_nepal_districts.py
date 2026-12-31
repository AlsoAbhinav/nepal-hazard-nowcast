"""Guardrails for the canonical 77 district-headquarters dataset."""

from __future__ import annotations

from collections import Counter

from collectors.sources.nepal_locations import NEPAL_DISTRICTS
from collectors.sources.monsoon_sites import MONSOON_SITES

EXPECTED_PROVINCE_COUNTS = {
    "Koshi": 14,
    "Madhesh": 8,
    "Bagmati": 13,
    "Gandaki": 11,
    "Lumbini": 12,
    "Karnali": 10,
    "Sudurpashchim": 9,
}


def test_exactly_77_unique_districts() -> None:
    assert len(NEPAL_DISTRICTS) == 77
    assert len({d["id"] for d in NEPAL_DISTRICTS}) == 77
    assert len({d["name"] for d in NEPAL_DISTRICTS}) == 77


def test_province_counts_match_nepal() -> None:
    assert Counter(d["province"] for d in NEPAL_DISTRICTS) == EXPECTED_PROVINCE_COUNTS


def test_unique_coordinates_inside_nepal_bounds() -> None:
    coords = [(d["lat"], d["lon"]) for d in NEPAL_DISTRICTS]
    assert len(set(coords)) == 77
    for d in NEPAL_DISTRICTS:
        assert 26.3 <= d["lat"] <= 30.5, d["id"]
        assert 80.0 <= d["lon"] <= 88.2, d["id"]
        assert d["hq"] and d["label"] and d["name"]
        assert isinstance(d["aliases"], list)


def test_district_reference_set_is_separate_from_ml_sites() -> None:
    # ML heavy-rain model keeps its 10 MONSOON_SITES untouched.
    assert len(MONSOON_SITES) == 10
    # Canonical list is district HQs, not a list of arbitrary big cities:
    # Itahari (Sunsari) and Tulsipur (Dang) must NOT appear as separate districts,
    # while Dharan is in Sunsari (HQ Inaruwa) and should not be a district entry.
    labels = " ".join(d["label"] for d in NEPAL_DISTRICTS)
    assert "Itahari" not in labels
    assert "Tulsipur" not in labels
