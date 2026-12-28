"""Hidden featured areas (shared/published.json): one flag per area; a hidden area is not served at all.

The tests read the flags from the file, so publishing an area again (one value) needs no test change.
"""

import json
import os
import tempfile
from pathlib import Path

_tmp = tempfile.mkdtemp(prefix="tt-test-")
for k in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "EE_PROJECT", "EE_SERVICE_ACCOUNT_KEY"):
    os.environ.pop(k, None)
os.environ["EARTHENGINE_CREDENTIALS"] = str(Path(_tmp) / "no-ee")
os.environ["TT_CACHE_DIR"] = _tmp
os.environ["TT_GEOCODER"] = "off"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402
from app.providers import registry  # noqa: E402
from app.services import featured  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
SHARED = REPO / "shared" / "published.json"
FLAGS = json.loads(SHARED.read_text(encoding="utf-8"))["areas"]
HIDDEN = sorted(k for k, v in FLAGS.items() if v is False)
client = TestClient(app)


def test_one_boolean_flag_per_listed_featured_area():
    ids = {a["id"] for a in registry.featured(include_hidden=True)["items"]}
    assert FLAGS and all(isinstance(v, bool) for v in FLAGS.values())
    assert set(FLAGS) <= ids, f"flags for areas that are not featured: {set(FLAGS) - ids}"
    assert registry.is_published("an-area-not-listed")


def test_backend_reads_the_shared_file():
    assert registry.PUBLISHED.resolve() == SHARED.resolve()
    assert registry.hidden_ids() == [a for a in (x["id"] for x in registry.featured(include_hidden=True)["items"]) if a in HIDDEN]


def test_frontend_and_build_read_the_same_file():
    assert "shared/published.json" in (REPO / "frontend" / "src" / "lib" / "published.ts").read_text(encoding="utf-8")
    assert "../shared/published.json" in (REPO / "frontend" / "vite.config.ts").read_text(encoding="utf-8")


@pytest.mark.skipif(not HIDDEN, reason="no area is hidden")
def test_hidden_areas_are_not_listed_searched_or_precomputed():
    listed = {a["id"] for a in client.get("/api/study-areas").json()["items"]}
    summary = {a["id"] for a in client.get("/api/featured/summary").json()["items"]}
    for aid in HIDDEN:
        assert aid not in listed and aid not in summary
        assert aid not in featured.featured_ids() and aid not in featured.forest_ids()
        name = registry.get(aid, include_hidden=True)["name"]
        hits = client.get("/api/search", params={"q": name}).json()
        assert aid not in json.dumps(hits), f"{aid} is offered by search"


@pytest.mark.skipif(not HIDDEN, reason="no area is hidden")
@pytest.mark.parametrize("path", ["/api/analysis/{aid}", "/api/lulc/{aid}?year=2025", "/api/lulc/{aid}/series",
                                  "/api/lulc/{aid}/change?from=2014&to=2025"])
def test_hidden_areas_answer_not_found(path):
    for aid in HIDDEN:
        r = client.get(path.format(aid=aid))
        assert r.status_code == 404, (path, aid, r.status_code)
        assert r.json()["detail"]["code"] == "not_found"


@pytest.mark.skipif(not HIDDEN, reason="no area is hidden")
def test_hidden_case_studies_are_kept_in_analysis_outputs():
    """The production build leaves a hidden area's case study out; its kept copy is in analysis/outputs."""
    for aid in HIDDEN:
        cs = registry.get(aid, include_hidden=True).get("case_study")
        if cs:
            assert (REPO / "analysis" / "outputs" / "city-case-studies" / cs / "case-study.json").is_file()
