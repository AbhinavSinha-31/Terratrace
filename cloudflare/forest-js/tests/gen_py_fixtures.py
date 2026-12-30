"""Generate golden fixtures from the UNCHANGED Python implementation for the JS unit tests (tests/*.test.mjs).

Covers what the end-to-end parity cases cannot hit often enough: exact rounding ties, number formatting, the
severity / evidence formulas (math.log10 vs JS Math.log10), year-quality rules, validity checks, AOI measurement
(math.sin vs JS Math.sin) and the serializer's closure naming for NESTED functions.

usage: python -I tests/gen_py_fixtures.py --backend <backend dir> --algorithms parity/.cache/ee_algorithms.json
"""
from __future__ import annotations

import argparse
import json
import math
import random
import struct
import sys
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--backend", required=True)
ap.add_argument("--algorithms", required=True)
args = ap.parse_args()
sys.path.insert(0, str(Path(args.backend).resolve()))

import ee  # noqa: E402

algorithms = json.loads(Path(args.algorithms).read_text(encoding="utf-8"))
ee.data.getAlgorithms = lambda: algorithms
ee.ApiFunction.initialize()
for klass in ee._DYNAMIC_CLASSES:
    klass.initialize()
ee._InitializeGeneratedClasses()
ee._InitializeUnboundMethods()

from app.services import science as sc  # noqa: E402
from app.services.geometry import validate_aoi  # noqa: E402
from app.providers.earth_engine import provider as pm  # noqa: E402

out = Path(__file__).parent / "fixtures"
out.mkdir(exist_ok=True)
rng = random.Random(20261229)


def bits(x: float) -> str:
    return struct.pack(">d", x).hex()


# ----------------------------------------------------------------------------- numbers
vals: list[float] = [0.0, -0.0, 0.5, 1.5, 2.5, -0.5, -2.5, 0.125, 0.375, -0.125, 1234.25, 1234.75, 37000.25, 0.0625, 0.3125,
                     0.5625, 0.8125, 2.675, 1.005, 0.045, 79.85, 79.95, 99.995, 1e-7, -1e-7, 123456789.125, 0.7985 * 100, 1e21 / 7]
vals += [k / 16 for k in range(-64, 65)] + [k / 1024 for k in range(-200, 200, 7)]
for _ in range(6000):
    e = rng.uniform(-6, 7)
    vals.append(rng.choice([1, -1]) * 10 ** e)
for _ in range(2000):   # values near decimal ties after float error
    base = rng.randint(-100000, 100000) / 1000 + 0.0005
    vals.append(base)
numbers = []
for x in vals:
    numbers.append({
        "x": bits(x),
        "r0": round(x), "r1": bits(round(x, 1)), "r2": bits(round(x, 2)), "r3": bits(round(x, 3)), "r5": bits(round(x, 5)),
        "f0": f"{x:.0f}", "f1": f"{x:.1f}", "f2": f"{x:.2f}", "f3": f"{x:.3f}", "s1": f"{x:+.1f}", "p0": f"{x:.0%}",
        "c0": f"{x:,.0f}", "c1": f"{x:,.1f}", "repr": repr(x),
    })
sums = []
for _ in range(3000):
    kind = rng.randrange(4)
    n = rng.randint(1, 40)
    if kind == 0:
        xs = [round(rng.uniform(0, 5000), 1) for _ in range(n)]          # loss_ha / area_ha style
    elif kind == 1:
        xs = [round(rng.uniform(-180, 180), 6) for _ in range(n)]        # coordinates
    elif kind == 2:
        xs = [rng.choice([1e16, -1e16, 1.0, 0.1, -0.1, 3.3, 1e-9]) for _ in range(n)]   # ill-conditioned
    else:
        xs = [rng.uniform(-1, 1) * 10 ** rng.uniform(-8, 8) for _ in range(n)]
    sums.append({"xs": [bits(x) for x in xs], "out": bits(sum(xs))})
sums.append({"xs": [bits(-0.0), bits(-0.0)], "out": bits(sum([-0.0, -0.0]))})
sums.append({"xs": [], "out": bits(float(sum([])))})
(out / "py_numbers.json").write_text(json.dumps(numbers), encoding="utf-8")
(out / "py_sums.json").write_text(json.dumps(sums), encoding="utf-8")
strings = ["", "plain", 'q"uote\\back', "tab\tnl\ncr\r\b\f", "\x00\x1f\x7f", "Šumava – forêt ≥ 80 %", "🌲 TERRATRACE 🌍", "\u2028\u2029", "日本語"]
(out / "py_json.json").write_text(json.dumps({"strings": [[t, json.dumps(t)] for t in strings],
    "floats": [[bits(x), json.dumps(x)] for x in [1e16, 1e15, 123456789012345678.0, 1e-4, 1e-5, 1.5e-5, 0.1, -0.0, 0.0, 1e22, 5e-324, 1.7976931348623157e308, 2.5, 1e300, 12345.678]],
    "nested": json.dumps({"b": [1, 2.0, None, True, "x"], "a": {"9": -0.0, "10": 1e-7}})}, ensure_ascii=True), encoding="utf-8")

# ----------------------------------------------------------------------------- science functions
sev = []
for _ in range(6000):
    dn, db = rng.uniform(-1, 0.2), rng.uniform(-1.2, 0.2)
    area = rng.choice([rng.uniform(0, 3), rng.uniform(2, 50), 10 ** rng.uniform(0, 4), 500.0, 1.0, 2.0])
    ct = rng.choice(["fire", "clearing"])
    sev.append({"in": [ct, bits(dn), bits(db), 1.0, bits(area)], "out": sc.severity_of(ct, dn, db, 1.0, area)})
for dnbr in [0.27, 0.44, 0.66, 0.1, 0.85]:
    sev.append({"in": ["fire", bits(-0.1), bits(-dnbr), 1.0, bits(5.0)], "out": sc.severity_of("fire", -0.1, -dnbr, 1.0, 5.0)})
evd = []
for _ in range(6000):
    dn, db, dt = rng.uniform(-1, 0.3), rng.uniform(-1, 0.3), rng.uniform(-1, 0.3)
    pers = rng.choice([None, rng.random(), 0.7, 0.4])
    clear = rng.choice([None, rng.randint(0, 30), 5, 12])
    ref = rng.choice([None, rng.random(), 0.3, 0.6])
    evd.append({"in": [bits(dn), bits(db), bits(dt), pers, clear, ref], "out": sc.evidence_of(dn, db, dt, pers, clear, ref)})
assess = []
for _ in range(4000):
    y = rng.choice([1990, 2005, 2015, 2016, 2019, 2024])
    cov = rng.choice([None, rng.uniform(0.5, 1.0), 0.8, 0.7999999, 0.795])
    seasonal = rng.choice([None, [rng.uniform(0.6, 1) for _ in range(4)], [0.9, None, 0.9, 0.9], [0.9, 0.79949, 0.81, 0.7985]])
    fa = rng.choice([True, False])
    assess.append({"in": [y, None, None, cov, seasonal, fa], "out": list(sc.assess_year(y, None, None, cov, seasonal, forest_analysis=fa))})
drivers = []
for _ in range(1500):
    ch = rng.choice([None, {"tree_prob": rng.uniform(-20, 20), "leafon_ndvi": rng.uniform(-20, 20)}, {"tree_prob": 4.0, "leafon_ndvi": 2.0},
                     {"tree_prob": -0.04, "leafon_ndvi": 0.0}, {"tree_prob": None, "leafon_ndvi": 1.0}])
    drivers.append({"in": ch, "out": list(sc.component_driver(ch))})


def rand_rows(n_years: int):
    rows, prev = [], None
    start = rng.choice([2016, 2017, 2018])
    for y in range(start, start + n_years):
        passes = rng.random() > 0.2
        valid = round(rng.uniform(30000, 40000), 1)
        r = {"year": y, "era": sc.era_of(y), "passes_quality": passes, "previous_year": prev if passes else None,
             "valid_ha": valid, "forest_ha": round(valid * rng.uniform(0.3, 0.9), 1) if passes else None,
             "forest_pct": round(rng.uniform(-1, 102), 2) if passes else None,
             "loss_ha": None, "gain_ha": None, "compared_ha": None,
             "forest_components_change_pts": rng.choice([None, {"tree_prob": rng.uniform(-9, 9), "leafon_ndvi": rng.uniform(-9, 9)}])}
        if passes and prev is not None:
            cmp_ = round(valid * rng.uniform(0.9, 1.0), 1)
            r.update(loss_ha=round(rng.uniform(0, 0.08) * cmp_, 1), gain_ha=round(rng.uniform(0, 0.12) * cmp_, 1), compared_ha=cmp_)
            if rng.random() < 0.05:
                r["loss_ha"] = -1.5
        if passes:
            prev = y
        rows.append(r)
    return rows


evals = []
for _ in range(1500):
    rows = rand_rows(rng.randint(2, 9))
    ok = [r["year"] for r in rows if r["passes_quality"]]
    window = rng.choice([None, (ok[0], ok[-1]) if len(ok) >= 2 else None])
    aoi = rng.choice([39000.0, 25000.0, 39488.123])
    kpis = pair = None
    if window:
        pair = {"loss": rng.uniform(0, 900), "gain": rng.uniform(0, 900), "compared": rng.uniform(1, 4e4), "forest_b": rng.choice([None, 0.0, rng.uniform(1, 3e4)])}
        kpis = sc.kpis_for(rows, [], window[0], window[1], pair)
    st = sc.evaluate(rows, aoi, window, kpis)
    ret, cand = rng.randint(0, 60), rng.choice([None, 0, 60, 61, 143])
    evals.append({"in": [rows, aoi, list(window) if window else None], "pair": pair, "kpis": kpis, "out": list(st), "ctx": sc.context_issues(rows, aoi, window),
                  "periods": sc.classify_periods(rows, 2025), "meta_in": [ret, cand], "meta": sc.events_meta(ret, cand)})


def naive(xs):
    t = 0.0
    for x in xs:
        t += x
    return t


# Rounding-boundary hunts: inputs where CPython's compensated sum() and naive addition round DIFFERENTLY, so a JS port
# that adds naively is caught. mean_confidence goes through the real sc.kpis_for; the event centroid replicates the
# one-line provider.py formula (it is inline in a provider method that cannot be called on its own).
conf_cases, centroid_cases = [], []
base_row = [{"year": 2018, "forest_ha": 100.0, "passes_quality": True, "loss_ha": None, "gain_ha": None},
            {"year": 2024, "forest_ha": 90.0, "passes_quality": True, "loss_ha": 3.3, "gain_ha": 1.1}]
tries = 0
while (len(conf_cases) < 25 or len(centroid_cases) < 25) and tries < 300_000:
    tries += 1
    if len(conf_cases) < 25:
        n = rng.randint(3, 60)
        confs = [rng.randint(20, 97) / 100 for _ in range(n)]
        if round(sum(confs) / n, 2) != round(naive(confs) / n, 2):
            feats = [{"properties": {"confidence": {"score": c}, "area_ha": round(rng.uniform(2, 80), 1),
                                     "severity": {"class": rng.choice(["low", "moderate", "high", "critical"])}}} for c in confs]
            pair = {"loss": 10.0, "gain": 2.0, "compared": 900.0, "forest_b": 100.0}
            conf_cases.append({"features": feats, "pair": pair, "kpis": sc.kpis_for(base_row, feats, 2018, 2024, pair)})
    if len(centroid_cases) < 25:
        n = rng.randint(4, 40)
        lon0, lat0 = rng.uniform(-170, 170), rng.uniform(-60, 60)
        lons = [lon0 + rng.randint(0, 4000) * 0.00017966 for _ in range(n)]      # ~20 m pixel grid
        lats = [lat0 + rng.randint(0, 4000) * 0.00017966 for _ in range(n)]
        py = [round(sum(lons) / len(lons), 5), round(sum(lats) / len(lats), 5)]
        nv = [round(naive(lons) / len(lons), 5), round(naive(lats) / len(lats), 5)]
        if py != nv:
            centroid_cases.append({"lons": [bits(x) for x in lons], "lats": [bits(x) for x in lats], "centroid": py})
print("boundary hunts:", len(conf_cases), "confidence,", len(centroid_cases), "centroid, after", tries, "tries")
(out / "py_boundaries.json").write_text(json.dumps({"mean_confidence": conf_cases, "centroid": centroid_cases, "centroid_tries": tries}), encoding="utf-8")
(out / "py_science.json").write_text(json.dumps({"METHOD": sc.METHOD, "severity": sev, "evidence": evd, "assess": assess, "driver": drivers,
                                                 "evaluate": evals}, ensure_ascii=False), encoding="utf-8")

# ----------------------------------------------------------------------------- AOI measurement (validate_aoi)
geoms = []
for _ in range(400):
    cx, cy = rng.uniform(-170, 170), rng.uniform(-80, 80)
    n = rng.randint(3, 12)
    ring = []
    for k in range(n):
        ang = 2 * math.pi * k / n
        rr = rng.uniform(0.01, 0.6)
        ring.append([cx + rr * math.cos(ang), cy + rr * math.sin(ang) * 0.8])
    g = {"type": "Polygon", "coordinates": [ring]}
    a = validate_aoi(g, enforce_limits=False)
    geoms.append({"in": g, "area_m2": bits(a.area_m2), "bbox": list(a.bbox), "centroid": list(a.centroid), "geometry": a.geometry})
(out / "py_geometry.json").write_text(json.dumps(geoms), encoding="utf-8")

# ----------------------------------------------------------------------------- serializer (nested closures, misc)
geom = ee.Geometry({"type": "Polygon", "coordinates": [[[76.0, 11.0], [76.5, 11.0], [76.5, 11.5], [76.0, 11.0]]]})
exprs = {
    "nested_map": ee.ImageCollection("A/B").map(lambda img: ee.ImageCollection("C/D").map(lambda j: j.select("x")).median().addBands(img)),
    "double_nested": ee.ImageCollection("A/B").map(lambda i: ee.ImageCollection("C").map(lambda j: ee.ImageCollection("D").map(lambda k: k.add(1)).mean().add(j)).mean().add(i)),
    "sizes": pm.EarthEngineProvider().source_sizes(geom, [1984, 2005, 2016, 2025]),
    "landsat_comp": pm.EarthEngineProvider()._composite(geom, 2000)[0],
    "s2_comp": pm.EarthEngineProvider()._composite(geom, 2019)[0],
    "change": pm.change_mask(pm.EarthEngineProvider()._composite(geom, 2018)[0], pm.EarthEngineProvider()._composite(geom, 2024)[0]),
    "dict_mixed": ee.Dictionary({"b": 1, "a": "x", "c": [1, 2.5, "s"], "d": {"z": True, "y": None}}),
}
enc = {k: ee.serializer.encode(v, for_cloud_api=True) for k, v in exprs.items()}
(out / "py_serializer.json").write_text(json.dumps({k: {"expression": e, "wire": json.dumps(e)} for k, e in enc.items()}), encoding="utf-8")
print("fixtures:", sorted(p.name for p in out.iterdir()), "numbers", len(numbers), "severity", len(sev), "evidence", len(evd),
      "assess", len(assess), "evaluate", len(evals), "geometries", len(geoms))
