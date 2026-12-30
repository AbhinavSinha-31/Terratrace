// Isolate warm-up. A Worker isolate's first invocation runs every function unoptimised and compiles it on first call
// (V8 compiles lazily), which costs 2–4× the steady-state CPU of a step. The Worker calls warmup() once at module
// top level — isolate STARTUP, governed by Workers' separate 1 s startup limit — so the first real step finds the code
// compiled and its type feedback collected.
//
// What runs: one complete staged analysis driven by the input and Earth Engine outcomes of synthetic parity case 02
// (warmup_input.json, written by scripts/make_warmup.mjs) — every code path a job's steps take: request assembly,
// post-processing, events, the result, JSON round trips. Its result is DISCARDED: never stored, returned or shown.
// Nothing is sent anywhere. It then builds one map-layer body of each kind (layers.js mapRequestWire, as a Queue layer
// step does), also discarded, so the first layer build on an isolate is warm too. (Whether Cloudflare bills startup CPU to the first request is not documented; see README.)
import { advance, begin } from "./forest/pipeline.js";
import { mapRequestWire } from "./forest/layers.js";
import driver from "./warmup_input.json" with { type: "json" };

/** Runs the warm-up; returns its duration in ms where a clock is available (0 inside a Worker, whose clock is frozen). */
export function warmup() {
  const t0 = typeof performance !== "undefined" ? performance.now() : 0;
  const rt = (x) => JSON.parse(JSON.stringify(x));
  let step = begin(rt({ ...driver.input, splitBuild: true, compsPerStep: 3 }));
  let k = 0;
  for (let guard = 0; guard < 500 && !step.result; guard++) {
    if (step.request) {
      if (k >= driver.outcomes.length) break;
      step = advance(rt(step.state), driver.outcomes[k++]);
    } else {
      step = advance(rt(step.state), null);
    }
  }
  if (step.result) JSON.stringify(step.result);
  const g = driver.input.geometry, c = driver.input.comparisonYear, b = driver.input.baselineYear;
  for (const [kind, year, baseline] of [["imagery", c, null], ["forest", c, null], ["change", c, b], ["ndvi_change", c, b], ["imagery", 1990, null]]) mapRequestWire(g, kind, year, baseline);
  return typeof performance !== "undefined" ? performance.now() - t0 : 0;
}
