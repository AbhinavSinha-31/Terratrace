"""Area-limit parity — the forest-change limit applies to the ANALYSED footprint, the same way on both sides.

Regression (PR #1): the frontend compared the FULL region (Rondônia 1,772.6 km², Similipal 1,822.5 km²) with the
1,500 km² limit and hid the run, while the backend analyses and limit-checks the declared `analysis_area`
(999.1 / 997.7 km²). The cases in shared/test-fixtures/analysis-area-cases.json are decided identically here and in
frontend/src/features/lulc/limits.test.ts.

    .venv/Scripts/python -m pytest -q tests/test_area_limit_parity.py
"""

import copy
import json
import os
import tempfile
from pathlib import Path

_tmp = tempfile.mkdtemp(prefix="tt-test-")
for k in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE", "EE_PROJECT", "EE_SERVICE_ACCOUNT_KEY"):
    os.environ.pop(k, None)
os.environ.setdefault("ANTHROPIC_CONFIG_DIR", str(Path(_tmp) / "no-anthropic"))
os.environ.setdefault("EARTHENGINE_CREDENTIALS", str(Path(_tmp) / "no-ee"))
os.environ.setdefault("TT_CACHE_DIR", _tmp)
os.environ.setdefault("TT_GEOCODER", "off")

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.config import MAX_FOREST_CHANGE_AREA_KM2, settings  # noqa: E402
from app.main import app  # noqa: E402
from app.providers import registry  # noqa: E402
from app.services import analysis  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = json.loads((ROOT / "shared" / "test-fixtures" / "analysis-area-cases.json").read_text(encoding="utf-8"))
OFFLINE = json.loads((ROOT / "frontend" / "public" / "data" / "featured.json").read_text(encoding="utf-8"))
client = TestClient(app)


def _aoi(case: dict) -> dict:
    """A fixture AOI with a full-region geometry and the fixture's stand-in polygon substituted."""
    aoi = copy.deepcopy(case["aoi"])
    aoi.setdefault("geometry", FIXTURE["square"])
    sub = aoi.get("analysis_area")
    if isinstance(sub, dict) and sub.get("geometry") == "SQUARE":
        sub["geometry"] = FIXTURE["square"]
    return aoi


def test_limit_is_the_shared_value():
    assert FIXTURE["limit"] == MAX_FOREST_CHANGE_AREA_KM2 == settings.interactive_max_km2 == 1500


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["name"] for c in FIXTURE["cases"]])
def test_backend_decides_every_parity_case(case):
    aoi = _aoi(case)
    assert analysis.analysis_target(aoi)["area_km2"] == case["analysed_km2"]
    assert (analysis._area_limit(aoi) is not None) is case["too_large"]


@pytest.mark.parametrize("case", [c for c in FIXTURE["cases"] if c["too_large"]], ids=lambda c: c["name"])
def test_refused_cases_name_the_analysed_area(case):
    limit = analysis._area_limit(_aoi(case))
    assert limit == {"selected_area_km2": round(case["analysed_km2"], 1), "maximum_area_km2": MAX_FOREST_CHANGE_AREA_KM2}


def test_invalid_subset_is_never_analysed():
    """Broken metadata falls back to the full region's geometry and area — it can't swap in an unchecked polygon."""
    aoi = {"area_km2": 1822.5, "geometry": FIXTURE["square"], "analysis_area": {"area_km2": "997.7", "geometry": {"type": "Point", "coordinates": [0, 0]}}}
    t = analysis.analysis_target(aoi)
    assert t["subset"] is False and t["geometry"] is aoi["geometry"] and t["area_km2"] == 1822.5


@pytest.mark.parametrize("aid", ["rondonia-frontier", "similipal"])
def test_large_regions_with_a_subset_are_eligible_without_a_stored_result(aid):
    aoi = registry.get(aid)
    assert aoi["area_km2"] > MAX_FOREST_CHANGE_AREA_KM2                       # the full region is above the limit
    assert analysis.valid_analysis_subset(aoi["analysis_area"], aoi["area_km2"])
    assert aoi["analysis_area"]["area_km2"] <= MAX_FOREST_CHANGE_AREA_KM2     # the analysed footprint is within it
    assert analysis._area_limit(aoi) is None
    # Nothing stored (fresh TT_CACHE_DIR): the stored status is NOT_RUN — not analysis_too_large — so a run is possible.
    st = client.get(f"/api/analysis-status/{aid}").json()
    assert st["status"] == "NOT_RUN" and st["reasonCode"] is None
    assert st["analysis_area"]["subset"] is True and st["analysis_area"]["area_km2"] == aoi["analysis_area"]["area_km2"]


@pytest.mark.parametrize("item", registry.featured(include_hidden=True)["items"], ids=lambda a: a["id"])
def test_every_featured_area_matches_the_frontend_registry_rule(item):
    """Every featured area (hidden ones too): the backend's analysed area is what the frontend's rule picks from the
    offline registry copy (valid subset → its area, else the region's), and only areas above the limit are refused."""
    offline = next(a for a in OFFLINE["items"] if a["id"] == item["id"])
    sub = offline.get("analysis_area")
    expected = sub["area_km2"] if sub and analysis.valid_analysis_subset(sub, offline["area_km2"]) else offline["area_km2"]
    assert analysis.analysis_target(item)["area_km2"] == expected
    assert (analysis._area_limit(item) is not None) is (expected > MAX_FOREST_CHANGE_AREA_KM2)
    if item["id"] in ("rondonia-frontier", "similipal", "hasdeo-arand", "silent-valley"):
        assert analysis._area_limit(item) is None, f"{item['id']}: featured forest analysis must stay runnable"
