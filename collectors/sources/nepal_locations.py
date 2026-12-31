"""Canonical 77 district-headquarters reference points for Nepal.

Single source of truth lives at
`serving/api/src/data/nepal_districts.json` (shared with the NestJS API so the
Python collectors/tests and the TypeScript serving layer never drift).

Scope note: these are **district headquarters towns** (not every settlement in a
district), used to query Open-Meteo's gridded air-quality and precipitation
products. They are distinct from:
- the 1 Kathmandu grid point scored by the PM2.5 ML model, and
- the 10 `MONSOON_SITES` reference points scored by the heavy-rain ML model.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
DISTRICTS_JSON = ROOT / "serving" / "api" / "src" / "data" / "nepal_districts.json"

NEPAL_DISTRICTS: list[dict[str, Any]] = json.loads(
    DISTRICTS_JSON.read_text(encoding="utf-8")
)
