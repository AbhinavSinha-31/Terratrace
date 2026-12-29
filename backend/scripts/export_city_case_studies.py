"""Export each featured city's case-study page from ITS OWN stored land-cover maps.

    .venv/Scripts/python scripts/export_city_case_studies.py               # all cities
    .venv/Scripts/python scripts/export_city_case_studies.py noida-urban   # one city

Read-only: reads the stored any-city land-cover maps (backend .cache/lulc, current method version) of one featured
investigation and writes analysis/outputs/city-case-studies/<case_study>/case-study.json (the kept, archival copy) and,
ONLY for an area published in shared/published.json, the same file to frontend/public/case-studies/<case_study>/ (the
site's copy). It never starts Earth Engine work. A hidden area gets the archival copy only; a stale site copy of a hidden
area is reported, never deleted by this script (the production build leaves it out either way: frontend/vite.config.ts).
A city is skipped (exit status 1) unless every offered year and the first→last change are stored with the current
method — a page is never built from part of a series or from another area's results.

Every number on the page comes from the stored maps of that area alone. The text below is written per city and holds
NO figures (so it cannot go stale or contradict the maps); the headline sentences are generated from the numbers.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import REPO_DIR  # noqa: E402
from app.providers import registry  # noqa: E402
from app.services import lulc  # noqa: E402

OUT = REPO_DIR / "frontend" / "public" / "case-studies"
KEPT = REPO_DIR / "analysis" / "outputs" / "city-case-studies"

COMMON_CAVEATS = [
    {"title": "Agreement, not accuracy",
     "text": "Each map's agreement figure compares it with ESA WorldCover (2021), another satellite map. It says how closely "
             "the two maps match, not how correct either is, and for years other than 2021 real change since then also lowers "
             "it. Accuracy needs independent ground-truth points, which have not been collected for this area."},
    {"title": "Net, not gross, land-cover change",
     "text": "The change table compares two maps made independently. Some pixels change class only because the two maps "
             "differ (for example bare harvested fields against cropland), so the gross flows between classes are larger than "
             "the real change. The net change per class is the more robust figure, and small transitions (a few km²) are "
             "within mapping noise."},
    {"title": "One sensor, one method, every year",
     "text": "Every year is mapped from Landsat 8 alone with the same settings, so a difference between years comes from "
             "the land, not from a different sensor mix (adding Landsat 9 from late 2021 would give later years more clear "
             "observations than earlier ones)."},
    {"title": "Surface heat is withheld",
     "text": "The single-season land surface temperature comparison was withdrawn because it depended on that season's "
             "weather (May 2025 was Delhi's wettest May on record, India Meteorological Department). A weather-normalised "
             "method (Landsat 8 only, 2014–2016 against 2023–2025, built-up minus a rural ring per image date) is under "
             "review; no heat-island figure is shown until it is approved."},
]
COMMON_LIMITATIONS = [
    {"title": "Reference labels come from one year.",
     "text": "Training labels are ESA WorldCover 2021 classes kept only where Dynamic World gives the same class in most of "
             "the year's images. Other years are trained on those labels at pixels whose reflectance changed little since "
             "2021, so the areas that changed most are the ones with the fewest labels."},
    {"title": "Open land is its own class.",
     "text": "Grass, shrub and bare ground, including cleared plots and construction sites, form one class (Open land). "
             "Land being built on can stay in that class for years before it is mapped as Built-up."},
    {"title": "Small classes are the least certain.",
     "text": "A class with few reliable labels (often water) is trained on WorldCover-only labels; the quality flags name "
             "every such case per year."},
    {"title": "Administrative boundary.",
     "text": "The study area is one FAO GAUL 2025 unit, simplified by 10 m. Other boundary sources draw it slightly "
             "differently, which changes the totals but not the method."},
]
REPLACES_COMBINED = {
    "title": "This page replaces the combined Noida–Ghaziabad case study",
    "text": "The earlier research case study mapped Gautam Buddh Nagar and Ghaziabad together (research pipeline, 2015 against "
            "2025). Its figures describe the two districts as one area, so none of them are reused or divided up here: every "
            "figure on this page comes from land-cover maps made for this district alone. The research study's outputs are "
            "kept with the research pipeline.",
}

CITIES = {
    "delhi-urban": {
        "case_study": "delhi", "name": "National Capital Territory of Delhi", "short_name": "Delhi", "draft": True,
        "boundary": "National Capital Territory of Delhi (FAO GAUL 2025 level 1)",
        "intro": [
            "The National Capital Territory of Delhi is the core of the Delhi National Capital Region, between Haryana and "
            "Uttar Pradesh. Most of it is already built up; the Ridge forest and the Yamuna floodplain run through the city, "
            "and farmland remains mainly on its north-western and south-western edges.",
            "This page follows its land cover with TerraTrace's any-city maps: one map per offered year from 2014 to 2025, "
            "made for Delhi alone with the same method as the neighbouring Noida, Ghaziabad and Gurugram studies, so the "
            "cities can be compared.",
        ],
        "notes": [
            {"title": "First draft",
             "text": "This page's text is a first draft and has not been reviewed yet. Its figures are final for the stored "
                     "maps: they are read from them, not written by hand."},
            {"title": "A state-level unit",
             "text": "Delhi's boundary is a level-1 unit (the whole territory), not a district: the Ridge forest, the Yamuna "
                     "floodplain and the farmland on the edges are inside the study area and are mapped like any other land."},
        ],
    },
    "noida-urban": {
        "case_study": "noida", "name": "Noida and Greater Noida (Gautam Buddh Nagar district)", "short_name": "Noida", "draft": False,
        "boundary": "Gautam Buddh Nagar district (FAO GAUL 2025 level 2)",
        "intro": [
            "Gautam Buddh Nagar district — Noida and Greater Noida — lies east of Delhi across the Yamuna, where farmland has "
            "been turning into housing, industry and roads.",
            "This page follows that change with TerraTrace's any-city land-cover maps: one map per offered year from 2014 to "
            "2025, made for this district alone with the same method as the Delhi, Ghaziabad and Gurugram studies.",
        ],
        "notes": [
            REPLACES_COMBINED,
            {"title": "Boundary sources differ for this district",
             "text": "geoBoundaries draws Gautam Buddh Nagar noticeably smaller than FAO GAUL 2025 does. This study uses GAUL "
                     "2025 throughout (GAUL spells it \"Gautambudhnagar\"), like the research pipeline."},
        ],
    },
    "ghaziabad-urban": {
        "case_study": "ghaziabad", "name": "Ghaziabad district", "short_name": "Ghaziabad", "draft": False,
        "boundary": "Ghaziabad district (FAO GAUL 2025 level 2)",
        "intro": [
            "Ghaziabad district lies on Delhi's eastern border, where farmland has been turning into housing, industry and "
            "roads. Hapur has been a separate district since 2011 and is not part of this study area.",
            "This page follows that change with TerraTrace's any-city land-cover maps: one map per offered year from 2014 to "
            "2025, made for this district alone with the same method as the Delhi, Noida and Gurugram studies.",
        ],
        "notes": [REPLACES_COMBINED],
    },
}


def _signed(v: float, d: int = 1) -> str:
    return f"{'+' if v > 0 else '−' if v < 0 else '±'}{abs(v):,.{d}f}"


def _class_km2(doc: dict, key: str) -> float | None:
    return next((c["area_km2"] for c in doc["classes"] if c["key"] == key), None)


def headlines(series: list[dict], change: dict, names: dict[str, str]) -> list[dict]:
    first, last = series[0], series[-1]
    a, b = first["year"], last["year"]
    out = []
    for key, title in (("built", "Built-up land"), ("crops", "Cropland")):
        ka = next(c for c in first["classes"] if c["key"] == key)
        kb = next(c for c in last["classes"] if c["key"] == key)
        net = kb["area_km2"] - ka["area_km2"]
        verb = "grew" if net > 0 else "shrank" if net < 0 else "did not change"
        vals = [(s["year"], next(c["area_km2"] for c in s["classes"] if c["key"] == key)) for s in series]
        text = (f"Mapped {names[key].lower()} {verb} from {ka['area_km2']:,.1f} km² ({ka['share'] * 100:.1f} % of the mapped "
                f"area) in {a} to {kb['area_km2']:,.1f} km² ({kb['share'] * 100:.1f} %) in {b}.")
        steps = [v2 - v1 for (_, v1), (_, v2) in zip(vals, vals[1:])]
        if any(st > 0 for st in steps) and any(st < 0 for st in steps):   # not monotonic: never imply a steady trend
            (ly, lv), (hy, hv) = min(vals, key=lambda t: t[1]), max(vals, key=lambda t: t[1])
            text += (f" It did not move steadily between the mapped years (lowest {lv:,.1f} km² in {ly}, highest "
                     f"{hv:,.1f} km² in {hy}); see the table by year.")
        out.append({"id": key, "value": f"{_signed(net)} km²", "period": f"{a}→{b}", "title": f"{title}, net change", "text": text})
    into = [t for t in change["top"] if t["to"] == names["built"]]
    if into:
        parts = "; ".join(f"{t['from'].lower()} {t['km2']:,.1f} km²" for t in into)
        out.append({"id": "into-built", "value": f"{into[0]['km2']:,.1f} km²", "period": f"{a}→{b}",
                    "title": f"Largest flow into built-up: {into[0]['from'].lower()}",
                    "text": f"Gross flows into built-up land among the largest transitions: {parts}. Gross flows include mapping "
                            "differences between the two years; read them with the net figures."})
    agree = [s["agreement"] for s in series if s["agreement"] is not None]
    if agree and last["agreement"] is not None:
        out.append({"id": "agreement", "value": f"{last['agreement'] * 100:.1f} %", "period": str(b),
                    "title": "Agreement with ESA WorldCover",
                    "text": f"Share of the {b} map that has the same class as ESA WorldCover 2021; between {min(agree) * 100:.1f} % "
                            f"and {max(agree) * 100:.1f} % across the years. Agreement with another map, not accuracy."})
    return out


def destinations(aid: str, case_study: str) -> list[Path]:
    """Where an export is written: always the archival copy; the site copy only for a published area."""
    roots = (KEPT, OUT) if registry.is_published(aid) else (KEPT,)
    return [root / case_study / "case-study.json" for root in roots]


def export(aid: str) -> bool:
    spec = CITIES[aid]
    area = registry.get(aid, include_hidden=True)
    if not area:
        print(f"{aid}: not a featured investigation — skipped")
        return False
    cfg = lulc.public_config()
    years, version = cfg["years"], cfg["method_version"]
    docs, missing = {}, []
    for y in years:
        d = lulc.stored(aid, y)
        (docs.__setitem__(y, d) if d and d.get("status") == "READY" else missing.append(str(y)))
    a, b = years[0], cfg["last_year"]
    change = lulc.change_status(aid, a, b)
    if change.get("status") != "READY":
        missing.append(f"change {a}→{b}")
    if missing:
        print(f"{aid}: not exported — no stored {version} result for {', '.join(missing)}")
        return False
    names = {c["key"]: c["name"] for c in cfg["classes"]}
    series = [{
        "year": y, "landsat_scenes": d["inputs"]["landsat_scenes"],
        "agreement": (d.get("agreement") or {}).get("overall") if (d.get("agreement") or {}).get("status") == "READY" else None,
        "agreement_reference": (d.get("agreement") or {}).get("reference"),
        "training_mode": d["training"]["mode"], "classified_km2": d["classified_km2"],
        "classes": [{"key": c["key"], "area_km2": c["area_km2"], "share": c["share"]} for c in d["classes"]],
        "flags": list(d.get("flags") or []),
    } for y, d in docs.items()]
    ch = {"from_year": a, "to_year": b, "compared_km2": change["compared_km2"], "changed_km2": change["changed_km2"],
          "changed_share": change["changed_share"],
          "classes": [{k: c[k] for k in ("key", "name", "from_km2", "to_km2", "net_km2", "stable_km2")} for c in change["classes"]],
          "top": [{k: t[k] for k in ("from", "to", "km2")} for t in change["top"]]}
    doc = {
        "id": spec["case_study"], "kind": "land-cover-case-study",
        "generated_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "method_version": version, "area_id": aid, "thumbnail_url": area["thumbnail_url"], "draft": spec["draft"],
        "study": {"name": spec["name"], "short_name": spec["short_name"], "boundary": spec["boundary"],
                  "boundary_source": area.get("boundary_source", "FAO GAUL 2025"),
                  "area_km2": area["area_km2"], "years": years, "sensors": "Landsat 8",
                  "scale_m": cfg["scale_m"], "stats_scale_m": next(iter(docs.values()))["stats_scale_m"],
                  "reference_year": cfg["reference_year"],
                  "classes": [{k: c[k] for k in ("key", "name", "color")} for c in cfg["classes"]]},
        "intro": spec["intro"],
        "headlines": headlines(series, ch, names),
        "series": series, "change": ch,
        "caveats": COMMON_CAVEATS, "limitations": COMMON_LIMITATIONS, "notes": spec["notes"],
    }
    text = json.dumps(doc, indent=1, ensure_ascii=False) + "\n"
    for dest in destinations(aid, spec["case_study"]):
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text, encoding="utf-8")
        print(f"{aid}: wrote {dest.relative_to(REPO_DIR)}")
    if not registry.is_published(aid):
        print(f"{aid}: hidden in shared/published.json — archival copy only, no site copy written")
        stale = OUT / spec["case_study"] / "case-study.json"
        if stale.exists():
            print(f"{aid}: WARNING a site copy of this hidden area exists ({stale.relative_to(REPO_DIR)}); "
                  "remove it from the source tree (the production build leaves it out)")
    for h in doc["headlines"]:
        print(f"   {h['value']:>12}  {h['title']} — {h['text']}")
    return True


if __name__ == "__main__":
    ids = sys.argv[1:] or list(CITIES)
    ok = [export(aid) for aid in ids]
    raise SystemExit(0 if all(ok) else 1)
