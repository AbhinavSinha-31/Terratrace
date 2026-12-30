// Port of EarthEngineProvider.analyze() (provider.py) for Cloudflare Workers, as RESUMABLE STEPS.
//
// Python runs analyze() as one blocking call with up to 4 Earth Engine requests (more in the memory fallback). A
// Worker cannot block on 30–180 s requests within 10 ms of CPU, so the same algorithm is cut at every Earth Engine
// request: each step takes JSON state + one Earth Engine response and returns JSON state + the next request (or the
// final result). Steps are pure (no I/O, no clock): the Queue consumer persists `state`, sends `request.expression`
// to value:compute and feeds the response to `advance`. The order of requests, every Expression and every rule are
// those of the Python implementation (parity/ checks them).
import { encodeExpression, packScope, resumeScope, addUses, singleFromUses, numberExpression, emitValues, STAGED_PREFIX, STAGED_SUFFIX, Encodable, REF } from "../ee/serializer.js";
import { Computed, Dictionary, Image, ImageRef } from "../ee/graph.js";
import { pyDumps } from "../ee/pyjson.js";
import { get, num, pad2, pyFixed, pyInt, pyMod, pyRound, pyRoundInt, pySlice, pySum } from "../py.js";
import { validateAoi } from "./geometry.js";
import * as g from "./graphs.js";
import * as sc from "./science.js";

export class AnalysisError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const MEMORY_LIMIT_MARKERS = ["memory limit exceeded"];
/** provider.is_memory_limit: the per-request memory limit (not a timeout, quota or network error). */
export const isMemoryLimit = (err) => MEMORY_LIMIT_MARKERS.some((m) => `${err?.name || "Error"}: ${err?.message || ""}`.toLowerCase().includes(m));

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** provider.split_available */
export function splitAvailable(years, sizes) {
  const available = [];
  const unavailable = [];
  for (const y of years) {
    const counts = get(sizes, String(y)) ?? {};
    const needed = sc.eraOf(y) === "historical" ? ["landsat"] : ["sentinel2", "dynamicWorld"];
    const empty = needed.filter((k) => !get(counts, k));
    if (!empty.length) { available.push(y); continue; }
    let reason;
    if (sc.eraOf(y) === "historical") {
      const [y0, y1] = sc.landsatWindow(y);
      reason = `No Landsat Collection 2 scenes over this area for ${y0}–${y1 - 1}.`;
    } else {
      const names = { sentinel2: "Sentinel-2 SR (with Cloud Score+)", dynamicWorld: "Dynamic World" };
      reason = `No ${empty.map((k) => names[k]).join(" or ")} scenes over this area in ${y}.`;
    }
    const sources = {};
    for (const k of needed) sources[k] = get(counts, k);
    unavailable.push({ year: y, sources, reason });
  }
  return [available, unavailable];
}

/** provider.link_transitions — mutates rows, returns the analysable years. */
export function linkTransitions(rows) {
  const ok = rows.filter((r) => r.passes_quality).map((r) => r.year);
  for (const r of rows) {
    r.previous_year = null;
    if (r.passes_quality) {
      const prev = ok.filter((y) => y < r.year && sc.eraOf(y) === r.era);
      r.previous_year = prev.length ? prev[prev.length - 1] : null;
    }
  }
  return ok;
}

/** provider.choose_windows → [event window | null, historical pair | null] */
export function chooseWindows(rows, baselineYear, comparisonYear) {
  const ok = rows.filter((r) => r.passes_quality).map((r) => r.year);
  const modern = ok.filter((y) => sc.eraOf(y) === "modern" && baselineYear <= y && y <= comparisonYear);
  const hist = ok.filter((y) => sc.eraOf(y) === "historical");
  return [modern.length >= 2 ? [modern[0], modern[modern.length - 1]] : null, hist.length >= 2 ? [hist[0], hist[hist.length - 1]] : null];
}

/** provider.apply_statistics — fills measured statistics into analysable rows; missing stays null, never 0. */
export function applyStatistics(rows, sums, means) {
  const rnd = (v, n = 1) => (v === null ? null : pyRound(v, n));
  for (const r of rows) {
    if (!r.passes_quality) continue;
    const y = r.year;
    const fHa = num(get(sums, `forest_${y}`));
    r.forest_ha = rnd(fHa);
    r.forest_pct = fHa === null || !get(r, "valid_ha") ? null : pyRound(fHa / r.valid_ha * 100, 2);
    const tc = num(get(sums, `ctree_${y}`));
    const nc = num(get(sums, `cndvi_${y}`));
    const valid = get(r, "valid_ha");
    r.forest_components = tc === null || nc === null || !valid ? null : { tree_prob: pyRound(tc / valid * 100, 2), leafon_ndvi: pyRound(nc / valid * 100, 2) };
    r.mean_ndvi = rnd(num(get(means, `ndvi_${y}`)), 3);
    r.mean_nbr = rnd(num(get(means, `nbr_${y}`)), 3);
    if (r.previous_year !== null) {
      const [loss, gain, cmp] = ["loss", "gain", "cmp"].map((k) => num(get(sums, `${k}_${y}`)));
      r.loss_ha = rnd(loss);
      r.gain_ha = rnd(gain);
      r.compared_ha = rnd(cmp);
      r.net_change_ha = loss === null || gain === null ? null : pyRound(gain - loss, 1);
    }
  }
  const byYear = new Map(rows.map((r) => [r.year, r]));
  for (const r of rows) {
    const prev = r.passes_quality ? byYear.get(get(r, "previous_year")) ?? null : null;
    const a = prev ? get(prev, "forest_components") : null;
    const b = get(r, "forest_components");
    if (!a || !b) r.forest_components_change_pts = null;
    else {
      const out = {};
      for (const k of Object.keys(b)) out[k] = pyRound(b[k] - a[k], 2);
      r.forest_components_change_pts = out;
    }
  }
}

// ------------------------------------------------------------------------------------------------- step machine
//
// Every Earth Engine request is described by a BUILDER (kind + plain arguments), so it can be rebuilt in any step.
// One-pass mode builds, encodes and writes it at once. Staged mode (input.splitBuild — the Worker) assembles it over
// CPU-only steps so no single invocation does more than a bounded amount of work, whatever the window length:
//   discover — the builder runs with placeholder composites to list the PARTS the request needs (graphs.js
//              Context.buildPart: composites, scene-count collections, per-year band lists);
//   parts    — parts are encoded into a serializer scope carried in the state in compact form, with reference counts
//              kept as values are added (serializer.addUses);
//   root     — the rest of the graph, with each part replaced by a reference to its encoded value;
//   number   — the optimizer's traversal, naming the values that stay referenced (serializer.numberExpression);
//   emit     — the request text, returned as `wirePart`s the driver stores and joins (joinWire), never in the state.
// Each step does as many of these as fit its budget of `compsPerStep` COST UNITS (≈ 0.5 ms of warm CPU each; one
// Sentinel-2 composite = 3), and always at least one. The bytes sent are identical to the one-pass request (parity).
const BUILDERS = {
  sizes: (ctx, a) => g.sourceSizes(ctx.geom, a.years, (key, build) => ctx.part(key, build)),
  merged: (ctx, a) => mergedGraph(ctx, a.years, a.baselineYear, a.comparisonYear),
  coverage: (ctx, a) => new Map(g.coverageGroups(ctx, a.years)).get(a.key),
  missing: (ctx, a) => g.missingTransitionsRequest(ctx, a.missing),
  stats: (ctx, a) => new Map(g.statisticsGroups(ctx, a.rows, a.window, a.histPair)).get(a.key),
  events: (ctx, a) => g.eventsRequest(ctx, a.b, a.c, a.next),
};
const COST = { discover: 1, root: 1, sizes: 0.5, band: 0.25, compModern: 3, compHistorical: 2, numberPerValue: 1 / 500, emitBytes: 16 * 1024 };
const partCost = (key) => (key.startsWith("comp:") ? (sc.eraOf(Number(key.slice(5))) === "modern" ? COST.compModern : COST.compHistorical)
  : key.startsWith("sizes:") ? COST.sizes : COST.band);
const isLeafPart = (key) => key.startsWith("comp:") || key.startsWith("sizes:");

/** The request body text of a staged request from its emitted parts: pyDumps(expression). */
export const joinWire = (parts) => STAGED_PREFIX + parts.join(", ") + STAGED_SUFFIX;

function request(state, label, kind, args) {
  if (!state.split) {
    const expression = encodeExpression(BUILDERS[kind](new g.Context(state.aoi.geometry), args));
    return { state, request: { label, expression, wire: pyDumps(expression) }, result: null };
  }
  state.asm = { label, kind, args, stage: "discover", pending: [], done: {}, scope: [], uses: [] };
  return local(state, `assemble ${kind}`);
}
/** A CPU-only step (no Earth Engine call): the driver calls advance(state, null) next, e.g. in a new Queue invocation. */
const local = (state, label, wirePart = undefined) => ({ state, request: null, result: null, local: label, ...(wirePart ? { wirePart } : {}) });
const done = (state, result) => ({ state: { ...state, phase: "done" }, request: null, result });

const PENDING = Symbol("pendingPart");
const PART = Symbol("part");
class PendingImage extends Image { constructor(key) { super(null, null, null); this[PENDING] = key; } }
class PartRef extends Encodable { constructor(name) { super(); this[REF] = name; } }
const placeholder = (key) => (key.startsWith("comp:") ? new PendingImage(key) : { [PENDING]: key });
/** Encoded part → graph stand-in: a band list becomes a list of references, a composite an Image reference. */
const partRef = (key, name) => (Array.isArray(name) ? name.map((n) => new ImageRef(n))
  : key.startsWith("sizes:") ? new PartRef(name) : new ImageRef(name));

/** Parts reachable from a graph built by the discovery hook: leaf placeholders and marked band parts. */
function reachableParts(root) {
  const out = new Set();
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const o = stack.pop();
    if (o === null || typeof o !== "object" || seen.has(o)) continue;
    seen.add(o);
    if (o[PENDING] !== undefined) { out.add(o[PENDING]); continue; }
    if (o[PART] !== undefined) out.add(o[PART]);
    if (Array.isArray(o)) stack.push(...o);
    else if (o instanceof Computed) { if (o.args) for (const k in o.args) stack.push(o.args[k]); }
    else if (o instanceof Dictionary) stack.push(o.dict);
    else if (Object.getPrototypeOf(o) === Object.prototype) for (const k in o) stack.push(o[k]);
  }
  // Leaf parts (composites, collections) first: band parts are built on references to them.
  return [...out].sort((x, y) => (isLeafPart(y) - isLeafPart(x)) || (x < y ? -1 : x > y ? 1 : 0));
}

/** CPU-only step(s) of a staged request build (see above), within one step's budget. */
function assemble(s) {
  const a = s.asm;
  const budget = s.split.compsPerStep;
  let used = 0;
  let ser = null;            // serializer resumed for this step, packed back before numbering / at the end
  let wirePart;
  const fits = (cost) => used === 0 || used + cost <= budget + 1e-9;
  const pack = () => {
    if (!ser) return;
    const before = a.scope.length;
    a.scope = packScope(ser);
    a.uses = addUses(a.uses, a.scope, before);
    ser = null;
  };
  const refHook = (target) => (key, build) => (key === target ? build() : a.done[key] !== undefined ? partRef(key, a.done[key]) : placeholder(key));
  for (;;) {
    if (a.stage === "discover") {
      if (!fits(COST.discover)) break;
      const ctx = new g.Context(s.aoi.geometry, (key, build) => {
        if (isLeafPart(key)) return placeholder(key);
        const v = build();                                    // band lists are cheap on placeholder composites
        for (const img of Array.isArray(v) ? v : [v]) img[PART] = key;
        if (Array.isArray(v)) v[PART] = key;                  // an empty list still names its part
        return v;
      });
      a.pending = reachableParts(BUILDERS[a.kind](ctx, a.args));
      a.stage = "parts";
      used += COST.discover;
    } else if (a.stage === "parts") {
      if (!a.pending.length) { a.stage = "root"; continue; }
      const key = a.pending[0];
      if (!fits(partCost(key))) break;
      ser = ser || resumeScope(a.scope);
      const ctx = new g.Context(s.aoi.geometry, refHook(key));
      const v = ctx.buildPart(key);
      a.done = { ...a.done, [key]: Array.isArray(v) ? v.map((x) => ser.encode(x)) : ser.encode(v) };
      a.pending = a.pending.slice(1);
      used += partCost(key);
    } else if (a.stage === "root") {
      if (!fits(COST.root)) break;
      ser = ser || resumeScope(a.scope);
      // A band part not discovered is either an empty list (no bands that year) or one the builder makes but does not
      // return (e.g. another year's fallback group): built on placeholder composites, it is never encoded.
      const ctx = new g.Context(s.aoi.geometry, (key, build) => (a.done[key] !== undefined ? partRef(key, a.done[key])
        : isLeafPart(key) ? placeholder(key) : build()));
      a.root = ser.encode(BUILDERS[a.kind](ctx, a.args));
      pack();
      a.stage = "number";
      used += COST.root;
    } else if (a.stage === "number") {
      const cost = a.scope.length * COST.numberPerValue;
      if (!fits(cost)) break;
      a.single = singleFromUses(a.uses, a.root);
      a.numbering = numberExpression(a.root, a.scope, a.single);
      a.pos = 0;
      a.stage = "emit";
      used += cost;
    } else {
      if (used > 0 && budget - used < 1) break;
      const units = used > 0 ? budget - used : budget;
      const { text, next } = emitValues(a.scope, a.single, a.numbering, a.pos, Math.max(1, units) * COST.emitBytes, pyDumps);
      a.pos = next;
      wirePart = text;
      if (next === a.numbering.order.length) {
        delete s.asm;
        return { state: s, request: { label: a.label, wireParts: true }, result: null, wirePart };
      }
      break;
    }
  }
  pack();
  const what = a.stage === "parts" ? `parts ${a.pending.slice(0, 3).join(", ")}${a.pending.length > 3 ? " …" : ""}`
    : a.stage === "emit" ? `emit ${a.pos}/${a.numbering.order.length}` : a.stage;
  return local(s, `assemble ${a.kind}: ${what}`, wirePart);
}

function checkDeadline(state, stage, nowMs) {
  if (state.input.deadlineMs != null && nowMs != null && nowMs > state.input.deadlineMs) {
    throw new AnalysisError("analysis_timeout", `deadline passed before ${stage}`);
  }
}

/**
 * Step 0. input = { geometry (GeoJSON as drawn), analysisId, name, baselineYear, comparisonYear,
 *                   scope ("window" | "history" | "all"), today ("YYYY-MM-DD"), deadlineMs?,
 *                   splitBuild?, compsPerStep? (staged request build: cost units per CPU-only step, default 3) }
 */
export function begin(input) {
  const aoi = validateAoi(input.geometry, { enforceLimits: false });
  const latest = Math.min(Number(input.today.slice(0, 4)) - 1, 2030);
  const allYears = [...sc.HIST_YEARS];
  for (let y = sc.MODERN_FIRST_YEAR; y <= latest; y++) allYears.push(y);
  const { baselineYear: b, comparisonYear: c } = input;
  let candidateYears;
  const scope = input.scope || "window";
  if (scope === "window") {
    const nxt = allYears.filter((y) => y > c && sc.eraOf(y) === "modern").slice(0, 1);
    candidateYears = [...allYears.filter((y) => b <= y && y <= c), ...nxt];
  } else if (scope === "history") {
    candidateYears = allYears.filter((y) => !(b <= y && y <= c));
  } else {
    candidateYears = allYears;
  }
  const split = input.splitBuild ? { compsPerStep: input.compsPerStep ?? 3 } : null;
  const state = { phase: "sizes", input: { ...input, scope }, aoi, latest, candidateYears, stages: ["preparing_imagery"], split };
  return request(state, "scene_metadata [getInfo #1]", "sizes", { years: candidateYears });
}

/**
 * Feed one Earth Engine outcome: { ok: true, value } or { ok: false, error: { code, message } } — or null after a
 * CPU-only step (`local`). Returns { state, request | null, result | null, local?, wirePart? }: a `wirePart` must be
 * appended to the request body being assembled; a request with `wireParts: true` is sent as joinWire(all parts).
 */
export function advance(state, outcome, nowMs = null) {
  // Pure: the caller's state is never mutated. The staged-build scope (the largest member) is shared instead of
  // deep-copied — it is only ever replaced, never modified in place.
  const { asm, ...rest } = state;
  const s = structuredClone(rest);
  if (asm) {
    s.asm = { ...asm };
    if (outcome !== null && outcome !== undefined) throw new Error("advance(): a request is being assembled; this step takes no Earth Engine outcome");
    return assemble(s);
  }
  const ctx = new g.Context(s.aoi.geometry);
  if (!outcome.ok && !(s.phase === "merged" && isMemoryLimit(outcome.error))) {
    throw new AnalysisError(outcome.error?.code || "earth_engine_error", outcome.error?.message || "Earth Engine request failed");
  }
  switch (s.phase) {
    case "sizes": return onSizes(s, ctx, outcome.value, nowMs);
    case "merged": return outcome.ok ? onMerged(s, ctx, outcome.value, nowMs) : startCoverageFallback(s, ctx, nowMs);
    case "coverage_fallback": return onCoverageGroup(s, ctx, outcome.value, nowMs);
    case "missing": Object.assign(s.S0, outcome.value); return afterStage2(s, ctx, { sums: s.S0, means: s.mergedMeans }, nowMs);
    case "stats_fallback": return onStatsGroup(s, ctx, outcome.value, nowMs);
    case "events": return onEvents(s, ctx, outcome.value);
    default: throw new Error(`advance() in phase ${s.phase}`);
  }
}

function onSizes(s, ctx, counts, nowMs) {
  s.sourceCounts = counts;
  [s.years, s.unavailableYears] = splitAvailable(s.candidateYears, counts);
  return sendMerged(s, ctx, nowMs);
}

/** Merged path (EE_PARALLEL_REQUESTS = 1): coverage, medians and the forest statistics in ONE request. */
function mergedGraph(ctx, years, baselineYear, comparisonYear) {
  const specRows = years.map((y) => ({ year: y, era: sc.eraOf(y), passes_quality: true }));
  linkTransitions(specRows);
  const specBands = [];
  for (const r of specRows) {
    specBands.push(ctx.forestBand(r.year), ...ctx.componentBands(r.year));
    if (r.previous_year !== null) specBands.push(...ctx.pairBands(r.previous_year, r.year, `${r.previous_year}_${r.year}`));
  }
  const specPairs = new Set(specRows.filter((r) => r.previous_year !== null).map((r) => `${r.previous_year},${r.year}`));
  for (const pr of chooseWindows(specRows, baselineYear, comparisonYear)) {
    if (pr && !specPairs.has(`${pr[0]},${pr[1]}`)) {
      specBands.push(...ctx.pairBands(pr[0], pr[1], `${pr[0]}_${pr[1]}`));
      specPairs.add(`${pr[0]},${pr[1]}`);
    }
  }
  return g.mergedRequest(ctx, years, specBands, years.map((y) => ctx.meansImage(y)));
}

function sendMerged(s, ctx, nowMs) {
  checkDeadline(s, "coverage", nowMs);
  s.stages.push("measuring_coverage");
  s.phase = "merged";
  return request(s, "coverage+observation_medians+forest_stats+transitions+means [getInfo #2, 1 request]", "merged",
    { years: s.years, baselineYear: s.input.baselineYear, comparisonYear: s.input.comparisonYear });
}

function onMerged(s, ctx, spec, nowMs) {
  s.merged = true;
  s.spec = spec;
  return afterStage1(s, ctx, { cov: spec.sums, med: spec.med }, nowMs);
}

function startCoverageFallback(s, ctx, nowMs) {
  // Exactly ONE fallback: the same bands, reducers, scale, geometry and tile scale, one request per year, in order.
  s.merged = false;
  s.memoryFallback = true;
  checkDeadline(s, "per-year memory fallback", nowMs);
  s.groupKeys = g.coverageGroups(ctx, s.years).map(([k]) => k);
  s.groupIndex = 0;
  s.groupOut = {};
  s.phase = "coverage_fallback";
  return nextCoverageGroup(s, ctx, nowMs);
}

function nextCoverageGroup(s, ctx, nowMs) {
  const key = s.groupKeys[s.groupIndex];
  checkDeadline(s, `coverage ${key}`, nowMs);
  return request(s, `coverage+observation_medians [getInfo #2, ${s.years.length + 1} sequential (memory fallback) requests] ${key}`, "coverage", { years: s.years, key });
}

function onCoverageGroup(s, ctx, value, nowMs) {
  s.groupOut[s.groupKeys[s.groupIndex]] = value;
  s.groupIndex += 1;
  if (s.groupIndex < s.groupKeys.length) return nextCoverageGroup(s, ctx, nowMs);
  const cov = { ...s.groupOut.aoi };
  const med = {};
  for (const k of s.groupKeys.slice(1)) { Object.assign(cov, s.groupOut[k].cov); Object.assign(med, s.groupOut[k].med); }
  delete s.groupOut;
  return afterStage1(s, ctx, { cov, med }, nowMs);
}

function afterStage1(s, ctx, stage1, nowMs) {
  const aoiPxHa = num(get(stage1.cov, "aoi"));
  const rows = [];
  for (const y of s.years) {
    const modern = sc.eraOf(y) === "modern";
    const validHa = num(get(stage1.cov, `valid_${y}`));
    const coverage = validHa !== null && aoiPxHa ? validHa / aoiPxHa : null;
    const clearMed = num(get(stage1.med, `clear_${y}`));
    const dwMed = modern ? num(get(stage1.med, `dw_${y}`)) : null;
    let seasonal = null;
    if (modern) {
      const qHa = [1, 2, 3, 4].map((q) => num(get(stage1.cov, `season${q}_${y}`)));
      seasonal = qHa.map((v) => (v === null || !aoiPxHa ? null : v / aoiPxHa));
    }
    const [passes, reason] = sc.assessYear(y, clearMed, dwMed, coverage, seasonal, true);
    const sensor = sc.sensorFor(y);
    const clearInt = clearMed === null ? null : pyRoundInt(clearMed);
    rows.push({
      year: y, era: sc.eraOf(y), previous_year: null,
      passes_quality: passes, quality_reason: reason,
      scenes: get(s.sourceCounts, String(y)) ?? {},
      clear_obs_median: clearInt,
      dw_obs_median: dwMed === null ? null : pyRoundInt(dwMed),
      valid_ha: validHa === null ? null : pyRound(validHa, 1),
      coverage_pct: coverage === null ? null : pyRound(coverage * 100, 1),
      seasonal_coverage_pct: seasonal === null ? null : seasonal.map((v) => (v === null ? null : pyRound(v * 100, 1))),
      forest_ha: null, forest_pct: null, loss_ha: null, gain_ha: null, compared_ha: null, net_change_ha: null,
      mean_ndvi: null, mean_nbr: null,
      sensor: sensor.label, source: sensor.source, resolution_m: sensor.resolution_m, forest_method: sensor.forest_method,
      dw_available: sensor.dw_available, composite_window: sensor.composite || `${y} annual composite`,
      imagery_status: sc.imageryStatus(clearInt, passes),
      event_count: 0, loss_by_severity: { low: 0, moderate: 0, high: 0, critical: 0 }, loss_by_type: {},
    });
  }
  s.ok = linkTransitions(rows);
  [s.window, s.histPair] = chooseWindows(rows, s.input.baselineYear, s.input.comparisonYear);
  s.rows = rows;
  checkDeadline(s, "statistics", nowMs);
  if (!s.merged) s.stages.push("measuring_forest");

  if (s.merged) {
    const got = s.spec.sums;
    const S0 = {};
    const missing = [];
    const take = (a, b, tag) => {
      if (has(got, `loss_${a}_${b}`)) for (const k of ["loss", "gain", "cmp", "fb"]) S0[`${k}_${tag}`] = get(got, `${k}_${a}_${b}`);
      else missing.push([a, b, tag]);
    };
    for (const r of rows) {
      if (!r.passes_quality) continue;
      for (const k of ["forest", "ctree", "cndvi"]) S0[`${k}_${r.year}`] = get(got, `${k}_${r.year}`);
      if (r.previous_year !== null) take(r.previous_year, r.year, String(r.year));
    }
    for (const [tag, pr] of [["win", s.window], ["hist", s.histPair]]) if (pr) take(pr[0], pr[1], tag);
    s.S0 = S0;
    s.mergedMeans = {};
    for (const [k, v] of Object.entries(s.spec.means)) if (s.ok.includes(Number(k.split("_")[1]))) s.mergedMeans[k] = v;
    delete s.spec;
    if (missing.length) {
      s.stages.push("measuring_forest");
      s.phase = "missing";
      return request(s, `transitions skipping an unusable year [getInfo #3, ${missing.length} pair(s)]`, "missing", { missing });
    }
    return afterStage2(s, ctx, { sums: S0, means: s.mergedMeans }, nowMs);
  }
  // Memory fallback, statistics: identical bands/reducers, one request per analysable year (+ window / history pairs).
  s.groupKeys = g.statisticsGroups(ctx, rows, s.window, s.histPair).map(([k]) => k);
  s.groupIndex = 0;
  s.groupOut = {};
  s.phase = "stats_fallback";
  if (!s.groupKeys.length) return afterStage2(s, ctx, { sums: {}, means: {} }, nowMs);
  return nextStatsGroup(s, ctx, nowMs);
}

function nextStatsGroup(s, ctx, nowMs) {
  const key = s.groupKeys[s.groupIndex];
  checkDeadline(s, `statistics ${key}`, nowMs);
  return request(s, `forest_stats+transitions+means [getInfo #3, sequential per-year requests (memory fallback)] ${key}`, "stats", { rows: s.rows, window: s.window, histPair: s.histPair, key });
}

function onStatsGroup(s, ctx, value, nowMs) {
  s.groupOut[s.groupKeys[s.groupIndex]] = value;
  s.groupIndex += 1;
  if (s.groupIndex < s.groupKeys.length) return nextStatsGroup(s, ctx, nowMs);
  const sums = {};
  const means = {};
  for (const k of s.groupKeys) { Object.assign(sums, s.groupOut[k].sums); Object.assign(means, s.groupOut[k].means); }
  delete s.groupOut;
  return afterStage2(s, ctx, { sums, means }, nowMs);
}

const pairOf = (S, tag) => ({ loss: num(get(S, `loss_${tag}`)), gain: num(get(S, `gain_${tag}`)), compared: num(get(S, `cmp_${tag}`)), forest_b: num(get(S, `fb_${tag}`)) });

function quality(s, status, issues) {
  const byYear = new Map(s.rows.map((r) => [r.year, r]));
  const qYears = s.candidateYears.map((y) => {
    const r = byYear.get(y) ?? null;
    const u = s.unavailableYears.find((x) => x.year === y) ?? null;
    return {
      year: y, era: sc.eraOf(y), sensor: sc.sensorFor(y).label, scenes: get(s.sourceCounts, String(y)) ?? {},
      clear_obs_median: r ? r.clear_obs_median : null, dw_obs_median: r ? r.dw_obs_median : null,
      coverage_pct: r ? r.coverage_pct : null,
      seasonal_coverage_pct: r ? r.seasonal_coverage_pct : null,
      passes: Boolean(r && r.passes_quality),
      reason: r ? r.quality_reason : u ? u.reason : null,
    };
  });
  return {
    method_version: sc.METHOD_VERSION, status,
    requested_window: [s.input.baselineYear, s.input.comparisonYear],
    analyzable_window: s.window ? [...s.window] : null,
    years: qYears, issues, thresholds: sc.METHOD.thresholds,
    context_issues: sc.contextIssues(s.rows, s.aoi.area_ha, s.window),
  };
}

function afterStage2(s, ctx, stage2, nowMs) {
  s.S = stage2.sums;
  applyStatistics(s.rows, s.S, stage2.means);
  delete s.S0;
  delete s.mergedMeans;
  if (s.input.scope === "history") {
    return done(s, {
      status: "HISTORY", years: s.rows, periods: sc.classifyPeriods(s.rows, s.latest),
      history: sc.historyFor(s.rows, s.histPair ? pairOf(s.S, "hist") : null), quality_years: quality(s, "HISTORY", []).years,
    });
  }
  const kpis = s.window ? sc.kpisFor(s.rows, [], s.window[0], s.window[1], pairOf(s.S, "win")) : null;
  const [status, code, reason, issues] = sc.evaluate(s.rows, s.aoi.area_ha, s.window, kpis);
  if (status !== "READY") return done(s, { status, reasonCode: code, reason, quality: quality(s, status, issues) });
  const [, cYear] = s.window;
  s.nextOk = s.ok.find((y) => y > cYear && sc.eraOf(y) === "modern") ?? null;
  checkDeadline(s, "events", nowMs);
  s.stages.push("detecting_change");
  s.phase = "events";
  return request(s, "change_detection+vectorize+event_stats+persistence+hansen [getInfo #4]", "events", { b: s.window[0], c: cYear, next: s.nextOk });
}

/** provider._events post-processing: Earth Engine's FeatureCollection → TerraTrace change events. */
/** provider.py event centroid: [round(sum(lons) / len(lons), 5), round(sum(lats) / len(lats), 5)] — Python sum(), compensated. */
export const ringCentroid = (lons, lats) => [pyRound(pySum(lons) / lons.length, 5), pyRound(pySum(lats) / lats.length, 5)];

export function eventFeatures(data, analysisId, bYear, cYear) {
  const features = [];
  (data.features || []).forEach((f, i) => {
    const n = i + 1;
    const p = f.properties;
    const area = num(get(p, "area_ha"));
    if (area === null || area < sc.MMU_HA) return;
    const nb = get(p, "ndvi_b_mean"), na = get(p, "ndvi_a_mean");
    const bb = get(p, "nbr_b_mean"), ba = get(p, "nbr_a_mean");
    const tb = get(p, "tree_b_mean"), ta = get(p, "tree_a_mean");
    const mode = get(p, "label_a_mode");
    if ([nb, na, bb, ba, tb, ta, mode].some((v) => v === null)) return;
    const dn = na - nb, db = ba - bb, dt = ta - tb;
    const label = g.DW_LABELS[pyMod(pyInt(mode), g.DW_LABELS.length)];
    const fire = -db > 0.27 && -db > -dn * 1.3 && !["crops", "built", "bare"].includes(label);
    const persistence = get(p, "persist_mean") !== null ? pyRound(Number(p.persist_mean), 2) : null;
    const clear = get(p, "clear_a_min") === null ? null : pyInt(Number(p.clear_a_min));
    const reference = cYear <= g.HANSEN_LAST_YEAR && get(p, "ref_mean") !== null ? pyRound(Number(p.ref_mean), 2) : null;
    const sev = sc.severityOf(fire ? "fire" : "clearing", dn, db, 1.0, area);
    const ev = sc.evidenceOf(dn, db, dt, persistence, clear, reference);
    const geomJson = f.geometry;
    const ring = geomJson.type === "Polygon" ? geomJson.coordinates[0] : geomJson.coordinates[0][0];
    const lons = ring.map((q) => q[0]);
    const lats = ring.map((q) => q[1]);
    const eid = `TT-${pySlice(analysisId.slice(-4), 4).toUpperCase()}-${cYear}-${pad2(n)}`;
    features.push({
      type: "Feature", id: eid, geometry: geomJson,
      properties: {
        id: eid, aoi_id: analysisId,
        title: `${fire ? "Burn scar" : "Forest-cover change"} #${n}`,
        sector: pad2(n), change_type: fire ? "fire" : "clearing",
        change_label: fire ? "Burn scar (spectral heuristic)" : "Forest-cover change",
        year_from: bYear, year_to: cYear, composite_window: "Annual composites",
        area_ha: pyRound(area, 1), area_km2: pyRound(area / 100, 3), conversion_fraction: 1.0,
        centroid: ringCentroid(lons, lats),
        bbox: [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)],
        indices: {
          ndvi: { before: pyRound(nb, 3), after: pyRound(na, 3), change: pyRound(dn, 3) },
          nbr: { before: pyRound(bb, 3), after: pyRound(ba, 3), change: pyRound(db, 3) },
          tree_prob: { before: pyRound(tb, 3), after: pyRound(ta, 3), change: pyRound(dt, 3) },
        },
        land_cover: { before: "trees", after: label },
        severity: sev, confidence: ev, persistence,
        clear_obs_min: clear, reference_overlap: reference,
        timeseries: [
          { year: bYear, ndvi: pyRound(nb, 3), nbr: pyRound(bb, 3), tree_prob: pyRound(tb, 3) },
          { year: cYear, ndvi: pyRound(na, 3), nbr: pyRound(ba, 3), tree_prob: pyRound(ta, 3) },
        ],
      },
    });
  });
  return features;
}

const fmtCoord = (v, pos, neg) => `${pyFixed(Math.abs(v), 3)}°${v >= 0 ? pos : neg}`;

function onEvents(s, ctx, data) {
  const [bYear, cYear] = s.window;
  const { analysisId, name, baselineYear, comparisonYear } = s.input;
  const features = eventFeatures(data, analysisId, bYear, cYear);
  const candidates = pyInt(Number(data.properties.tt_candidates));
  const evMeta = sc.eventsMeta(features.length, candidates);
  const cRow = s.rows.find((r) => r.year === cYear);
  for (const f of features) {
    cRow.event_count += 1;
    cRow.loss_by_severity[f.properties.severity.class] += f.properties.area_ha;
  }
  s.stages.push("validating_result");
  const kpis = sc.kpisFor(s.rows, features, bYear, cYear, pairOf(s.S, "win"));
  const [status, code, reason, issues] = sc.evaluate(s.rows, s.aoi.area_ha, s.window, kpis);
  if (status !== "READY") return done(s, { status, reasonCode: code, reason, quality: quality(s, status, issues) });

  const aoi = s.aoi;
  const adjusted = bYear !== baselineYear || cYear !== comparisonYear;
  const q = quality(s, "READY", issues);
  const failing = quality(s, "READY", []).years.filter((x) => !x.passes).map((x) => String(x.year));
  const summary = {
    schema_version: "2.0",
    aoi: {
      id: analysisId, name, short_name: pySlice(name, 28),
      region: `${fmtCoord(aoi.centroid[1], "N", "S")}, ${fmtCoord(aoi.centroid[0], "E", "W")}`,
      country: null, biome: null, description: "Area analysed live with Google Earth Engine.",
      tags: [], bbox: [...aoi.bbox], center: [...aoi.centroid], geometry: aoi.geometry,
      area_ha: pyRound(aoi.area_ha, 1), area_km2: pyRound(aoi.area_km2, 2), thumbnail_url: "",
    },
    kpis, events_meta: evMeta, history: sc.historyFor(s.rows, s.histPair ? pairOf(s.S, "hist") : null), years: s.rows,
    periods: sc.classifyPeriods(s.rows, s.latest), method: sc.METHOD,
    analysis_window: { baseline_year: bYear, comparison_year: cYear, event_window: [bYear, cYear], requested: [baselineYear, comparisonYear] },
    unavailable_years: s.unavailableYears,
    source_counts: s.sourceCounts,
    quality: q,
    provenance: {
      dataMode: "LIVE", pipeline_version: sc.METHOD_VERSION, generated_at: s.input.today,
      sources: [
        { name: "Copernicus Sentinel-2 SR Harmonized + Cloud Score+", role: "Modern composites (catalogue from 2017-03-28; years without scenes are unavailable)", real: true },
        { name: "Google Dynamic World V1", role: "Tree probability / land cover (modern era)", real: true },
        { name: "USGS Landsat Collection 2 Level-2 (L5/L7/L8/L9)", role: "Historical composites (1984–2015)", real: true },
        { name: "Hansen GFC v1.13 (2025)", role: "Independent reference (cross-check)", real: true },
      ],
      note:
        `Google Earth Engine analysis (method ${sc.METHOD_VERSION}). Change events are detected between ${bYear} and ${cYear}`
        + (adjusted ? ` — the requested window ${baselineYear}–${comparisonYear} was narrowed to the years with sufficient clear observations` : "")
        + ". Statistics are computed over observed pixels only; historical (Landsat proxy) and modern (Dynamic World) forest are never compared."
        + (s.rows.some((r) => !r.passes_quality) || s.unavailableYears.length ? ` Years without usable imagery: ${failing.join(", ")}.` : ""),
    },
  };
  const tile = (kind, y, extra = "") => `/api/tiles/${analysisId}/${kind}/${y}/{z}/{x}/{y}${extra}`;
  const layers = {
    aoi_id: analysisId, years: s.years,
    imagery: s.years.map((y) => ({
      year: y, label: `${sc.sensorFor(y).label} composite ${y}`, tiles: [tile("imagery", y)],
      tile_size: 256, max_zoom: 15, real: true, reference: false, sensor: sc.sensorFor(y).label,
      attribution: "Contains modified Copernicus Sentinel data / USGS Landsat · processed in Google Earth Engine",
    })),
    overlays: [{
      kind: "forest", label: "Forest cover", source: "raster-tiles", by_year: {},
      tiles_by_year: Object.fromEntries(s.ok.map((y) => [String(y), [tile("forest", y)]])),
      legend: { type: "gradient", title: "Forest mask (observed pixels)", stops: [[0, "#16a36d"], [1, "#16a36d"]], min_label: "Forest", max_label: "",
        note: "DW ≥ 0.5 ∧ leaf-on NDVI (p90) ≥ 0.6 (modern); Landsat NDVI proxy (historical)" },
    }],
    severity_colors: { low: "#f5a25a", moderate: "#ec7a3c", high: "#d4452f", critical: "#a3281f" },
    change: { baseline_year: bYear, comparison_year: cYear, tiles: [tile("change", cYear, `?baseline=${bYear}`)], palette: ["d4452f"] },
  };
  const events = { type: "FeatureCollection", schema_version: "2.0", aoi_id: analysisId, features, meta: evMeta };
  return done(s, { status: "READY", reasonCode: null, reason: null, quality: summary.quality, summary, events, layers });
}
