"""A minimal OGC GeoPackage 1.4 writer (stdlib sqlite3 only — no GDAL on the server or the dev machine).

Writes WGS84 (EPSG:4326) point and polygon feature tables, plain attribute tables, and integer value lists ("enum"
constraints of the GeoPackage schema extension) that QGIS shows as a drop-down when a field is edited.
Geometries are GeoPackage binary: 'GP' header (version 0, little-endian, no envelope) + ISO WKB.
"""

from __future__ import annotations

import sqlite3
import struct
from pathlib import Path
from typing import Any, Iterable

WGS84 = 4326
_WKT_4326 = ('GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],'
             'UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]')


def _header(srs: int = WGS84, empty: bool = False) -> bytes:
    flags = 0b00000001 | (0b00010000 if empty else 0)      # little-endian, no envelope, (empty)
    return b"GP" + bytes([0, flags]) + struct.pack("<i", srs)


def _ring(points: list[list[float]]) -> bytes:
    return struct.pack("<I", len(points)) + b"".join(struct.pack("<dd", float(x), float(y)) for x, y, *_ in points)


def wkb(geometry: dict[str, Any]) -> bytes:
    t = geometry["type"]
    c = geometry["coordinates"]
    if t == "Point":
        return struct.pack("<BIdd", 1, 1, float(c[0]), float(c[1]))
    if t == "Polygon":
        return struct.pack("<BII", 1, 3, len(c)) + b"".join(_ring(r) for r in c)
    if t == "MultiPolygon":
        return struct.pack("<BII", 1, 6, len(c)) + b"".join(wkb({"type": "Polygon", "coordinates": p}) for p in c)
    raise ValueError(f"unsupported geometry type {t}")


def blob(geometry: dict[str, Any]) -> bytes:
    return _header() + wkb(geometry)


def _bounds(geoms: Iterable[dict[str, Any]]) -> tuple[float, float, float, float] | None:
    xs, ys = [], []

    def walk(c: Any) -> None:
        if isinstance(c[0], (int, float)):
            xs.append(float(c[0]))
            ys.append(float(c[1]))
        else:
            for x in c:
                walk(x)
    for g in geoms:
        walk(g["coordinates"])
    return (min(xs), min(ys), max(xs), max(ys)) if xs else None


class GeoPackage:
    """Usage: with GeoPackage(path) as g: g.features(...); g.attributes(...); g.enum(...)."""

    def __init__(self, path: Path | str):
        self.path = Path(path)
        if self.path.exists():
            self.path.unlink()
        self.db = sqlite3.connect(self.path)
        self.db.execute("PRAGMA application_id = 1196444487")     # 'GPKG'
        self.db.execute("PRAGMA user_version = 10400")            # GeoPackage 1.4.0
        self.db.executescript(f"""
            CREATE TABLE gpkg_spatial_ref_sys (srs_name TEXT NOT NULL, srs_id INTEGER PRIMARY KEY, organization TEXT NOT NULL,
              organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT);
            INSERT INTO gpkg_spatial_ref_sys VALUES ('Undefined cartesian SRS', -1, 'NONE', -1, 'undefined', NULL),
              ('Undefined geographic SRS', 0, 'NONE', 0, 'undefined', NULL), ('WGS 84 geodetic', 4326, 'EPSG', 4326, '{_WKT_4326}', NULL);
            CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT UNIQUE,
              description TEXT DEFAULT '', last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
              min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER);
            CREATE TABLE gpkg_geometry_columns (table_name TEXT NOT NULL, column_name TEXT NOT NULL, geometry_type_name TEXT NOT NULL,
              srs_id INTEGER NOT NULL, z TINYINT NOT NULL, m TINYINT NOT NULL, CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name));
            CREATE TABLE gpkg_extensions (table_name TEXT, column_name TEXT, extension_name TEXT NOT NULL, definition TEXT NOT NULL,
              scope TEXT NOT NULL, CONSTRAINT ge_tce UNIQUE (table_name, column_name, extension_name));
            CREATE TABLE gpkg_data_columns (table_name TEXT NOT NULL, column_name TEXT NOT NULL, name TEXT, title TEXT,
              description TEXT, mime_type TEXT, constraint_name TEXT, CONSTRAINT pk_gdc PRIMARY KEY (table_name, column_name));
            CREATE TABLE gpkg_data_column_constraints (constraint_name TEXT NOT NULL, constraint_type TEXT NOT NULL, value TEXT,
              min NUMERIC, min_is_inclusive BOOLEAN, max NUMERIC, max_is_inclusive BOOLEAN, description TEXT,
              CONSTRAINT gdcc_ntv UNIQUE (constraint_name, constraint_type, value));
            INSERT INTO gpkg_extensions VALUES ('gpkg_data_columns', NULL, 'gpkg_schema', 'http://www.geopackage.org/spec/#extension_schema', 'read-write'),
              ('gpkg_data_column_constraints', NULL, 'gpkg_schema', 'http://www.geopackage.org/spec/#extension_schema', 'read-write');
        """)

    def __enter__(self) -> "GeoPackage":
        return self

    def __exit__(self, *exc: Any) -> None:
        if exc[0] is None:
            self.db.commit()
        self.db.close()

    def enum(self, name: str, values: dict[int, str]) -> None:
        """An integer value list (e.g. land-cover classes 0–4) that a field can be constrained to."""
        self.db.executemany("INSERT INTO gpkg_data_column_constraints (constraint_name, constraint_type, value, description) VALUES (?, 'enum', ?, ?)",
                            [(name, str(k), v) for k, v in values.items()])

    def features(self, table: str, geometry_type: str, fields: dict[str, str], rows: list[tuple[dict[str, Any], dict[str, Any] | None]],
                 description: str = "", constraints: dict[str, str] | None = None) -> None:
        """A feature table: fields {name: SQL type}; rows [(geometry, {field: value})]. Empty rows = an empty layer to edit."""
        cols = ", ".join(f'"{k}" {v}' for k, v in fields.items())
        self.db.execute(f'CREATE TABLE "{table}" (fid INTEGER PRIMARY KEY AUTOINCREMENT, geom {geometry_type.upper()}{", " + cols if cols else ""})')
        names = list(fields)
        self.db.executemany(f'INSERT INTO "{table}" (geom{"".join(", " + chr(34) + n + chr(34) for n in names)}) VALUES (?{", ?" * len(names)})',
                            [(blob(g), *((a or {}).get(n) for n in names)) for g, a in rows])
        b = _bounds(g for g, _ in rows)
        self.db.execute("INSERT INTO gpkg_contents (table_name, data_type, identifier, description, min_x, min_y, max_x, max_y, srs_id) "
                        "VALUES (?, 'features', ?, ?, ?, ?, ?, ?, ?)", (table, table, description, *(b or (None,) * 4), WGS84))
        self.db.execute("INSERT INTO gpkg_geometry_columns VALUES (?, 'geom', ?, ?, 0, 0)", (table, geometry_type.upper(), WGS84))
        for col, cname in (constraints or {}).items():
            self.db.execute("INSERT INTO gpkg_data_columns (table_name, column_name, name, constraint_name) VALUES (?, ?, ?, ?)", (table, col, col, cname))

    def attributes(self, table: str, fields: dict[str, str], rows: list[dict[str, Any]], description: str = "") -> None:
        """A plain (non-spatial) table."""
        self.db.execute(f'CREATE TABLE "{table}" (fid INTEGER PRIMARY KEY AUTOINCREMENT, {", ".join(f"{chr(34)}{k}{chr(34)} {v}" for k, v in fields.items())})')
        names = list(fields)
        self.db.executemany(f'INSERT INTO "{table}" ({", ".join(chr(34) + n + chr(34) for n in names)}) VALUES ({", ".join("?" * len(names))})',
                            [tuple(r.get(n) for n in names) for r in rows])
        self.db.execute("INSERT INTO gpkg_contents (table_name, data_type, identifier, description) VALUES (?, 'attributes', ?, ?)",
                        (table, table, description))
