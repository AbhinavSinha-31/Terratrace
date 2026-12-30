// Compare two analysis envelopes (e.g. the Python backend's and the Worker's for the same area and window).
//
// Every field must be identical, with two documented exceptions:
//   * timestamps of the run (generated_at, computed_at): ignored;
//   * clear_obs_median / dw_obs_median: Earth Engine's ee.Reducer.median() is approximate (an adaptive histogram) and
//     its answer for the SAME pixels changes with the request it is part of and over time. Measured 2026-12-30 on the
//     Nagarhole rectangle: Python's exact request bytes, sent twice, gave clear_2023 = 37.388 both times, while the
//     per-year request of the same band gave 38.000 and the Python run an hour earlier rounded to 38. The Worker sends
//     Python's request byte for byte (forest-js parity cases 16–18), so these fields may differ by at most 1 —
//     provided the imagery_status they feed (cloud_limited below 8) is identical. They never enter a forest figure or
//     the quality gate (science.assess_year uses coverage and seasonal coverage only).
// usage: node scripts/envelope_parity.mjs <reference.json> <candidate.json>   → exit 0 when equivalent
import { readFileSync } from "node:fs";

const TIMESTAMPS = new Set(["generated_at", "computed_at"]);
const APPROX_MEDIANS = new Set(["clear_obs_median", "dw_obs_median"]);

export function compareEnvelopes(a, b) {
  const exact = [], approx = [];
  const walk = (x, y, path) => {
    const last = path.split(".").at(-1);
    if (TIMESTAMPS.has(last)) return;
    if (APPROX_MEDIANS.has(last) && typeof x === "number" && typeof y === "number") {
      if (x !== y) (Math.abs(x - y) <= 1 ? approx : exact).push({ path, reference: x, candidate: y });
      return;
    }
    const tx = Array.isArray(x) ? "array" : x === null ? "null" : typeof x, ty = Array.isArray(y) ? "array" : y === null ? "null" : typeof y;
    if (tx !== ty) { exact.push({ path, reference: x, candidate: y }); return; }
    if (tx === "array" || tx === "object") {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], tx === "array" ? `${path}[${k}]` : `${path}.${k}`);
      return;
    }
    if (!Object.is(x, y)) exact.push({ path, reference: x, candidate: y });
  };
  walk(a, b, "$");
  return { equivalent: exact.length === 0, exact, approxMedians: approx };
}

if (process.argv[1]?.endsWith("envelope_parity.mjs")) {
  const [ref, cand] = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, "utf8")));
  const r = compareEnvelopes(ref, cand);
  console.log(JSON.stringify({ equivalent: r.equivalent, exactDifferences: r.exact.length, approxMedianDifferences: r.approxMedians.length }));
  for (const d of r.exact.slice(0, 40)) console.log("DIFF  ", d.path, JSON.stringify(d.reference), "→", JSON.stringify(d.candidate));
  for (const d of r.approxMedians) console.log("median", d.path, d.reference, "→", d.candidate, "(Earth Engine approximate median, ±1 allowed)");
  process.exit(r.equivalent ? 0 : 1);
}
