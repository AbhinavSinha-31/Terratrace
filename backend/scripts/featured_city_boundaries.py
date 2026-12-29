"""Write the featured URBAN city investigations (Delhi, Noida, Ghaziabad) from authoritative boundaries in Earth Engine.

    .venv/Scripts/python scripts/featured_city_boundaries.py            # fetch, print the areas, write both JSON copies
    .venv/Scripts/python scripts/featured_city_boundaries.py --check    # fetch and print the areas only (writes nothing)

Boundaries: FAO GAUL 2025 (FAO/GAUL/2025/level1 and level2), the same source as the research pipeline (analysis/,
config.toml [study_area]). Nothing is hand-drawn. Each boundary is simplified by 10 m (as analysis/run_pipeline.py does)
to keep the files small, and every stated area is COMPUTED from the stored polygon with the backend's own geodesic area
(app/services/geometry.validate_aoi — the value its limit check uses), cross-checked against Earth Engine's ellipsoidal
area of the full-resolution boundary.

Every city must be within the forest-change limit (MAX_FOREST_CHANGE_AREA_KM2, shared/limits.json). If any is larger,
the script prints the areas, writes NOTHING and exits with status 2 — it never clips a boundary.

Each city is an independent featured investigation with its own id, so its land-cover maps, change tables, quick scans
and carbon series are stored under that id (backend .cache), never derived from a combined region.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import MAX_FOREST_CHANGE_AREA_KM2, REPO_DIR, settings  # noqa: E402
from app.services.geometry import validate_aoi  # noqa: E402

REGISTRY = REPO_DIR / "backend" / "app" / "data" / "featured_investigations.json"
FRONTEND_COPY = REPO_DIR / "frontend" / "public" / "data" / "featured.json"
# The earlier combined entry (Noida + Ghaziabad as one area), replaced by the separate city entries below.
REPLACED_IDS = ("aoi-c465325affc4",)
INSERT_AFTER = "gurugram-urban"
SIMPLIFY_M = 10
UHI_WITHHELD = ("Heat-island figure withheld while a weather-normalised method is reviewed: Landsat 8 only, 2014–2016 vs "
                "2023–2025, built-up minus a rural ring per image date. The single-season figure depends on that season's weather.")

CITIES = [
    {
        "id": "delhi-urban", "code": "DEL", "name": "Delhi Urban Expansion", "short_name": "Delhi",
        "region": "National Capital Territory of Delhi, India", "city": "Delhi", "case_study": "delhi",
        "gaul": {"level": 1, "filters": {"GAUL0_NAME": "India", "GAUL1_NAME": "Delhi"}},
        "boundary_label": "National Capital Territory of Delhi (FAO GAUL 2025 level 1)",
        "description": ("Indian city case study: the National Capital Territory of Delhi (FAO GAUL 2025 level 1), the core of "
                        "the Delhi NCR between Haryana and Uttar Pradesh, with the Yamuna floodplain and the Ridge forest "
                        "inside the city and farmland mainly on its north-western and south-western edges. Land cover and "
                        "built-up expansion are measured from public satellite datasets."),
    },
    {
        "id": "noida-urban", "code": "NOI", "name": "Noida Urban Expansion", "short_name": "Noida",
        "region": "Gautam Buddh Nagar, Uttar Pradesh (Delhi NCR), India", "city": "Noida", "case_study": "noida",
        "gaul": {"level": 2, "filters": {"GAUL0_NAME": "India", "GAUL1_NAME": "Uttar Pradesh", "GAUL2_NAME": "Gautambudhnagar"}},
        "boundary_label": "Gautam Buddh Nagar district (FAO GAUL 2025 level 2, \"Gautambudhnagar\")",
        "description": ("Indian city case study: Gautam Buddh Nagar district (Noida and Greater Noida; FAO GAUL 2025), east "
                        "of Delhi across the Yamuna, where farmland has been turning into housing, industry and roads. "
                        "Land cover and built-up expansion are measured from public satellite datasets."),
    },
    {
        "id": "ghaziabad-urban", "code": "GZB", "name": "Ghaziabad Urban Expansion", "short_name": "Ghaziabad",
        "region": "Ghaziabad, Uttar Pradesh (Delhi NCR), India", "city": "Ghaziabad", "case_study": "ghaziabad",
        "gaul": {"level": 2, "filters": {"GAUL0_NAME": "India", "GAUL1_NAME": "Uttar Pradesh", "GAUL2_NAME": "Ghaziabad"}},
        "boundary_label": "Ghaziabad district (FAO GAUL 2025 level 2; Hapur has been a separate district since 2011)",
        "description": ("Indian city case study: Ghaziabad district (FAO GAUL 2025; Hapur has been a separate district "
                        "since 2011), on Delhi's eastern border, where farmland has been turning into housing, industry and "
                        "roads. Land cover and built-up expansion are measured from public satellite datasets."),
    },
]


def _ee():
    import ee
    ee.Initialize(project=settings.ee_project or "terratrace-509821")
    return ee


def _round(coords):
    return [_round(c) for c in coords] if isinstance(coords[0], list) else [round(coords[0], 6), round(coords[1], 6)]


def fetch(ee, spec: dict) -> dict:
    """One GAUL 2025 unit: its 10 m-simplified geometry and Earth Engine's ellipsoidal area of the full boundary."""
    g = spec["gaul"]
    fc = ee.FeatureCollection(f"FAO/GAUL/2025/level{g['level']}")
    for k, v in g["filters"].items():
        fc = fc.filter(ee.Filter.eq(k, v))
    n = fc.size().getInfo()
    if n != 1:
        raise SystemExit(f"{spec['id']}: expected exactly one GAUL 2025 feature for {g['filters']}, found {n}")
    f = ee.Feature(fc.first())
    info = ee.Dictionary({
        "geometry": f.geometry().simplify(SIMPLIFY_M),
        "ee_km2_full": f.geometry().area(1).divide(1e6),
        "ee_km2_simplified": f.geometry().simplify(SIMPLIFY_M).area(1).divide(1e6),
        "code": f.get(f"GAUL{g['level']}_CODE"),
    }).getInfo()
    geom = info["geometry"]
    if geom["type"] == "GeometryCollection":   # simplify can emit stray lines/points: keep the polygons
        polys = [p for p in geom["geometries"] if p["type"] in ("Polygon", "MultiPolygon")]
        coords = [c for p in polys for c in ([p["coordinates"]] if p["type"] == "Polygon" else p["coordinates"])]
        geom = {"type": "MultiPolygon", "coordinates": coords}
    geom = {"type": geom["type"], "coordinates": _round(geom["coordinates"])}
    aoi = validate_aoi(geom, enforce_limits=False)
    return {**info, "geometry": geom, "aoi": aoi}


def thumbnail(lon: float, lat: float, z: int = 10) -> str:
    """The EOX Sentinel-2 cloudless 2025 z10 tile over the centre (the same basemap tile every featured card uses)."""
    n = 2 ** z
    col = int((lon + 180) / 360 * n)
    r = math.radians(lat)
    row = int((1 - math.log(math.tan(r) + 1 / math.cos(r)) / math.pi) / 2 * n)
    return f"https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/{z}/{row}/{col}.jpg"


def entry(spec: dict, got: dict) -> dict:
    aoi = got["aoi"]
    w, s, e, n = aoi.bbox
    center = [round((w + e) / 2, 3), round((s + n) / 2, 3)]
    km2 = round(aoi.area_km2, 1)
    return {
        "id": spec["id"], "code": spec["code"], "name": spec["name"], "short_name": spec["short_name"],
        "region": spec["region"], "country": "India", "biome": "Semi-arid alluvial plain",
        "description": spec["description"],
        "tags": ["Urban", "India", spec["city"]],
        "focus": "land",
        # The limit itself is not written into the text (it lives in shared/limits.json only; the script checked it).
        "focus_note": (f"An independent study area: {spec['boundary_label']}, {km2:,.0f} km² computed from the boundary — "
                       "within the forest-change area limit. Its land-cover maps (Landsat 8, the same any-city method for "
                       "every city) are computed and stored for this area alone."),
        "bbox": [round(v, 6) for v in (w, s, e, n)], "center": center,
        "area_km2": km2, "area_ha": round(aoi.area_ha, 1),
        "thumbnail_url": thumbnail(*center),
        "featured": True,
        "case_study": spec["case_study"],
        "boundary_source": f"FAO GAUL 2025 level {spec['gaul']['level']} (code {got['code']}), simplified {SIMPLIFY_M} m",
        "uhi_withheld": UHI_WITHHELD,
        "geometry": got["geometry"],
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="print the computed areas only; write nothing")
    args = ap.parse_args()
    ee = _ee()
    rows, over = [], []
    for spec in CITIES:
        got = fetch(ee, spec)
        km2 = got["aoi"].area_km2
        rows.append((spec, got))
        if km2 > MAX_FOREST_CHANGE_AREA_KM2:
            over.append(spec["name"])
    print(f"Forest-change limit (shared/limits.json MAX_FOREST_CHANGE_AREA_KM2): {MAX_FOREST_CHANGE_AREA_KM2:,.0f} km²")
    print(f"{'city':<28}{'stored polygon (backend)':>26}{'EE full boundary':>18}{'EE simplified':>15}  within limit")
    for spec, got in rows:
        km2 = got["aoi"].area_km2
        print(f"{spec['name']:<28}{km2:>22,.1f} km²{got['ee_km2_full']:>14,.1f} km²{got['ee_km2_simplified']:>11,.1f} km²  "
              f"{'yes' if km2 <= MAX_FOREST_CHANGE_AREA_KM2 else 'NO'}")
    if over:
        print(f"STOP: {', '.join(over)} exceed(s) {MAX_FOREST_CHANGE_AREA_KM2:,.0f} km². Nothing was written (no clipping).")
        return 2
    if args.check:
        return 0
    doc = json.loads(REGISTRY.read_text(encoding="utf-8"))
    new = {spec["id"]: entry(spec, got) for spec, got in rows}
    items = [a for a in doc["items"] if a["id"] not in REPLACED_IDS and a["id"] not in new]
    at = next((i + 1 for i, a in enumerate(items) if a["id"] == INSERT_AFTER), len(items))
    doc["items"] = items[:at] + list(new.values()) + items[at:]
    text = json.dumps(doc, indent=1, ensure_ascii=False) + "\n"
    for path in (REGISTRY, FRONTEND_COPY):
        path.write_text(text, encoding="utf-8")
        print(f"wrote {path.relative_to(REPO_DIR)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
