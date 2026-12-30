// Offline unit tests (no network): error classification and expression building. Run: node tests/unit.mjs
import assert from "node:assert/strict";
import { classify } from "../src/ee.js";
import { call, expression, imageLoad, polygon } from "../src/expr.js";

let n = 0; const t = (name, fn) => { fn(); n++; console.log("PASS ", name); };
const H = (o = {}) => new Headers(o);
t("429 → ee_rate_limited with Retry-After", () => { const e = classify(429, { error: { message: "Too many requests" } }, H({ "retry-after": "30" })); assert.equal(e.code, "ee_rate_limited"); assert.equal(e.retryAfterS, 30); assert.equal(e.status, 429); });
t("quota text on 400 → ee_rate_limited", () => assert.equal(classify(400, { error: { message: "Earth Engine quota exceeded" } }).code, "ee_rate_limited"));
t("memory limit → earth_engine_memory_limit", () => assert.equal(classify(400, { error: { message: "User memory limit exceeded." } }).code, "earth_engine_memory_limit"));
t("computation timeout → ee_computation_timeout", () => assert.equal(classify(400, { error: { message: "Computation timed out." } }).code, "ee_computation_timeout"));
t("401 → ee_unauthenticated", () => assert.equal(classify(401, {}).code, "ee_unauthenticated"));
t("403 → ee_permission_denied", () => assert.equal(classify(403, {}).code, "ee_permission_denied"));
t("503 → ee_unavailable", () => assert.equal(classify(503, {}).code, "ee_unavailable"));
t("other 400 keeps a short message", () => { const e = classify(400, { error: { message: "x".repeat(500) } }); assert.equal(e.code, "ee_invalid_request"); assert.ok(e.message.length < 260); });
t("builder matches the Python serializer (SRTM reduceRegion, values only)", () => {
  const e = expression(call("Image.reduceRegion", { image: imageLoad("USGS/SRTMGL1_003"), reducer: call("Reducer.mean"), geometry: polygon([[76.45, 11.09], [76.49, 11.09], [76.49, 11.13], [76.45, 11.13], [76.45, 11.09]]), scale: 30, maxPixels: 1e9 }));
  const a = e.values["0"].functionInvocationValue;
  assert.equal(a.functionName, "Image.reduceRegion");
  assert.deepEqual(a.arguments.image, { functionInvocationValue: { functionName: "Image.load", arguments: { id: { constantValue: "USGS/SRTMGL1_003" } } } });
  assert.deepEqual(a.arguments.reducer, { functionInvocationValue: { functionName: "Reducer.mean", arguments: {} } });
  assert.deepEqual(a.arguments.scale, { constantValue: 30 });
});
console.log(`\n${n} unit tests passed`);
