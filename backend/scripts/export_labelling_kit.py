"""QGIS labelling kit for an area: one GeoPackage with everything needed to hand-label training and validation points.

    .venv\\Scripts\\python scripts\\export_labelling_kit.py                       # Noida–Ghaziabad, 2015 and 2025
    .venv\\Scripts\\python scripts\\export_labelling_kit.py --years 2025 --per-class 30

Layers written (WGS84):
  study_area            the area's outline
  training_<year>       EMPTY point layers to digitise training points into; integer field "class" (0–4, drop-down)
  validation_<year>     stratified random points of TerraTrace's own map of that year (equal number per mapped class),
                        with an EMPTY "class" field to label blind — the map's class is NOT in this layer
  validation_key        point_id → year and the mapped class (for scoring later; do not open while labelling)
  classes               the class codes, names and what to label as each

Earth Engine: one request per year (the stratified sample of that year's map). Workflow: docs/QGIS_WORKFLOW.md.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import method_config as MC  # noqa: E402
from app.gpkg import GeoPackage  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
CLASS_HELP = {
    "water": "Open water present most of the year: rivers, lakes, reservoirs, canals. Not seasonal ponds or wet fields.",
    "built": "Buildings, roads, paved surfaces, industrial yards, dense settlements.",
    "trees": "Tree canopy: woods, orchards, plantations, large parks with closed canopy.",
    "crops": "Cultivated fields, including fields that are bare between seasons.",
    "open": "Grass, shrub, bare soil, sand, construction sites and cleared plots that are not cropped.",
}


def boundary(path: Path) -> dict:
    g = json.loads(path.read_text(encoding="utf-8"))
    feats = g["features"] if g.get("type") == "FeatureCollection" else [g]
    polys = []
    for f in feats:
        geom = f.get("geometry", f)
        polys += [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"]
    return {"type": "MultiPolygon", "coordinates": polys}


def fallback(aid: str | None, geometry: dict) -> list[int]:
    """The classes the area's maps use WorldCover-only labels for (stored result if any; else measured now)."""
    from app.services import lulc as S   # noqa: PLC0415
    if aid:
        for y in range(S.last_year(), S.first_year() - 1, -1):
            doc = S.stored(aid, y)
            if doc and doc.get("status") == "READY":
                return list(doc.get("fallback_codes") or [])
    from app.providers.earth_engine import lulc as L   # noqa: PLC0415
    return S.fallback_classes(L.precheck(geometry, int(MC.lulc()["reference_year"])))


def main() -> None:
    b = MC.lulc()["benchmark"]
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--area", default="noida_ghaziabad", help="benchmark name (used in the asset ids)")
    ap.add_argument("--aid", default="aoi-c465325affc4", help="TerraTrace area id (its stored map gives the fallback classes)")
    ap.add_argument("--boundary", type=Path, default=REPO / "analysis" / "boundaries" / "noida_ghaziabad.geojson")
    ap.add_argument("--years", type=int, nargs="+", default=[2015, 2025])
    ap.add_argument("--per-class", type=int, default=int(b["validation_points_per_class"]))
    ap.add_argument("--seed", type=int, default=int(b["validation_seed"]))
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    out = a.out or REPO / "analysis" / "outputs" / "labelling" / f"{a.area}_labelling_kit.gpkg"
    out.parent.mkdir(parents=True, exist_ok=True)

    from app.providers.earth_engine import lulc as L   # noqa: PLC0415 — Earth Engine only when actually exporting
    geom = boundary(a.boundary)
    fb = fallback(a.aid, geom)
    classes = MC.lulc_classes()
    points: dict[int, list[dict]] = {}
    for y in a.years:
        points[y] = L.validation_points(geom, y, a.per_class, a.seed + y, fb)
        print(f"{y}: {len(points[y])} validation points")

    with GeoPackage(out) as g:
        g.enum("lulc_class", {c.code: c.name for c in classes})
        g.features("study_area", "MULTIPOLYGON", {"name": "TEXT"}, [(geom, {"name": a.area})], "Study area outline")
        for y in a.years:
            g.features(f"training_{y}", "POINT", {"class": "INTEGER", "note": "TEXT"}, [],
                       f"Training points {y}: digitise points and set class 0–4", constraints={"class": "lulc_class"})
            rows = [({"type": "Point", "coordinates": [p["lon"], p["lat"]]}, {"point_id": f"v{y}-{i:04d}", "class": None, "note": None})
                    for i, p in enumerate(points[y], 1)]
            g.features(f"validation_{y}", "POINT", {"point_id": "TEXT", "class": "INTEGER", "note": "TEXT"}, rows,
                       f"Validation points {y}: label each point's class 0–4 blind", constraints={"class": "lulc_class"})
        g.attributes("validation_key", {"point_id": "TEXT", "year": "INTEGER", "map_class": "INTEGER"},
                     [{"point_id": f"v{y}-{i:04d}", "year": y, "map_class": p["map_class"]} for y in a.years for i, p in enumerate(points[y], 1)],
                     "Mapped class of each validation point — do not open while labelling")
        g.attributes("classes", {"code": "INTEGER", "name": "TEXT", "label_as": "TEXT"},
                     [{"code": c.code, "name": c.name, "label_as": CLASS_HELP.get(c.key, "")} for c in classes], "Class codes")
        g.attributes("kit_info", {"key": "TEXT", "value": "TEXT"}, [
            {"key": "area", "value": a.area}, {"key": "terratrace_area_id", "value": a.aid},
            {"key": "years", "value": ", ".join(map(str, a.years))}, {"key": "validation_points_per_class", "value": str(a.per_class)},
            {"key": "method_version", "value": MC.lulc_version()}, {"key": "fallback_classes", "value": ", ".join(map(str, fb)) or "none"},
            {"key": "asset_training", "value": f"{b['asset_root']}/{b['training'].format(area=a.area, year='<year>')}"},
            {"key": "asset_validation", "value": f"{b['asset_root']}/{b['validation'].format(area=a.area, year='<year>')}"},
            {"key": "created_utc", "value": datetime.now(timezone.utc).isoformat(timespec="seconds")}], "About this kit")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
