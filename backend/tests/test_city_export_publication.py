"""City case-study export: the site copy exists only for PUBLISHED areas (shared/published.json).

The archival copy (analysis/outputs/city-case-studies/<case_study>/) is always written; the site copy
(frontend/public/case-studies/<case_study>/) only when the area is published. The source tree must hold no site copy of
a hidden area: the production build leaves such a copy out, but it would still be served from the repository.
"""

import importlib.util
from pathlib import Path

import pytest

from app.providers import registry

BACKEND = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("export_city_case_studies", BACKEND / "scripts" / "export_city_case_studies.py")
exp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exp)


@pytest.mark.parametrize("aid", list(exp.CITIES))
def test_site_copy_only_for_published_areas(aid):
    cs = exp.CITIES[aid]["case_study"]
    dests = exp.destinations(aid, cs)
    assert exp.KEPT / cs / "case-study.json" in dests, "the archival copy is always written"
    assert (exp.OUT / cs / "case-study.json" in dests) is registry.is_published(aid)


def test_hidden_areas_have_no_site_copy_in_the_source_tree():
    hidden = [aid for aid in exp.CITIES if not registry.is_published(aid)]
    assert hidden, "Delhi and Ghaziabad are hidden in shared/published.json"
    for aid in hidden:
        cs = exp.CITIES[aid]["case_study"]
        assert not (exp.OUT / cs).exists(), f"site copy of hidden {aid} in frontend/public"
        assert (exp.KEPT / cs / "case-study.json").exists(), f"archival copy of hidden {aid} is kept"


def test_published_city_keeps_its_site_copy():
    for aid in exp.CITIES:
        if registry.is_published(aid):
            assert (exp.OUT / exp.CITIES[aid]["case_study"] / "case-study.json").exists()
