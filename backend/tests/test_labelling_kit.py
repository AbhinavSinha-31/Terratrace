"""QGIS labelling kit: the stdlib GeoPackage writer (app/gpkg.py) — structure that QGIS / GDAL rely on."""

import sqlite3
import struct

from app.gpkg import GeoPackage, blob

POLY = {"type": "MultiPolygon", "coordinates": [[[[77.3, 28.5], [77.4, 28.5], [77.4, 28.6], [77.3, 28.5]]]]}


def test_point_blob_is_geopackage_binary_with_iso_wkb():
    b = blob({"type": "Point", "coordinates": [77.3, 28.5]})
    assert b[:2] == b"GP" and b[2] == 0 and b[3] & 1 == 1          # magic, version 0, little-endian, no envelope
    assert struct.unpack("<i", b[4:8])[0] == 4326
    order, gtype, x, y = struct.unpack("<BIdd", b[8:])
    assert (order, gtype, x, y) == (1, 1, 77.3, 28.5)


def test_kit_layers_enum_and_blind_validation(tmp_path):
    path = tmp_path / "kit.gpkg"
    with GeoPackage(path) as g:
        g.enum("lulc_class", {0: "Water", 1: "Built-up", 2: "Tree cover", 3: "Cropland", 4: "Open land (grass, shrub, bare)"})
        g.features("study_area", "MULTIPOLYGON", {"name": "TEXT"}, [(POLY, {"name": "test"})])
        g.features("training_2025", "POINT", {"class": "INTEGER", "note": "TEXT"}, [], constraints={"class": "lulc_class"})
        g.features("validation_2025", "POINT", {"point_id": "TEXT", "class": "INTEGER", "note": "TEXT"},
                   [({"type": "Point", "coordinates": [77.35, 28.55]}, {"point_id": "v2025-0001"})], constraints={"class": "lulc_class"})
        g.attributes("validation_key", {"point_id": "TEXT", "year": "INTEGER", "map_class": "INTEGER"},
                     [{"point_id": "v2025-0001", "year": 2025, "map_class": 3}])
    db = sqlite3.connect(path)
    assert db.execute("PRAGMA application_id").fetchone()[0] == 0x47504B47
    assert db.execute("PRAGMA user_version").fetchone()[0] == 10400
    contents = dict(db.execute("SELECT table_name, data_type FROM gpkg_contents"))
    assert contents == {"study_area": "features", "training_2025": "features", "validation_2025": "features", "validation_key": "attributes"}
    assert db.execute("SELECT count(*) FROM training_2025").fetchone()[0] == 0          # empty layer to digitise into
    cols = [r[1] for r in db.execute("PRAGMA table_info(validation_2025)")]
    assert "map_class" not in cols and db.execute("SELECT class FROM validation_2025").fetchone()[0] is None   # blind
    assert db.execute("SELECT constraint_name FROM gpkg_data_columns WHERE table_name='training_2025' AND column_name='class'").fetchone()[0] == "lulc_class"
    assert [r[0] for r in db.execute("SELECT value FROM gpkg_data_column_constraints ORDER BY value")] == ["0", "1", "2", "3", "4"]
    assert db.execute("SELECT srs_id FROM gpkg_geometry_columns WHERE table_name='study_area'").fetchone()[0] == 4326
    minx, maxx = db.execute("SELECT min_x, max_x FROM gpkg_contents WHERE table_name='study_area'").fetchone()
    assert (minx, maxx) == (77.3, 77.4)
