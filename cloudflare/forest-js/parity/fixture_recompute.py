"""Recompute every post-processing field that can be derived from TRUSTED historical results with the UNCHANGED
Python science code, for comparison with the JS port (parity/compare_fixtures.mjs).

The historical results (backend/.cache/results/*.json, method tt-ee-2.4) are only READ. They hold the analysis
outputs as served: rows rounded for display, event indices rounded to 3 decimals, full-precision event geometry.
Anything the provider computed from unrounded Earth Engine numbers (net-change pair, raw dNDVI …) can only be
recomputed from the stored, rounded inputs — the JS-vs-stored report separates those from exact fields.

usage: python -I parity/fixture_recompute.py --backend <backend dir> --results <results dir> --out <file>
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--backend", required=True)
ap.add_argument("--results", required=True)
ap.add_argument("--out", required=True)
args = ap.parse_args()
sys.path.insert(0, str(Path(args.backend).resolve()))

from app.services import science as sc  # noqa: E402
from app.services.geometry import validate_aoi  # noqa: E402

LATEST = 2025   # provider: latest = min(date.today().year - 1, 2030) — every stored result was computed in 2026
NO_PAIR = {"loss": None, "gain": None, "compared": None, "forest_b": None}
PAIR_FIELDS = ("compared_ha", "net_change_ha", "net_change_pct")


def pct(v):
    return None if v is None else v / 100


def row_fields(r):
    y = r["year"]
    s = sc.sensor_for(y)
    seasonal = None if r.get("seasonal_coverage_pct") is None else [pct(q) for q in r["seasonal_coverage_pct"]]
    passes, reason = sc.assess_year(y, r.get("clear_obs_median"), r.get("dw_obs_median"), pct(r.get("coverage_pct")), seasonal, forest_analysis=True)
    out = {"era": sc.era_of(y), "sensor": s["label"], "source": s["source"], "resolution_m": s["resolution_m"],
           "forest_method": s["forest_method"], "dw_available": s["dw_available"],
           "composite_window": s["composite"] or f"{y} annual composite", "passes_quality": passes, "quality_reason": reason}
    clear = r.get("clear_obs_median")
    out["imagery_status"] = sc.imagery_status(None if clear is None else int(round(clear)), r["passes_quality"])
    return out


def feature_fields(f):
    p = f["properties"]
    ix = p["indices"]
    dn, db = ix["ndvi"]["change"], ix["nbr"]["change"]
    dt = (ix.get("tree_prob") or {}).get("change")
    ring = f["geometry"]["coordinates"][0] if f["geometry"]["type"] == "Polygon" else f["geometry"]["coordinates"][0][0]
    lons, lats = [q[0] for q in ring], [q[1] for q in ring]
    out = {"severity": sc.severity_of(p["change_type"], dn, db, 1.0, p["area_ha"]),
           # provider.py event centroid / bbox (inline in a provider method; the one-line formula is replicated)
           "centroid": [round(sum(lons) / len(lons), 5), round(sum(lats) / len(lats), 5)],
           "bbox": [min(lons), min(lats), max(lons), max(lats)]}
    if dt is not None:
        out["confidence"] = sc.evidence_of(dn, db, dt, p.get("persistence"), p.get("clear_obs_min"), p.get("reference_overlap"))
    return out


def recompute(d):
    if "history" in d and "periods" in d and "status" not in d:      # history document
        rows = d["years"]
        return {"kind": "history", "rows": [row_fields(r) for r in rows], "periods": sc.classify_periods(rows, LATEST)}
    s = d.get("summary")
    if s is None:                                                     # INVALID / UNAVAILABLE without summary
        q = d["quality"]
        out = {"kind": "no_summary", "quality_years": []}
        for r in q["years"]:
            seasonal = None if r.get("seasonal_coverage_pct") is None else [pct(v) for v in r["seasonal_coverage_pct"]]
            passes, reason = sc.assess_year(r["year"], r.get("clear_obs_median"), r.get("dw_obs_median"), pct(r.get("coverage_pct")), seasonal, forest_analysis=True)
            out["quality_years"].append({"era": sc.era_of(r["year"]), "sensor": sc.sensor_for(r["year"])["label"], "passes": passes, "reason": reason})
        if d["status"] == "INVALID_ANALYSIS" and q.get("issues"):
            out["reason"] = sc.invalid_reason(q["issues"])
            out["reasonCode"] = q["issues"][0]["rule"]
        return out
    rows = s["years"]
    ew = s["analysis_window"]["event_window"]
    win = None if ew is None else (ew[0], ew[1])
    feats = (d.get("events") or {}).get("features") or []
    aoi = validate_aoi(s["aoi"]["geometry"], enforce_limits=False)
    status, code, reason, issues = sc.evaluate(rows, aoi.area_ha, win, s["kpis"])
    out = {"kind": "window", "rows": [row_fields(r) for r in rows],
           "evaluate": [status, code, reason, issues], "context_issues": sc.context_issues(rows, aoi.area_ha, win),
           "periods": sc.classify_periods(rows, LATEST),
           "events_meta": sc.events_meta(len(feats), (d.get("events") or {}).get("meta", {}).get("candidate_polygons")),
           "features": [feature_fields(f) for f in feats], "method": sc.METHOD}
    if win is not None:
        k = sc.kpis_for(rows, feats, win[0], win[1], NO_PAIR)
        out["kpis"] = {key: v for key, v in k.items() if key not in PAIR_FIELDS}
    return out


res = {}
for p in sorted(Path(args.results).glob("*.json")):
    res[p.name] = recompute(json.loads(p.read_text(encoding="utf-8")))
Path(args.out).parent.mkdir(parents=True, exist_ok=True)
Path(args.out).write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
print(json.dumps({"files": len(res), "kinds": {k: sum(1 for v in res.values() if v["kind"] == k) for k in ("window", "history", "no_summary")}}))
