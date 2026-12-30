"""Record the exact Earth Engine map requests the UNCHANGED Python backend makes for Forest Change map layers.

For each layer the backend's own builders are used — provider._render, provider._composite, change_mask, ndvi_change —
exactly as EarthEngineProvider._build_tile_url rebuilds a layer from the analysed geometry. ee.data.getMapId is then
called for real, but the Cloud API client underneath it is replaced by a recorder: the request body (what
googleapiclient would json.dumps and POST to projects.maps.create) is captured and no network request is made.

Output: <out>/tiles.json = {layers: [{kind, year, baseline, layer_key, wire, wire_sha256}], geometry, analysis_id}

usage: python -I py_tiles.py --backend <backend dir> --case <case.json> --algorithms <cache.json> --out <dir>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
import sys
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--backend", required=True)
ap.add_argument("--case", required=True)
ap.add_argument("--algorithms", required=True)
ap.add_argument("--out", required=True)
args = ap.parse_args()

sys.path.insert(0, str(Path(args.backend).resolve()))
logging.disable(logging.CRITICAL)
import ee  # noqa: E402

# Offline client: the algorithm list comes from the cache written by py_replay.py (no credentials, no requests).
algorithms = json.loads(Path(args.algorithms).read_text(encoding="utf-8"))
ee.data.getAlgorithms = lambda: algorithms
ee.ApiFunction.initialize()
for klass in ee._DYNAMIC_CLASSES:
    klass.initialize()
ee._InitializeGeneratedClasses()
ee._InitializeUnboundMethods()

from app.providers.earth_engine import provider as pm  # noqa: E402
from app.services.geometry import validate_aoi  # noqa: E402

case = json.loads(Path(args.case).read_text(encoding="utf-8"))
captured: list[dict] = []


class _Call:
    def __init__(self, kw):
        self.kw = kw

    def execute(self, num_retries=None):
        captured.append(self.kw)
        return {"name": "projects/recorded/maps/not-sent"}


class _Maps:
    def create(self, **kw):
        return _Call(kw)


class _Projects:
    def maps(self):
        return _Maps()


ee.data._get_cloud_projects = lambda: _Projects()
ee.data._get_projects_path = lambda: "projects/recorded"

aoi = validate_aoi(case["geometry"])
geometry = aoi.geometry                     # what analysis_target() returns for a featured AOI analysed as drawn
prov = pm.provider
layers = []
for spec in case["layers"]:
    kind, year, baseline = spec["kind"], spec["year"], spec.get("baseline")
    g = ee.Geometry(geometry)
    if kind == "change":
        img = prov._render("change", pm.change_mask(prov._composite(g, baseline)[0], prov._composite(g, year)[0]))
    elif kind == "ndvi_change":
        img = prov._render("ndvi_change", pm.ndvi_change(prov._composite(g, baseline)[0], prov._composite(g, year)[0]))
    else:
        img = prov._render(kind, prov._composite(g, year)[0])
    captured.clear()
    ee.data.getMapId({"image": img})
    (kw,) = captured
    assert kw["fields"] == "name" and kw["parent"] == "projects/recorded", kw
    wire = json.dumps(kw["body"])           # googleapiclient JsonModel.serialize: json.dumps(body)
    key = pm.layer_key(case["analysis_id"], kind, year, baseline)
    layers.append({"kind": kind, "year": year, "baseline": baseline, "layer_key": list(key),
                   "query": {k: v for k, v in kw.items() if k != "body"},
                   "wire": wire, "wire_sha256": hashlib.sha256(wire.encode("ascii")).hexdigest()})

out = Path(args.out)
out.mkdir(parents=True, exist_ok=True)
(out / "tiles.json").write_text(json.dumps({"analysis_id": case["analysis_id"], "geometry": case["geometry"],
                                            "style": {"IMAGERY_VIS_PARAMS": pm.IMAGERY_VIS_PARAMS,
                                                      "FOREST_PALETTE": pm.FOREST_PALETTE,
                                                      "CHANGE_PALETTE": pm.CHANGE_PALETTE,
                                                      "NDVI_CHANGE_RANGE": pm.NDVI_CHANGE_RANGE,
                                                      "NDVI_CHANGE_PALETTE": pm.NDVI_CHANGE_PALETTE},
                                            "layers": layers}, indent=1), encoding="utf-8")
print(f"{len(layers)} layers recorded -> {out / 'tiles.json'}")
