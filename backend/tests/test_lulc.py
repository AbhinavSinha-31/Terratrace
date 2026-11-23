"""Any-city land use / land cover — offline: Earth Engine is never called.

PRE and RAW are SYNTHETIC fixtures in the exact shape of providers/earth_engine/lulc.precheck / measure (round numbers so
every derived value can be checked by hand). Test data, never a measurement, never served to users.
"""

import concurrent.futures
import json

import pytest
from fastapi.testclient import TestClient

from app import method_config as MC
from app.main import app
from app.providers.earth_engine import lulc as L
from app.providers.earth_engine import provider as P
from app.services import analysis, lulc, search

client = TestClient(app, raise_server_exceptions=False)
LEAKS = ["Traceback", "C:\\", "googleapis", "EEException", "credential", "boom"]
GEOM = {"type": "Polygon", "coordinates": [[[77.30, 28.55], [77.40, 28.55], [77.40, 28.62], [77.30, 28.62], [77.30, 28.55]]]}

PRE = {"scenes": 40, "spacecraft": {"LANDSAT_8": 22, "LANDSAT_9": 18}, "dw_images": 60, "aoi_km2": {"area": 100.0},
       "label_km2": {"groups": [{"class": 0, "sum": 1.0}, {"class": 1, "sum": 20.0}, {"class": 3, "sum": 30.0}]}}


def _pairs(m):
    """5×5 km² matrix (rows = our map, columns = WorldCover) → grouped sums keyed by row*5+col."""
    return {"groups": [{"pair": i * 5 + j, "sum": v} for i, row in enumerate(m) for j, v in enumerate(row) if v]}


# Map: water 2, built 30, trees 10, crops 50, bare 8 km² (100 in all). Agreement diagonal 2 + 25 + 6 + 40 + 2 = 75 → 75 %.
MATRIX = [[2, 0, 0, 0, 0], [0, 25, 0, 3, 2], [0, 0, 6, 4, 0], [0, 5, 2, 40, 3], [0, 2, 0, 4, 2]]
RAW = {"sample": {"0": 120, "1": 500, "2": 20, "3": 500, "4": 300},
       "by_class": {"groups": [{"class": 0, "sum": [2.0, 0.2, 1.8]}, {"class": 1, "sum": [30.0, 3.0, 27.0]},
                               {"class": 2, "sum": [10.0, 5.0, 6.0]}, {"class": 3, "sum": [50.0, 10.0, 40.0]},
                               {"class": 4, "sum": [8.0, 4.0, 5.0]}]},
       "agreement": _pairs(MATRIX), "aoi_km2": {"km2": 100.0}}


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    for d in (lulc._memory, lulc._failures, lulc._running, lulc._progress):
        d.clear()
    for f in lulc.CACHE.glob("*.json") if lulc.CACHE.exists() else []:
        f.unlink()

    def inline(fn, *a):
        fut = concurrent.futures.Future()
        fn(*a)
        fut.set_result(None)
        return fut
    monkeypatch.setattr(lulc, "_submit", inline)
    monkeypatch.setattr(P.EarthEngineProvider, "credentials_configured", staticmethod(lambda: True))
    monkeypatch.setitem(P.RESTRICTED_MODE, "seen_at", None)
    monkeypatch.setattr(lulc, "benchmark_assets", lambda aid, year: None)
    yield
    for d in (lulc._memory, lulc._failures, lulc._running, lulc._progress):
        d.clear()


@pytest.fixture
def ee(monkeypatch):
    calls = []
    monkeypatch.setattr(L, "precheck", lambda g, y: (calls.append(("pre", y)), json.loads(json.dumps(PRE)))[1])
    monkeypatch.setattr(L, "measure", lambda g, y, *a: (calls.append(("measure", y)), json.loads(json.dumps(RAW)))[1])
    return calls


@pytest.fixture
def aid():
    return analysis.register_aoi(GEOM, "Test city")[0]


# ----------------------------------------------------------------------------- config
def test_five_classes_from_config_with_unique_source_mappings():
    cls = MC.lulc_classes()
    assert [c.code for c in cls] == [0, 1, 2, 3, 4]
    assert [c.key for c in cls] == ["water", "built", "trees", "crops", "bare"]
    lab = MC.lulc()["labels"]
    for table in (lab["worldcover_map"], lab["dynamic_world_map"]):
        m = MC.class_mapping(table)
        assert set(m.values()) == {0, 1, 2, 3, 4}
    assert MC.class_mapping(lab["worldcover_map"])[50] == 1 and MC.class_mapping(lab["dynamic_world_map"])[6] == 1


def test_method_parameters_match_the_specification():
    c = MC.lulc()
    assert c["classifier"] == {"trees": 200, "seed": 42}
    assert c["labels"]["dw_min_probability"] == 0.6 and c["reference_year"] == 2021
    assert c["landsat"]["percentiles"] == [25, 50, 75]
    assert L.feature_names()[:3] == ["SR_B2_p25", "SR_B2_p50", "SR_B2_p75"]
    assert len(L.feature_names()) == (6 + 3) * 3 and {"NDVI_p50", "NDBI_p50", "MNDWI_p50"} <= set(L.feature_names())


def test_a_mapping_that_repeats_a_source_class_is_rejected():
    with pytest.raises(ValueError):
        MC.class_mapping({"0": [80], "1": [80]})


def test_method_version_follows_the_config(monkeypatch):
    v = MC.lulc_version()
    changed = json.loads(json.dumps(MC.raw()))
    changed["lulc"]["classifier"]["trees"] = 100
    monkeypatch.setattr(MC, "raw", lambda: changed)
    assert MC.lulc_version() != v


# ----------------------------------------------------------------------------- interpretation
def test_agreement_is_area_weighted_and_never_called_accuracy():
    a = lulc.agreement_from_pairs({int(g["pair"]): g["sum"] for g in RAW["agreement"]["groups"]}, 5)
    assert a["overall"] == 0.75 and a["compared_km2"] == 100.0
    built = a["per_class"][1]
    assert built["map_agreement"] == round(25 / 30, 4)          # of what we mapped built-up, WorldCover agrees on 25/30
    assert built["reference_agreement"] == round(25 / 32, 4)    # of WorldCover's built-up (column: 25 + 5 + 2), we map 25/32
    assert a["label"] == "Agreement with reference maps"
    assert "accuracy" not in json.dumps(a).lower()


def test_accuracy_from_independent_points_overall_kappa_producers_users():
    m = [[45, 5, 0, 0, 0], [5, 40, 0, 5, 0], [0, 0, 50, 0, 0], [0, 10, 0, 40, 0], [0, 0, 0, 0, 0]]
    acc = lulc.accuracy_from_matrix(m)
    assert acc["overall_accuracy"] == round(175 / 200, 4) and acc["points"] == 200
    po, pe = 175 / 200, (50 * 50 + 50 * 55 + 50 * 50 + 50 * 45) / 200 ** 2
    assert acc["kappa"] == round((po - pe) / (1 - pe), 4)
    assert acc["per_class"][1]["producers_accuracy"] == 0.8 and acc["per_class"][1]["users_accuracy"] == round(40 / 55, 4)
    assert acc["per_class"][4]["producers_accuracy"] is None


def test_parse_ready_map():
    d = lulc.parse(PRE, RAW, year=2021)
    assert d["status"] == "READY" and d["classified_km2"] == 100.0
    assert [c["area_km2"] for c in d["classes"]] == [2.0, 30.0, 10.0, 50.0, 8.0]
    assert sum(c["share"] for c in d["classes"]) == pytest.approx(1.0)
    assert d["classes"][2]["low_confidence_share"] == 0.5 and d["classes"][3]["mean_confidence"] == 0.8
    assert d["agreement"]["overall"] == 0.75 and d["training"]["mode"] == "reference_agreement"
    assert d["flags"] == ["Tree cover: only 20 training points (fewer than 30); its area is less certain."]
    assert "accuracy" not in d                                   # no validation points → no accuracy


def test_other_years_say_they_used_label_transfer_and_that_worldcover_is_2021():
    raw = {**RAW, "transfer": {"threshold": 0.05, "stable_km2": 60.0}}
    d = lulc.parse(PRE, raw, year=2015)
    assert d["training"]["mode"] == "label_transfer" and d["training"]["transfer"]["stable_share"] == 0.6
    assert "2021" in d["agreement"]["note"] and "real change" in d["agreement"]["note"]


def test_too_few_scenes_is_unavailable_not_estimated():
    d = lulc.parse({**PRE, "scenes": 3}, None, year=2015)
    assert d["status"] == "UNAVAILABLE" and d["reason_code"] == "too_few_scenes" and "classes" not in d


def test_benchmark_validation_gives_true_accuracy():
    raw = {**RAW, "validation": [[10, 0, 0, 0, 0], [0, 9, 0, 1, 0], [0, 0, 8, 2, 0], [0, 1, 0, 9, 0], [0, 0, 0, 0, 0]]}
    d = lulc.parse(PRE, raw, year=2021, benchmark=True)
    assert d["accuracy"]["overall_accuracy"] == 0.9 and d["training"]["mode"] == "benchmark"


def test_transitions_matrix_net_change_and_top_flows():
    m = [[2, 0, 0, 0, 0], [0, 30, 0, 0, 0], [0, 1, 8, 1, 0], [0, 10, 0, 38, 2], [0, 3, 0, 0, 5]]
    t = lulc.parse_transitions(_pairs(m))
    assert t["compared_km2"] == 100.0 and t["changed_km2"] == 17.0
    built = t["classes"][1]
    assert built["from_km2"] == 30.0 and built["to_km2"] == 44.0 and built["net_km2"] == 14.0
    assert t["top"][0] == {"from": "Cropland", "to": "Built-up", "km2": 10.0}


# ----------------------------------------------------------------------------- jobs and cache
def test_run_stores_the_map_with_progress_stages_and_opens_it_without_earth_engine(ee, aid):
    d = lulc.start(aid, 2021)
    assert d["status"] == "READY" and ee == [("pre", 2021), ("measure", 2021)]
    assert {l["id"] for l in d["layers"]} == {"lulc", "confidence"}
    ee.clear()
    again = lulc.status(aid, 2021)
    assert again["status"] == "READY" and ee == []
    assert d["disclaimer"].startswith("Agreement, not accuracy")


def test_status_never_computes(ee, aid):
    assert lulc.status(aid, 2021)["status"] == "NOT_RUN" and ee == []


def test_too_few_scenes_skips_the_forest_and_is_stored(monkeypatch, aid):
    monkeypatch.setattr(L, "precheck", lambda g, y: {**PRE, "scenes": 2})
    monkeypatch.setattr(L, "measure", lambda *a: pytest.fail("must not train with too few scenes"))
    d = lulc.start(aid, 2016)
    assert d["status"] == "UNAVAILABLE" and d["reason_code"] == "too_few_scenes"


def test_a_failure_is_unavailable_with_a_public_reason_and_not_stored(monkeypatch, aid):
    monkeypatch.setattr(L, "precheck", lambda g, y: (_ for _ in ()).throw(RuntimeError("boom C:\\secret EEException")))
    d = lulc.start(aid, 2021)
    assert d["status"] == "UNAVAILABLE" and d["retryable"] is True and not any(x in json.dumps(d) for x in LEAKS)
    assert lulc.stored(aid, 2021) is None


def test_area_above_the_land_cover_cap_is_refused_with_a_clear_message(monkeypatch, aid):
    monkeypatch.setattr(analysis, "analysis_target", lambda aoi: {"geometry": GEOM, "area_km2": 3500.0})
    d = lulc.start(aid, 2021)
    assert d["status"] == "UNAVAILABLE" and d["reason_code"] == "area_too_large" and "3,000 km²" in d["reason"]


def test_invalid_year_is_rejected(aid):
    with pytest.raises(lulc.LulcError):
        lulc.validate_year(2005)


def test_change_needs_both_years_then_runs_once(ee, aid, monkeypatch):
    st = lulc.change_status(aid, 2015, 2021)
    assert st["status"] == "NOT_RUN" and st["missing_years"] == [2015, 2021]
    lulc.start(aid, 2015)
    lulc.start(aid, 2021)
    calls = []
    monkeypatch.setattr(L, "transitions", lambda g, a, b: (calls.append((a, b)), _pairs([[1, 0, 0, 0, 0], [0, 9, 0, 0, 0],
                                                                                         [0, 0, 0, 0, 0], [0, 4, 0, 6, 0], [0, 0, 0, 0, 0]]))[1])
    d = lulc.change_start(aid, 2015, 2021)
    assert d["status"] == "READY" and calls == [(2015, 2021)] and d["changed_km2"] == 4.0
    assert d["layers"][0]["tiles"][0].endswith("/lulcchange/2015/2021/{z}/{x}/{y}")
    lulc.change_start(aid, 2015, 2021)
    assert calls == [(2015, 2021)]


# ----------------------------------------------------------------------------- API
def test_api_config_status_run_and_change(ee, aid):
    cfg = client.get("/api/lulc-config").json()
    assert [c["name"] for c in cfg["classes"]] == ["Water", "Built-up", "Tree cover", "Cropland", "Bare / open land"]
    assert cfg["agreement_label"] == "Agreement with reference maps" and cfg["max_aoi_km2"] == 3000
    assert client.get(f"/api/lulc/{aid}?year=2021").json()["status"] == "NOT_RUN"
    r = client.post(f"/api/lulc/{aid}?year=2021")
    assert r.status_code == 200 and r.json()["status"] == "READY"
    assert client.get(f"/api/lulc/{aid}/change?from=2015&to=2021").json()["missing_years"] == [2015]
    assert client.get(f"/api/lulc/{aid}?year=1990").status_code == 422
    assert client.get("/api/lulc/aoi-000000000000?year=2021").status_code == 404


def test_tiles_need_a_stored_map(aid):
    r = client.get(f"/api/tiles/{aid}/lulc/lulc/2021/10/731/425")
    assert r.status_code == 404
    assert client.get(f"/api/tiles/{aid}/lulc/other/2021/10/731/425").status_code == 422


def test_search_results_carry_the_place_outline_only_for_polygons():
    poly = {"type": "Polygon", "coordinates": GEOM["coordinates"]}
    assert search._boundary(poly) == poly
    assert search._boundary({"type": "Point", "coordinates": [77.3, 28.5]}) is None
    big = {"type": "Polygon", "coordinates": [[[0, 0]] * (search.MAX_BOUNDARY_VERTICES + 1)]}
    assert search._boundary(big) is None
