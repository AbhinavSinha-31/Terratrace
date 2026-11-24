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

# Consensus-label km² per class; group 5 = no label (the groups sum to the 100.5 km² area). At 30 m one pixel is 0.0009 km²:
# trees 0.1 km² = 111 pixels and bare 0 -> below the 200-sample minimum -> WorldCover-only fallback for classes 2 and 4.
PRE = {"scenes": 40, "spacecraft": {"LANDSAT_8": 22, "LANDSAT_9": 18}, "dw_images": 60,
       "label_km2": {"groups": [{"class": 0, "sum": 1.0}, {"class": 1, "sum": 20.0}, {"class": 2, "sum": 0.1},
                                {"class": 3, "sum": 30.0}, {"class": 5, "sum": 49.4}]}}


def _pairs(m):
    """5×5 km² matrix (rows = our map, columns = WorldCover) → grouped sums keyed by row*5+col."""
    return {"groups": [{"pair": i * 5 + j, "sum": v} for i, row in enumerate(m) for j, v in enumerate(row) if v]}


# Map vs WorldCover (km²): water 2, built 30, trees 10, crops 50, bare 8 where WorldCover has a class, plus 0.5 km² of water
# where it has none (column 5). Agreement diagonal 2 + 25 + 6 + 40 + 2 = 75 of 100 compared -> 75 %.
MATRIX = [[2, 0, 0, 0, 0], [0, 25, 0, 3, 2], [0, 0, 6, 4, 0], [0, 5, 2, 40, 3], [0, 2, 0, 4, 2]]
LOW = [0.1, 0.1, 0.5, 0.2, 0.5]          # low-confidence share per map class
CONF = [0.9, 0.9, 0.6, 0.8, 0.625]       # mean confidence per map class


def _measured(m, extra=((0, 5, 0.5),), stable=0.0):
    """Raw measure() pairs: group (map class x 6 + WorldCover class) -> [km², low km², confidence x km², stable km²]."""
    cells = [(i, j, v) for i, row in enumerate(m) for j, v in enumerate(row) if v] + list(extra)
    return {"groups": [{"pair": i * 6 + j, "sum": [v, v * LOW[i], v * CONF[i], v * stable]} for i, j, v in cells]}


RAW = {"sample": {"0": 120, "1": 300, "2": 150, "3": 300, "4": 290}, "pairs": _measured(MATRIX)}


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
    monkeypatch.setattr(lulc, "_sleep", lambda s: None)
    yield
    for d in (lulc._memory, lulc._failures, lulc._running, lulc._progress):
        d.clear()


@pytest.fixture
def ee(monkeypatch):
    calls = []
    monkeypatch.setattr(L, "precheck", lambda g, y: (calls.append(("pre", y)), json.loads(json.dumps(PRE)))[1])
    monkeypatch.setattr(L, "measure", lambda g, y, *a, fallback=(): (calls.append(("measure", y, tuple(fallback))), json.loads(json.dumps(RAW)))[1])
    return calls


@pytest.fixture
def aid():
    return analysis.register_aoi(GEOM, "Test city")[0]


# ----------------------------------------------------------------------------- config
def test_five_classes_from_config_with_unique_source_mappings():
    cls = MC.lulc_classes()
    assert [c.code for c in cls] == [0, 1, 2, 3, 4]
    assert [c.key for c in cls] == ["water", "built", "trees", "crops", "open"]
    lab = MC.lulc()["labels"]
    for table in (lab["worldcover_map"], lab["dynamic_world_map"]):
        m = MC.class_mapping(table)
        assert set(m.values()) == {0, 1, 2, 3, 4}
    assert MC.class_mapping(lab["worldcover_map"])[50] == 1 and MC.class_mapping(lab["dynamic_world_map"])[6] == 1


def test_method_parameters_match_the_specification():
    c = MC.lulc()
    assert c["classifier"] == {"trees": 200, "seed": 42}
    assert c["labels"]["dw_min_agreement_frequency"] == 0.6 and c["reference_year"] == 2021
    assert c["labels"]["min_samples_per_class"] == 200 and c["stats_scale_m"] == 90 and c["scale_m"] == 30
    assert c["labels"]["gsw"] == "JRC/GSW1_4/GlobalSurfaceWater" and c["labels"]["water_min_occurrence"] == 50
    assert c["landsat"]["percentiles"] == [25, 50, 75]
    assert L.feature_names()[:3] == ["SR_B2_p25", "SR_B2_p50", "SR_B2_p75"]
    assert len(L.feature_names()) == (6 + 3) * 3 and {"NDVI_p50", "NDBI_p50", "MNDWI_p50"} <= set(L.feature_names())


def test_a_mapping_that_repeats_a_source_class_is_rejected():
    with pytest.raises(ValueError):
        MC.class_mapping({"0": [80], "1": [80]})


def test_method_version_follows_the_config_but_not_limits_or_benchmark_settings(monkeypatch):
    v = MC.lulc_version()
    limits = json.loads(json.dumps(MC.raw()))
    limits["lulc"]["max_aoi_km2"] = 1234
    limits["lulc"]["tile_scale"] = 4
    limits["lulc"]["benchmark"]["validation_points_per_class"] = 99
    monkeypatch.setattr(MC, "raw", lambda: limits)
    assert MC.lulc_version() == v
    changed = json.loads(json.dumps(MC.raw()))
    changed["lulc"]["classifier"]["trees"] = 100
    monkeypatch.setattr(MC, "raw", lambda: changed)
    assert MC.lulc_version() != v


# ----------------------------------------------------------------------------- interpretation
def test_agreement_is_area_weighted_and_never_called_accuracy():
    a = lulc.agreement_from_pairs({int(g["pair"]): g["sum"] for g in _pairs(MATRIX)["groups"]}, 5)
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


def test_classes_short_of_consensus_samples_fall_back_to_worldcover_only():
    assert lulc.fallback_classes(PRE) == [2, 4]


def test_parse_ready_map():
    d = lulc.parse(PRE, RAW, year=2021, fallback=[2, 4])
    assert d["status"] == "READY" and d["classified_km2"] == 100.5 and d["aoi_km2"] == 100.5 and d["stats_scale_m"] == 90
    assert [c["area_km2"] for c in d["classes"]] == [2.5, 30.0, 10.0, 50.0, 8.0]
    assert sum(c["share"] for c in d["classes"]) == pytest.approx(1.0)
    assert d["classes"][2]["low_confidence_share"] == 0.5 and d["classes"][3]["mean_confidence"] == 0.8
    assert d["agreement"]["overall"] == 0.75 and d["agreement"]["compared_km2"] == 100.0   # only where WorldCover has a class
    assert d["training"]["mode"] == "reference_agreement"
    assert d["labels"]["fallback_classes"] == ["Tree cover", "Open land (grass, shrub, bare)"]
    assert d["classes"][2]["label_source"] == "WorldCover only (fallback)"
    assert d["flags"][:2] == ["Tree cover: too few consensus labels; trained on WorldCover-only labels (fallback).",
                              "Open land (grass, shrub, bare): too few consensus labels; trained on WorldCover-only labels (fallback)."]
    assert "Water: only 120 training points (fewer than 200); its area is less certain." in d["flags"]
    assert "60 %" in d["labels"]["rule"] and "accuracy" not in d   # no validation points -> no accuracy


def test_other_years_say_they_used_label_transfer_and_that_worldcover_is_2021():
    raw = {**RAW, "pairs": _measured(MATRIX, extra=(), stable=0.6), "threshold": 0.05}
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
    d = lulc.start(aid, 2022)
    assert d["status"] == "READY" and ee == [("pre", 2022), ("measure", 2022, (2, 4))]   # fallback classes passed on
    assert lulc.fallback_for(aid, 2022) == (2, 4)
    assert {l["id"] for l in d["layers"]} == {"lulc", "confidence"}
    ee.clear()
    again = lulc.status(aid, 2022)
    assert again["status"] == "READY" and ee == []
    assert d["disclaimer"].startswith("Agreement, not accuracy")


def test_status_never_computes(ee, aid):
    assert lulc.status(aid, 2022)["status"] == "NOT_RUN" and ee == []


def test_too_few_scenes_skips_the_forest_and_is_stored(monkeypatch, aid):
    monkeypatch.setattr(L, "precheck", lambda g, y: {**PRE, "scenes": 2})
    monkeypatch.setattr(L, "measure", lambda *a: pytest.fail("must not train with too few scenes"))
    d = lulc.start(aid, 2016)
    assert d["status"] == "UNAVAILABLE" and d["reason_code"] == "too_few_scenes"


def test_a_failure_is_unavailable_with_a_public_reason_and_not_stored(monkeypatch, aid):
    monkeypatch.setattr(L, "precheck", lambda g, y: (_ for _ in ()).throw(RuntimeError("boom C:\\secret EEException")))
    d = lulc.start(aid, 2022)
    assert d["status"] == "UNAVAILABLE" and d["retryable"] is True and not any(x in json.dumps(d) for x in LEAKS)
    assert lulc.stored(aid, 2022) is None


def test_area_above_the_land_cover_cap_is_refused_with_a_clear_message(monkeypatch, aid):
    monkeypatch.setattr(analysis, "analysis_target", lambda aoi: {"geometry": GEOM, "area_km2": 3500.0})
    d = lulc.start(aid, 2022)
    assert d["status"] == "UNAVAILABLE" and d["reason_code"] == "area_too_large" and "3,000 km²" in d["reason"]


def test_only_the_configured_landsat_8_years_are_offered():
    assert lulc.years() == [2014, 2016, 2018, 2020, 2022, 2025]
    assert MC.lulc()["landsat"]["collections"] == ["LANDSAT/LC08/C02/T1_L2"]          # Landsat 8 only, every year
    for bad in (2005, 2015, 2021):
        with pytest.raises(lulc.LulcError):
            lulc.validate_year(bad)
    assert MC.lulc_version().startswith("lulc-2-")


def test_series_lists_every_year_with_class_areas_and_scene_counts_never_computing(ee, aid):
    lulc.start(aid, 2014)
    lulc.start(aid, 2025)
    ee.clear()
    s = lulc.series(aid)
    assert [y["year"] for y in s["years"]] == [2014, 2016, 2018, 2020, 2022, 2025] and ee == []
    y2014 = s["years"][0]
    assert y2014["status"] == "READY" and y2014["landsat_scenes"] == 40 and y2014["classes"][1] == {"key": "built", "area_km2": 30.0, "share": 0.2985}
    assert s["years"][1]["status"] == "NOT_RUN"
    assert client.get(f"/api/lulc/{aid}/series").json()["years"][5]["status"] == "READY"


def test_change_needs_both_years_then_runs_once(ee, aid, monkeypatch):
    st = lulc.change_status(aid, 2014, 2022)
    assert st["status"] == "NOT_RUN" and st["missing_years"] == [2014, 2022]
    lulc.start(aid, 2014)
    lulc.start(aid, 2022)
    calls = []
    monkeypatch.setattr(L, "transitions", lambda g, a, b, fa, fb: (calls.append((a, b, fa, fb)), _pairs([[1, 0, 0, 0, 0], [0, 9, 0, 0, 0],
                                                                                         [0, 0, 0, 0, 0], [0, 4, 0, 6, 0], [0, 0, 0, 0, 0]]))[1])
    d = lulc.change_start(aid, 2014, 2022)
    assert d["status"] == "READY" and calls == [(2014, 2022, (2, 4), (2, 4))] and d["changed_km2"] == 4.0
    assert d["layers"][0]["tiles"][0].endswith("/lulcchange/2014/2022/{z}/{x}/{y}")
    lulc.change_start(aid, 2014, 2022)
    assert len(calls) == 1


def test_one_earth_engine_job_at_a_time_answers_busy_instead_of_queueing(ee, aid):
    running = concurrent.futures.Future()            # another job, still running
    lulc._running["other-job"] = running
    d = lulc.start(aid, 2022)
    assert d["status"] == "UNAVAILABLE" and d["reason_code"] == "ee_busy" and d["retryable"] is True
    assert "busy" in d["reason"] and ee == []
    running.set_result(None)
    assert lulc.start(aid, 2022)["status"] == "READY"


def test_a_concurrency_refusal_is_retried_then_succeeds(monkeypatch, ee, aid):
    tries = []
    real = L.precheck

    def flaky(g, y):
        tries.append(y)
        if len(tries) == 1:
            raise RuntimeError("Too many concurrent aggregations.")
        return real(g, y)
    monkeypatch.setattr(L, "precheck", flaky)
    assert lulc.start(aid, 2022)["status"] == "READY" and len(tries) == 2


def test_persistent_concurrency_refusal_is_a_friendly_busy_message_not_stored(monkeypatch, aid):
    monkeypatch.setattr(L, "precheck", lambda g, y: (_ for _ in ()).throw(RuntimeError("EEException: Too many concurrent aggregations.")))
    d = lulc.start(aid, 2022)
    assert d["status"] == "UNAVAILABLE" and d["reason_code"] == "ee_busy" and d["retryable"] is True
    assert not any(x in json.dumps(d) for x in LEAKS) and lulc.stored(aid, 2022) is None


# ----------------------------------------------------------------------------- API
def test_api_config_status_run_and_change(ee, aid):
    cfg = client.get("/api/lulc-config").json()
    assert [c["name"] for c in cfg["classes"]] == ["Water", "Built-up", "Tree cover", "Cropland", "Open land (grass, shrub, bare)"]
    assert cfg["agreement_label"] == "Agreement with reference maps" and cfg["max_aoi_km2"] == 3000
    assert client.get(f"/api/lulc/{aid}?year=2025").json()["status"] == "NOT_RUN"
    r = client.post(f"/api/lulc/{aid}?year=2025")
    assert r.status_code == 200 and r.json()["status"] == "READY"
    assert client.get(f"/api/lulc/{aid}/change?from=2014&to=2025").json()["missing_years"] == [2014]
    assert client.get(f"/api/lulc/{aid}?year=1990").status_code == 422
    assert client.get("/api/lulc/aoi-000000000000?year=2025").status_code == 404


def test_tiles_need_a_stored_map(aid):
    r = client.get(f"/api/tiles/{aid}/lulc/lulc/2025/10/731/425")
    assert r.status_code == 404
    assert client.get(f"/api/tiles/{aid}/lulc/other/2025/10/731/425").status_code == 422


def test_search_results_carry_the_place_outline_only_for_polygons():
    poly = {"type": "Polygon", "coordinates": GEOM["coordinates"]}
    assert search._boundary(poly) == poly
    assert search._boundary({"type": "Point", "coordinates": [77.3, 28.5]}) is None
    big = {"type": "Polygon", "coordinates": [[[0, 0]] * (search.MAX_BOUNDARY_VERTICES + 1)]}
    assert search._boundary(big) is None


# ----------------------------------------------------------------------------- benchmark mode
REAL_BENCHMARK_ASSETS = lulc.benchmark_assets


def test_benchmark_asset_ids_use_the_configured_area_name(monkeypatch):
    asked = []
    monkeypatch.setattr(L, "asset_exists", lambda a: asked.append(a) or True)
    tr, va = REAL_BENCHMARK_ASSETS("aoi-c465325affc4", 2025)
    root = MC.lulc()["benchmark"]["asset_root"]
    assert (tr, va) == (f"{root}/noida_ghaziabad_training_2025", f"{root}/noida_ghaziabad_validation_2025") == tuple(asked)
    monkeypatch.setattr(L, "asset_exists", lambda a: a.endswith("training_2025"))     # validation missing → no benchmark
    assert REAL_BENCHMARK_ASSETS("aoi-c465325affc4", 2025) is None


def test_benchmark_assets_rerun_a_stored_map_and_report_true_accuracy(monkeypatch, ee, aid):
    assert lulc.start(aid, 2022)["training"]["mode"] == "label_transfer"
    monkeypatch.setattr(lulc, "benchmark_assets", lambda a, y: ("root/t_2021", "root/v_2021"))

    class FakeEE:
        @staticmethod
        def FeatureCollection(i):
            return f"FC({i})"
    monkeypatch.setattr(P, "_ee", lambda: FakeEE)
    seen = []
    matrix = [[10, 0, 0, 0, 0], [0, 9, 0, 1, 0], [0, 0, 8, 2, 0], [0, 1, 0, 9, 0], [0, 0, 0, 0, 0]]
    monkeypatch.setattr(L, "measure", lambda g, y, training=None, validation=None, fallback=():
                        (seen.append((training, validation)), {**json.loads(json.dumps(RAW)), "validation": matrix})[1])
    d = lulc.start(aid, 2022)
    assert seen == [("FC(root/t_2021)", "FC(root/v_2021)")]
    assert d["training"]["mode"] == "benchmark" and d["accuracy"]["overall_accuracy"] == 0.9
    assert d["benchmark_assets"] == ["root/t_2021", "root/v_2021"]
    lulc.start(aid, 2022)                                   # a stored benchmark result is not recomputed
    assert len(seen) == 1


# ----------------------------------------------------------------------------- carbon over time beside land cover
def test_carbon_series_works_up_to_the_land_cover_limit_and_respects_the_busy_gate(monkeypatch, aid):
    from app.services import carbon_series as cs
    submitted = []
    monkeypatch.setattr(cs, "stored", lambda a: None)
    monkeypatch.setattr(cs, "status", lambda a: {"aoi_id": a, "status": "PROCESSING"})
    monkeypatch.setattr(cs.quickscan, "_submit", lambda fn, *a: submitted.append(a) or concurrent.futures.Future())
    monkeypatch.setattr(analysis, "analysis_target", lambda aoi: {"geometry": GEOM, "area_km2": 2335.0})
    cs._running.clear()
    assert cs.start(aid)["status"] == "PROCESSING" and len(submitted) == 1     # 2,335 km²: above 1,500, within 3,000
    cs._running.clear()
    monkeypatch.setattr(analysis, "analysis_target", lambda aoi: {"geometry": GEOM, "area_km2": 3500.0})
    d = cs.start(aid)
    assert d["status"] == "UNAVAILABLE" and "3,000 km²" in d["reason"] and len(submitted) == 1
    monkeypatch.setattr(analysis, "analysis_target", lambda aoi: {"geometry": GEOM, "area_km2": 500.0})
    lulc._running["map-job"] = concurrent.futures.Future()                    # a land-cover job is running
    d = cs.start(aid)
    assert d["reason_code"] == "ee_busy" and d["retryable"] is True and len(submitted) == 1
    cs._running.clear()
