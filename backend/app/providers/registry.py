"""Featured investigations: predefined AOIs only (no analysis results).

A featured investigation is just a curated area of interest with context. Every
measurement shown for it must come from live Earth Engine analysis like any
other AOI.

Publication: the repository's shared/published.json holds one flag per area (the frontend and the production build read
the same file). A hidden area (flag false) is left out of featured() and get(), so the API treats its id like an unknown
one (404 not_found): no card, no search result, no analysis, no land-cover read. Scripts that work on hidden areas
(e.g. scripts/export_city_case_studies.py) pass include_hidden=True.
"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any

REGISTRY = Path(__file__).resolve().parents[1] / "data" / "featured_investigations.json"
PUBLISHED = Path(__file__).resolve().parents[3] / "shared" / "published.json"


@lru_cache(maxsize=1)
def _all() -> dict[str, Any]:
    return json.loads(REGISTRY.read_text(encoding="utf-8"))


@lru_cache(maxsize=1)
def publication() -> dict[str, bool]:
    """Area id -> published flag. A missing file is an error (the backend refuses to start rather than show a hidden
    area); an area not listed is published."""
    return {k: bool(v) for k, v in json.loads(PUBLISHED.read_text(encoding="utf-8"))["areas"].items()}


def is_published(area_id: str) -> bool:
    return publication().get(area_id, True)


def featured(include_hidden: bool = False) -> dict[str, Any]:
    doc = _all()
    if include_hidden:
        return doc
    return {**doc, "items": [a for a in doc["items"] if is_published(a["id"])]}


def get(area_id: str, include_hidden: bool = False) -> dict[str, Any] | None:
    return next((a for a in featured(include_hidden)["items"] if a["id"] == area_id), None)


def hidden_ids() -> list[str]:
    return [a["id"] for a in _all()["items"] if not is_published(a["id"])]


# Read once at import: a missing or unreadable shared/published.json stops the backend from starting.
publication()
