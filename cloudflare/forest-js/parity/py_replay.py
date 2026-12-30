"""Run the UNCHANGED Python forest-change analysis (provider.analyze) offline and record what it sends to Earth Engine.

Every ee.data.computeValue call is intercepted: the exact Expression the Python client would send is recorded, and
the call is answered from
  * recorded  — real Earth Engine responses captured earlier from a live run (no Earth Engine request is made), or
  * synthetic — deterministic TEST INPUTS shaped like Earth Engine's answers, used only to drive code paths
                (unavailable years, quality failures, missing transitions, memory fallback, invalid results, events)
                through BOTH implementations. They are parity fixtures, never presented as results.
  * live      — real Earth Engine (value:compute), when explicitly requested with --live; responses are saved so the
                case can be replayed offline afterwards.

Output (per case): input.json (what the JS port receives), calls.json (expression + outcome per request, in order),
result.json (Python's analyze() return value). Nothing in the backend is modified; it is only imported.

usage: python -I py_replay.py --backend <backend dir> --case <case.json> --out <dir> --algorithms <cache.json> [--live]
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import logging
import random
import sys
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--backend", required=True)
ap.add_argument("--case", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--algorithms", required=True)
ap.add_argument("--live", action="store_true")
args = ap.parse_args()

sys.path.insert(0, str(Path(args.backend).resolve()))
logging.disable(logging.CRITICAL)
import ee  # noqa: E402

case = json.loads(Path(args.case).read_text(encoding="utf-8"))
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
alg_path = Path(args.algorithms)

# ----------------------------------------------------------------------------- Earth Engine client, offline
if args.live or not alg_path.exists():
    from app.config import settings
    ee.Initialize(project=settings.ee_project)          # user credentials; one metadata request (algorithm list)
    if not alg_path.exists():
        alg_path.parent.mkdir(parents=True, exist_ok=True)
        alg_path.write_text(json.dumps(ee.data.getAlgorithms()), encoding="utf-8")
if not args.live:
    algorithms = json.loads(alg_path.read_text(encoding="utf-8"))
    ee.data.getAlgorithms = lambda: algorithms
    ee.ApiFunction.initialize()
    for klass in ee._DYNAMIC_CLASSES:
        klass.initialize()
    ee._InitializeGeneratedClasses()
    ee._InitializeUnboundMethods()

from app.providers.earth_engine import provider as pm  # noqa: E402
from app.services import science as sc  # noqa: E402
from app.services.geometry import validate_aoi  # noqa: E402

TODAY = dt.date.fromisoformat(case.get("today", "2026-12-29"))


class FixedDate(dt.date):
    @classmethod
    def today(cls):
        return TODAY


pm.date = FixedDate   # provider uses date.today() for the latest year and generated_at

# ----------------------------------------------------------------------------- inputs
if "aoi_id" in case:
    from app.services.analysis import aoi_doc, analysis_target
    doc = aoi_doc(case["aoi_id"])
    raw_geometry, name, analysis_id = analysis_target(doc)["geometry"], doc["name"], case["aoi_id"]
else:
    raw_geometry, name, analysis_id = case["geometry"], case["name"], case["analysis_id"]
inp = {"geometry": raw_geometry, "analysisId": analysis_id, "name": name, "baselineYear": case["baseline"],
       "comparisonYear": case["comparison"], "scope": case.get("scope", "window"), "today": TODAY.isoformat()}
(out_dir / "input.json").write_text(json.dumps(inp, ensure_ascii=False), encoding="utf-8")

# ----------------------------------------------------------------------------- synthetic responder
def deref(node, values):
    while "valueReference" in node:
        node = values[node["valueReference"]]
    return node


def const(node, values):
    node = deref(node, values)
    if "constantValue" in node:
        return node["constantValue"]
    if "arrayValue" in node:
        return [const(v, values) for v in node["arrayValue"]["values"]]
    raise ValueError(f"not a constant: {list(node)}")


def band_names(node, values):
    fi = deref(node, values)["functionInvocationValue"]
    a = fi["arguments"]
    name = fi["functionName"]
    if name == "Image.addBands":
        return band_names(a["dstImg"], values) + band_names(a["srcImg"], values)
    if name == "Image.rename":
        return const(a["names"], values)
    if name == "Image.select":
        return const(a["newNames"] if "newNames" in a else a["bandSelectors"], values)
    if name == "Image.updateMask":
        return band_names(a["image"], values)
    raise ValueError(f"band names of {name}")


SYN = case.get("synthetic", {})


def jitter(key: str) -> float:
    """Deterministic, key-specific factor in [0.97, 1.03): realistic non-round floats for parity inputs."""
    r = random.Random(hashlib.sha256(f"{SYN.get('seed', 1)}:{key}".encode()).hexdigest())
    return 0.97 + 0.06 * r.random()


def year_of(band: str) -> int:
    return int(band.rsplit("_", 1)[1])


def band_value(band: str):
    ov = SYN.get("overrides", {})
    if band in ov:
        return ov[band]
    aoi = SYN.get("aoi_ha", 39500.0)
    cov = lambda y: SYN.get("coverage", {}).get(str(y), 0.96)          # noqa: E731
    forest_frac = lambda y: SYN.get("forest_frac", {}).get(str(y), 0.62)  # noqa: E731
    head = band.split("_")[0]
    if band == "aoi":
        return aoi
    if head == "valid":
        return aoi * cov(year_of(band)) * jitter(band) / 1.03
    if head.startswith("season"):
        q = int(head[-1]) - 1
        seasonal = SYN.get("seasonal", {}).get(str(year_of(band)), [0.93, 0.9, 0.88, 0.95])
        return aoi * seasonal[q]
    if head == "clear":
        return SYN.get("clear", {}).get(str(year_of(band)), 18.0 + (year_of(band) % 7))
    if head == "dw":
        return SYN.get("dw", {}).get(str(year_of(band)), 14.0 + (year_of(band) % 5))
    if head in ("forest", "ctree", "cndvi"):
        y = year_of(band)
        base = aoi * cov(y) * forest_frac(y) * jitter(f"forest_{y}")
        return base * {"forest": 1.0, "ctree": 1.07, "cndvi": 1.03}[head]
    if head in ("ndvi", "nbr"):
        return (0.71 if head == "ndvi" else 0.48) * jitter(band)
    if head in ("loss", "gain", "cmp", "fb"):
        a = band.split("_")[1:]
        y = int(a[-1]) if a[-1].isdigit() else 2020
        cmp_ = aoi * 0.93 * jitter(f"cmp_{'_'.join(a)}")
        return {"cmp": cmp_, "fb": cmp_ * forest_frac(y), "loss": cmp_ * 0.011 * jitter(band), "gain": cmp_ * 0.004 * jitter(band)}[head]
    raise ValueError(f"no synthetic value for band {band}")


def reduce_region(node, values):
    fi = deref(node, values)["functionInvocationValue"]
    assert fi["functionName"] == "Image.reduceRegion", fi["functionName"]
    drop = set(SYN.get("drop", []))
    return {b: band_value(b) for b in band_names(fi["arguments"]["image"], values) if b not in drop}


def synthetic_events() -> dict:
    spec = SYN.get("events", {})
    r = random.Random(spec.get("seed", 3))
    feats = []
    for i in range(spec.get("n", 5)):
        x0, y0 = 76.40 + 0.01 * i, 11.05 + 0.007 * i
        ring = [[x0, y0], [x0 + 0.004, y0], [x0 + 0.004, y0 + 0.003], [x0, y0 + 0.003], [x0, y0]]
        nb, tb, bb = 0.78 + 0.05 * r.random(), 0.82 + 0.1 * r.random(), 0.55 + 0.1 * r.random()
        props = {"area_ha": 2.0 + 40 * r.random() ** 2, "ndvi_b_mean": nb, "ndvi_a_mean": nb - 0.15 - 0.4 * r.random(),
                 "nbr_b_mean": bb, "nbr_a_mean": bb - 0.1 - 0.6 * r.random(), "tree_b_mean": tb, "tree_a_mean": tb - 0.32 - 0.3 * r.random(),
                 "label_a_mode": float(r.choice([1, 2, 4, 5, 6, 7])), "clear_a_min": float(r.randint(2, 20)),
                 "persist_mean": r.random(), "ref_mean": r.random() * 0.8}
        geometry = {"type": "Polygon", "coordinates": [ring]}
        if i % 4 == 3:
            geometry = {"type": "MultiPolygon", "coordinates": [[ring]]}
        feats.append({"type": "Feature", "geometry": geometry, "id": str(i), "properties": props})
    for i, patch in spec.get("patch", {}).items():          # edge cases: missing measurements, tiny areas, fire …
        feats[int(i)]["properties"].update(patch)
        for k, v in list(feats[int(i)]["properties"].items()):
            if v == "__drop__":
                del feats[int(i)]["properties"][k]
    feats.sort(key=lambda f: f["properties"].get("area_ha") or 0, reverse=True)
    return {"type": "FeatureCollection", "columns": {}, "features": feats, "properties": {"tt_candidates": spec.get("candidates", len(feats))}}


def synthetic(expr: dict):
    values = expr["values"]
    root = deref({"valueReference": expr["result"]}, values)
    if "functionInvocationValue" in root:
        fname = root["functionInvocationValue"]["functionName"]
        if fname == "Element.set":
            return "events", synthetic_events()
        return "reduceRegion", reduce_region(root, values)
    keys = set(root.get("dictionaryValue", {}).get("values", {})) or set(root.get("constantValue", {}))
    d = root["dictionaryValue"]["values"]
    if keys == {"sums", "med", "means"}:
        return "merged", {k: reduce_region(d[k], values) for k in ("sums", "med", "means")}
    if keys == {"cov", "med"}:
        return "coverage_group", {k: reduce_region(d[k], values) for k in ("cov", "med")}
    if keys == {"sums", "means"}:
        means = d["means"]
        m = deref(means, values)
        return "stats_group", {"sums": reduce_region(d["sums"], values),
                               "means": {} if "constantValue" in m or not m.get("functionInvocationValue") else reduce_region(means, values)}
    # scene counts {year: {source: size}}
    counts = SYN.get("counts", {})
    res = {}
    for y, node in d.items():
        srcs = set(deref(node, values).get("dictionaryValue", {}).get("values", {}))
        default = {"landsat": 40} if srcs == {"landsat"} else {"sentinel2": 140, "dynamicWorld": 55}
        res[y] = {**default, **counts.get(y, {})}
    return "sizes", res


# ----------------------------------------------------------------------------- interception
calls: list[dict] = []
recorded = []
if case["mode"] == "recorded":
    rd = Path(args.case).resolve().parent / case["responses_dir"]   # relative to the case file (absolute paths stay absolute)
    recorded = [json.loads((rd / f).read_text(encoding="utf-8")) for f in case["responses"]]
orig_compute = ee.data.computeValue


def compute(obj):
    expr = ee.serializer.encode(obj, for_cloud_api=True)
    i = len(calls)
    # The exact bytes the Python client sends for the expression (googleapiclient JsonModel: json.dumps(body)).
    wire = json.dumps(expr)
    entry = {"i": i, "expression": expr, "wire_sha256": hashlib.sha256(wire.encode("ascii")).hexdigest(), "wire_bytes": len(wire)}
    if case["mode"] == "recorded":
        kind, value = "recorded", recorded[i]
    elif args.live:
        kind, value = "live", orig_compute(obj)
    else:
        kind, value = synthetic(expr)
        if kind in SYN.get("memory_error", []):
            entry.update(kind=kind, outcome={"ok": False, "error": {"code": "earth_engine_memory_limit", "message": "User memory limit exceeded."}})
            calls.append(entry)
            SYN["memory_error"] = [k for k in SYN["memory_error"] if k != kind]   # once
            raise ee.EEException("User memory limit exceeded.")
    entry.update(kind=kind, outcome={"ok": True, "value": value})
    calls.append(entry)
    return value


ee.data.computeValue = compute

prov = pm.EarthEngineProvider()
prov._initialized = True   # skip the provider's own initialisation request
try:
    aoi = validate_aoi(raw_geometry, enforce_limits=False)
    result = prov.analyze(aoi, analysis_id, name, case["baseline"], case["comparison"], workers=1, scope=inp["scope"])
except Exception as e:  # noqa: BLE001 — recorded as the expected outcome
    result = {"__exception__": type(e).__name__, "message": str(e), "code": getattr(e, "code", None)}

(out_dir / "calls.json").write_text(json.dumps(calls, ensure_ascii=False), encoding="utf-8")
(out_dir / "result.json").write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
(out_dir / "python_meta.json").write_text(json.dumps({"METHOD": sc.METHOD, "aoi_area_m2": aoi.area_m2 if "aoi" in dir() else None}, ensure_ascii=False), encoding="utf-8")
print(json.dumps({"case": case["name"], "calls": len(calls), "kinds": [c["kind"] for c in calls],
                  "status": result.get("status") or result.get("__exception__")}))
