// validate_aoi parity: rounding, ring closing, bbox, centroid, geodesic area (math.sin vs Math.sin).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, d, ulps } from "./helpers.mjs";
import { validateAoi, AoiError } from "../src/forest/geometry.js";

const geoms = fixture("py_geometry.json");

// The area is a sum of (Δlon · sin lat) terms with heavy cancellation, so a 1-ulp difference between CPython's libm
// sin and V8's fdlibm sin can move the last bits of the result. Measured as relative error, not as bit identity.
test("400 random polygons: geometry, bbox and centroid identical; area relative error < 1e-12", () => {
  let exact = 0;
  let worst = 0;
  let worstRel = 0;
  for (const g of geoms) {
    const a = validateAoi(g.in, { enforceLimits: false });
    assert.deepEqual(a.geometry, g.geometry);
    assert.deepEqual(a.bbox, g.bbox);
    assert.deepEqual(a.centroid, g.centroid);
    const u = ulps(a.area_m2, d(g.area_m2));
    if (u === 0) exact++;
    worst = Math.max(worst, u);
    worstRel = Math.max(worstRel, Math.abs(a.area_m2 - d(g.area_m2)) / d(g.area_m2));
    // What users see: area_ha / km² as Python rounds and formats them.
    assert.equal((a.area_m2 / 1e4).toFixed(1), (d(g.area_m2) / 1e4).toFixed(1));
  }
  console.log(`# area_m2: ${exact}/${geoms.length} bit-identical, worst ${worst} ulp, worst relative ${worstRel.toExponential(2)}`);
  assert.ok(worstRel < 1e-12, `relative ${worstRel}`);
});

test("rejects points and malformed input with the Python error codes", () => {
  assert.throws(() => validateAoi({ type: "Point", coordinates: [1, 2] }), (e) => e instanceof AoiError && e.code === "unsupported_geometry");
  assert.throws(() => validateAoi(null), (e) => e instanceof AoiError && e.code === "invalid_geometry");
  assert.throws(() => validateAoi({ type: "Polygon", coordinates: [[[1], [2, 3], [3, 4]]] }, { enforceLimits: false }),
    (e) => e instanceof AoiError && e.code === "invalid_coordinates");
});
