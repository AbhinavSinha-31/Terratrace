"""Geographic regression tests for the featured investigations.

Coordinates are GeoJSON order everywhere: [longitude, latitude]. These tests pin
each featured AOI to its real location so a lat/lon swap (or any drift) fails.
"""

import json
import re
from pathlib import Path

import pytest

from app.providers import registry

# Independent reference boxes (lon_min, lat_min, lon_max, lat_max) around each real site.
KNOWN = {
    "rondonia-frontier": (-64.5, -11.0, -62.5, -9.0),   # Rondônia, Brazil
    "hasdeo-arand": (82.3, 22.4, 83.3, 23.3),           # Hasdeo Arand, Chhattisgarh, India
    "similipal": (85.9, 21.4, 86.8, 22.2),              # Similipal, Odisha, India
    "silent-valley": (76.2, 10.9, 76.7, 11.4),          # Silent Valley NP, Kerala, India (~11.1 N, 76.4 E)
    "gurugram-urban": (76.8, 28.3, 77.2, 28.6),         # Gurugram, Haryana, India (~28.46 N, 77.03 E)
    "delhi-urban": (76.8, 28.4, 77.4, 28.9),            # NCT of Delhi, India (~28.64 N, 77.09 E)
    "noida-urban": (77.2, 28.0, 77.8, 28.7),            # Gautam Buddh Nagar (Noida), Uttar Pradesh, India (~28.37 N, 77.52 E)
    "ghaziabad-urban": (77.2, 28.5, 77.8, 29.0),        # Ghaziabad district, Uttar Pradesh, India (~28.77 N, 77.45 E)
}
FRONTEND_COPY = Path(__file__).resolve().parents[2] / "frontend" / "public" / "data" / "featured.json"


def _areas():
    """Every featured area, hidden ones included (shared/published.json hides an area from the site, not from the registry)."""
    return {a["id"]: a for a in registry.featured(include_hidden=True)["items"]}


def test_all_featured_present():
    assert set(_areas()) == set(KNOWN)


@pytest.mark.parametrize("area_id", sorted(KNOWN))
def test_center_is_lon_lat_inside_known_box(area_id):
    lon, lat = _areas()[area_id]["center"]
    w, s, e, n = KNOWN[area_id]
    assert w <= lon <= e and s <= lat <= n, f"{area_id} center {[lon, lat]} is not at its real location (lat/lon swapped?)"


@pytest.mark.parametrize("area_id", sorted(KNOWN))
def test_bbox_and_geometry_consistent(area_id):
    a = _areas()[area_id]
    w, s, e, n = a["bbox"]
    assert w < e and s < n, "bbox must be [west, south, east, north]"
    lon, lat = a["center"]
    assert w <= lon <= e and s <= lat <= n, "center must lie inside the bbox"
    g = a["geometry"]
    for poly in ([g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]):
        ring = poly[0]
        assert ring[0] == ring[-1], "polygon ring must be closed"
        assert all(w - 1e-6 <= p[0] <= e + 1e-6 and s - 1e-6 <= p[1] <= n + 1e-6 for p in ring), "geometry must match bbox ([lon, lat] order)"


def test_silent_valley_is_in_kerala_not_the_ocean():
    lon, lat = _areas()["silent-valley"]["center"]
    assert 10.9 <= lat <= 11.4 and 76.2 <= lon <= 76.7


def test_frontend_offline_copy_matches_backend_registry():
    """The UI-preview copy (used only when the backend is down) must be identical. Hidden areas stay in both copies; the
    frontend filters them and the production build strips them from its copy (frontend/vite.config.ts)."""
    assert json.loads(FRONTEND_COPY.read_text(encoding="utf-8")) == registry.featured(include_hidden=True)


@pytest.mark.parametrize("area_id", sorted(KNOWN))
def test_stated_areas_are_computed_from_the_geometry(area_id):
    """The km² / ha shown for a featured area (and its analysis subset) are the geodesic area of its polygon, not a
    typed-in figure (docs/HARDCODED_NUMBERS_AUDIT.md)."""
    from app.services.geometry import validate_aoi
    a = _areas()[area_id]
    for part in (a, a.get("analysis_area")):
        if part:
            aoi = validate_aoi(part["geometry"], enforce_limits=False)
            assert part["area_km2"] == pytest.approx(aoi.area_km2, abs=0.06)
            assert part["area_ha"] == pytest.approx(aoi.area_km2 * 100, abs=6)


# ----------------------------------------------------------------------------- the Delhi NCR city studies
CITIES = {"delhi-urban": ("Delhi", "delhi", 1), "noida-urban": ("Noida", "noida", 2), "ghaziabad-urban": ("Ghaziabad", "ghaziabad", 2)}


@pytest.mark.parametrize("area_id", sorted(CITIES))
def test_city_studies_are_independent_gaul_areas_within_the_forest_limit(area_id):
    """Each city is its own featured investigation: a FAO GAUL 2025 boundary (written by
    scripts/featured_city_boundaries.py, never hand-drawn), analysed whole — no subset of a larger region — and within
    the shared forest-change limit."""
    from app.config import MAX_FOREST_CHANGE_AREA_KM2
    city, case_study, level = CITIES[area_id]
    a = _areas()[area_id]
    assert a["focus"] == "land" and a["case_study"] == case_study and a["tags"] == ["Urban", "India", city]
    assert a["biome"] == "Semi-arid alluvial plain"
    assert a["boundary_source"].startswith(f"FAO GAUL 2025 level {level} ")
    assert "analysis_area" not in a, "a city is analysed as a whole, never as a share of a combined region"
    assert a["area_km2"] <= MAX_FOREST_CHANGE_AREA_KM2
    plain = re.sub(r"FAO GAUL 2025( level \d)?|since 2011", "", a["description"])
    assert not any(ch.isdigit() for ch in plain), "no figures in the description"


def test_combined_noida_ghaziabad_entry_is_gone():
    """Replaced by the three city studies: the combined region is no longer featured."""
    assert "aoi-c465325affc4" not in _areas()
