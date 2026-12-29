"""Method parameters from backend/config.toml (secrets stay in backend/.env, read by app/config.py).

Every value that changes a land-cover number lives in config.toml; `lulc_version()` hashes that section, so a change
to the file invalidates the stored results of the old method. TT_METHOD_CONFIG may point at another file (tests).
"""

from __future__ import annotations

import functools
import hashlib
import json
import os
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .config import BACKEND_DIR

CONFIG_PATH = Path(os.environ.get("TT_METHOD_CONFIG") or BACKEND_DIR / "config.toml")


@dataclass(frozen=True)
class LulcClass:
    code: int
    key: str
    name: str
    color: str


@functools.lru_cache(maxsize=1)
def raw() -> dict[str, Any]:
    with open(CONFIG_PATH, "rb") as f:
        return tomllib.load(f)


def lulc() -> dict[str, Any]:
    return raw()["lulc"]


def lulc_classes() -> list[LulcClass]:
    return [LulcClass(int(c["code"]), c["key"], c["name"], c["color"]) for c in lulc()["classes"]]


def class_mapping(table: dict[str, list[int]]) -> dict[int, int]:
    """{'0': [80], '4': [20, 30]} → {80: 0, 20: 4, 30: 4}: source code → our class code (each source code once)."""
    out: dict[int, int] = {}
    for ours, sources in table.items():
        for s in sources:
            if int(s) in out:
                raise ValueError(f"source class {s} is mapped twice in config.toml")
            out[int(s)] = int(ours)
    return out


# Settings that cannot change a land-cover number: area limits (which areas may run), Earth Engine memory headroom, and
# the benchmark asset settings (a benchmark result is stored under its own key).
NOT_IN_VERSION = ("max_aoi_km2", "min_aoi_km2", "tile_scale", "benchmark")


def lulc_version() -> str:
    """Method version of the land-cover maps: changes whenever a [lulc] parameter that affects a result changes."""
    blob = json.dumps({k: v for k, v in lulc().items() if k not in NOT_IN_VERSION}, sort_keys=True, default=str)
    return "lulc-2-" + hashlib.sha256(blob.encode()).hexdigest()[:8]   # 2: Landsat 8 only, fixed year list


def section(name: str) -> dict[str, Any]:
    """Any other top-level section (e.g. [scenario])."""
    return raw().get(name, {})
