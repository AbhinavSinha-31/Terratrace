// Port of backend/app/services/geometry.py validate_aoi (AOI validation and geodesic measurement).
import { pyRound, pyFixed, pyFixedComma, pySum } from "../py.js";

const EARTH_RADIUS_M = 6378137.0;
const DEG = Math.PI / 180.0; // CPython math.radians: x * (pi / 180)

export class AoiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function ringArea(ring) {
  const n = ring.length;
  if (n < 3) return 0.0;
  let total = 0.0;
  for (let i = 0; i < n; i++) {
    const lon1 = ring[i][0];
    const lat2 = ring[(i + 1) % n][1];
    const lon3 = ring[(i + 2) % n][0];
    total += (lon3 * DEG - lon1 * DEG) * Math.sin(lat2 * DEG);
  }
  return Math.abs(total * EARTH_RADIUS_M * EARTH_RADIUS_M / 2.0);
}

function polygons(geometry) {
  const t = geometry?.type;
  const c = geometry?.coordinates;
  if (t === "Polygon") return [c];
  if (t === "MultiPolygon") return [...c];
  if (t === "Feature") return polygons(geometry.geometry || {});
  throw new AoiError("unsupported_geometry", "Select an area (rectangle or polygon) — points and lines cannot be analysed.");
}

/** Python `f"{x:g}"` for the small positive limits used in messages. */
function pyG(x) {
  if (Number.isInteger(x)) return String(x);
  return String(Number(x.toPrecision(6)));
}

/**
 * validate_aoi(geometry, enforce_limits=…) → { geometry, area_m2, area_ha, area_km2, bbox, centroid }.
 * `limits` = { minKm2, maxKm2 } (backend settings) when enforceLimits is true.
 */
export function validateAoi(geometry, { enforceLimits = true, limits = null } = {}) {
  if (geometry === null || typeof geometry !== "object" || Array.isArray(geometry)) throw new AoiError("invalid_geometry", "The selected area is not valid GeoJSON.");
  if (geometry.type === "Feature") geometry = geometry.geometry || {};
  let polys;
  try { polys = polygons(geometry); } catch (e) { if (e instanceof AoiError) throw e; throw new AoiError("invalid_geometry", "The selected area is not valid GeoJSON."); }
  if (!Array.isArray(polys)) throw new AoiError("invalid_geometry", "The selected area is not valid GeoJSON.");

  const clean = [];
  const lons = [];
  const lats = [];
  let area = 0.0;
  for (const poly of polys) {
    if (!Array.isArray(poly) || !poly.length) throw new AoiError("invalid_geometry", "The polygon has no coordinates.");
    const rings = [];
    poly.forEach((ring, ri) => {
      const pts = [];
      for (const p of ring) {
        if (!Array.isArray(p) || p.length < 2) throw new AoiError("invalid_coordinates", "The polygon contains malformed coordinates.");
        const lon = Number(p[0]);
        const lat = Number(p[1]);
        if (!(Number.isFinite(lon) && Number.isFinite(lat)) || !(-180 <= lon && lon <= 180) || !(-85 <= lat && lat <= 85)) {
          throw new AoiError("invalid_coordinates", "Coordinates must be within longitude −180…180 and latitude −85…85.");
        }
        pts.push([pyRound(lon, 6), pyRound(lat, 6)]);
      }
      if (pts.length && (pts[0][0] !== pts[pts.length - 1][0] || pts[0][1] !== pts[pts.length - 1][1])) pts.push(pts[0]);
      if (pts.length < 4) throw new AoiError("invalid_geometry", "A polygon needs at least three distinct corners.");
      rings.push(pts);
      const a = ringArea(pts.slice(0, -1));
      area += ri === 0 ? a : -a;
      if (ri === 0) { for (const q of pts) { lons.push(q[0]); lats.push(q[1]); } }
    });
    clean.push(rings);
  }

  if (Math.max(...lons) - Math.min(...lons) > 180) throw new AoiError("antimeridian", "Areas crossing the antimeridian are not supported in the prototype.");
  const areaKm2 = area / 1e6;
  if (enforceLimits && limits) {
    if (areaKm2 < limits.minKm2) throw new AoiError("aoi_too_small", `The selected area is ${pyFixed(areaKm2, 2)} km². Please select at least ${pyG(limits.minKm2)} km².`);
    if (areaKm2 > limits.maxKm2) {
      throw new AoiError("aoi_too_large", `The selected area is ${pyFixedComma(areaKm2, 0)} km². Please select a smaller area for analysis (up to ${pyFixedComma(limits.maxKm2, 0)} km²).`);
    }
  }
  const geom = clean.length === 1 ? { type: "Polygon", coordinates: clean[0] } : { type: "MultiPolygon", coordinates: clean };
  const bbox = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  const outer = clean[0][0].slice(0, -1);
  const sx = pySum(outer.map((p) => p[0])); // Python sum(): compensated
  const sy = pySum(outer.map((p) => p[1]));
  const centroid = [pyRound(sx / outer.length, 5), pyRound(sy / outer.length, 5)];
  return { geometry: geom, area_m2: area, area_ha: area / 1e4, area_km2: area / 1e6, bbox, centroid };
}
