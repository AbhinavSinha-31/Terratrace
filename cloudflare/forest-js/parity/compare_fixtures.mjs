// Post-processing comparison against TRUSTED historical results (backend/.cache/results, read-only).
//
// For every stored result the JS port recomputes each derivable post-processing field (row quality and sensor,
// status / reason / issues, context issues, pair-independent KPIs, periods, events meta, per-event severity,
// confidence, centroid, bbox, methodology text) from the stored inputs, exactly like parity/fixture_recompute.py
// does with the unchanged Python code. Two comparisons:
//   A. JS vs Python-now on the same inputs   — the port check: must be identical, field for field (-0 aware).
//   B. JS vs the stored historical values    — agreement report. Differences here are classified: a field the
//      provider computed from UNROUNDED Earth Engine values can drift when recomputed from rounded stored inputs,
//      and code changed after a result was cached shows up identically for Python-now and JS (A stays identical).
// usage: node parity/compare_fixtures.mjs <results dir> [py_recompute.json]
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as sc from "../src/forest/science.js";
import { validateAoi } from "../src/forest/geometry.js";
import { ringCentroid } from "../src/forest/pipeline.js";
import { deepDiff, roundTrip } from "./run_parity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const LATEST = 2025;
const NO_PAIR = { loss: null, gain: null, compared: null, forest_b: null };
const PAIR_FIELDS = ["compared_ha", "net_change_ha", "net_change_pct"];
const pct = (v) => (v === null || v === undefined ? null : v / 100);
const g = (o, k) => (o == null || o[k] === undefined ? null : o[k]);

function rowFields(r) {
  const y = r.year;
  const s = sc.sensorFor(y);
  const seasonal = g(r, "seasonal_coverage_pct") === null ? null : r.seasonal_coverage_pct.map(pct);
  const [passes, reason] = sc.assessYear(y, g(r, "clear_obs_median"), g(r, "dw_obs_median"), pct(g(r, "coverage_pct")), seasonal, true);
  const clear = g(r, "clear_obs_median");
  return {
    era: sc.eraOf(y), sensor: s.label, source: s.source, resolution_m: s.resolution_m, forest_method: s.forest_method, dw_available: s.dw_available,
    composite_window: s.composite || `${y} annual composite`, passes_quality: passes, quality_reason: reason,
    imagery_status: sc.imageryStatus(clear === null ? null : Math.round(clear), r.passes_quality),
  };
}

function featureFields(f) {
  const p = f.properties;
  const ix = p.indices;
  const dn = ix.ndvi.change;
  const db = ix.nbr.change;
  const dt = g(g(ix, "tree_prob"), "change");
  const ring = f.geometry.type === "Polygon" ? f.geometry.coordinates[0] : f.geometry.coordinates[0][0];
  const lons = ring.map((q) => q[0]);
  const lats = ring.map((q) => q[1]);
  const out = {
    severity: sc.severityOf(p.change_type, dn, db, 1.0, p.area_ha),
    centroid: ringCentroid(lons, lats),
    bbox: [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)],
  };
  if (dt !== null) out.confidence = sc.evidenceOf(dn, db, dt, g(p, "persistence"), g(p, "clear_obs_min"), g(p, "reference_overlap"));
  return out;
}

export function recompute(d) {
  if ("history" in d && "periods" in d && !("status" in d)) {
    return { kind: "history", rows: d.years.map(rowFields), periods: sc.classifyPeriods(d.years, LATEST) };
  }
  const s = d.summary;
  if (!s) {
    const q = d.quality;
    const out = { kind: "no_summary", quality_years: [] };
    for (const r of q.years) {
      const seasonal = g(r, "seasonal_coverage_pct") === null ? null : r.seasonal_coverage_pct.map(pct);
      const [passes, reason] = sc.assessYear(r.year, g(r, "clear_obs_median"), g(r, "dw_obs_median"), pct(g(r, "coverage_pct")), seasonal, true);
      out.quality_years.push({ era: sc.eraOf(r.year), sensor: sc.sensorFor(r.year).label, passes, reason });
    }
    if (d.status === "INVALID_ANALYSIS" && q.issues?.length) { out.reason = sc.invalidReason(q.issues); out.reasonCode = q.issues[0].rule; }
    return out;
  }
  const rows = s.years;
  const ew = s.analysis_window.event_window;
  const win = ew === null ? null : [ew[0], ew[1]];
  const feats = d.events?.features || [];
  const aoi = validateAoi(s.aoi.geometry, { enforceLimits: false });
  const out = {
    kind: "window", rows: rows.map(rowFields),
    evaluate: sc.evaluate(rows, aoi.area_ha, win, s.kpis), context_issues: sc.contextIssues(rows, aoi.area_ha, win),
    periods: sc.classifyPeriods(rows, LATEST),
    events_meta: sc.eventsMeta(feats.length, g(g(d.events, "meta"), "candidate_polygons")),
    features: feats.map(featureFields), method: sc.METHOD,
  };
  if (win !== null) {
    const k = sc.kpisFor(rows, feats, win[0], win[1], NO_PAIR);
    out.kpis = Object.fromEntries(Object.entries(k).filter(([key]) => !PAIR_FIELDS.includes(key)));
  }
  return out;
}

/** The stored counterpart of each recomputed field. */
function stored(d, kind) {
  if (kind === "history") return { kind, rows: d.years, periods: d.periods };
  if (kind === "no_summary") {
    const o = { kind, quality_years: d.quality.years.map((r) => ({ era: r.era, sensor: r.sensor, passes: r.passes, reason: r.reason })) };
    if (d.status === "INVALID_ANALYSIS" && d.quality.issues?.length) { o.reason = d.reason; o.reasonCode = d.reasonCode; }
    return o;
  }
  const s = d.summary;
  const feats = d.events?.features || [];
  const o = {
    kind, rows: s.years, evaluate: [d.status, d.reasonCode, d.reason, d.quality.issues], context_issues: d.quality.context_issues,
    periods: s.periods, events_meta: d.events?.meta ?? null,
    features: feats.map((f) => {
      const x = { severity: f.properties.severity, centroid: f.properties.centroid, bbox: f.properties.bbox };
      if (g(g(f.properties.indices, "tree_prob"), "change") !== null) x.confidence = f.properties.confidence;
      return x;
    }),
    method: s.method,
  };
  if (s.kpis) o.kpis = Object.fromEntries(Object.entries(s.kpis).filter(([key]) => !PAIR_FIELDS.includes(key)));   // need the unrounded EE pair
  return o;
}

/** Restrict `full` to the keys present in `shape` (stored rows carry many more fields than are recomputed). */
const pick = (shape, full) => (Array.isArray(shape) ? shape.map((x, i) => pick(x, full?.[i]))
  : shape !== null && typeof shape === "object" && full !== null && typeof full === "object" && !Array.isArray(full)
    ? Object.fromEntries(Object.keys(shape).map((k) => [k, k in full ? full[k] : "<missing in stored>"])) : full);

// Leaf-level field paths, e.g. features[*].severity.score, to aggregate agreement by field.
function leaves(v, path, out) {
  if (Array.isArray(v)) { if (!v.length) out.push(path); v.forEach((x) => leaves(x, `${path}[*]`, out)); }
  else if (v !== null && typeof v === "object") { if (!Object.keys(v).length) out.push(path); for (const k of Object.keys(v)) leaves(v[k], `${path}.${k}`, out); }
  else out.push(path);
  return out;
}
const normPath = (p) => p.replace(/\[\d+\]/g, "[*]").replace(/: .*$/, "").replace(/^\$/, "");

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const resultsDir = process.argv[2];
  const pyPath = process.argv[3] || join(here, "out", "fixtures", "py_recompute.json");
  const py = JSON.parse(readFileSync(pyPath, "utf8"));
  const files = readdirSync(resultsDir).filter((f) => f.endsWith(".json")).sort();
  const report = { files: files.length, portCheck: { identical: 0, different: [] }, vsStored: { byField: {}, examples: {} } };
  let fieldsTotal = 0;
  let fieldsAgree = 0;
  for (const f of files) {
    const d = JSON.parse(readFileSync(join(resultsDir, f), "utf8"));
    const js = roundTrip(recompute(d));
    // A. port check
    const a = deepDiff(js, py[f], "$", [], 10);
    if (a.length) report.portCheck.different.push({ file: f, diffs: a }); else report.portCheck.identical++;
    // B. vs stored
    const st = roundTrip(stored(d, js.kind));
    const jsCmp = { ...js };
    const stCmp = { ...st };
    if (js.rows) { stCmp.rows = st.rows.map((r, i) => pick(js.rows[i], r)); }
    const fieldPaths = leaves(jsCmp, "", []).map(normPath);
    const diffs = deepDiff(jsCmp, stCmp, "$", [], 100000);
    const bad = new Map();
    for (const x of diffs) { const k = normPath(x.split(":")[0]); bad.set(k, (bad.get(k) || 0) + 1); if (!report.vsStored.examples[k]) report.vsStored.examples[k] = `${f}: ${x}`.slice(0, 400); }
    for (const p of fieldPaths) {
      const e = report.vsStored.byField[p] || (report.vsStored.byField[p] = { compared: 0, differ: 0 });
      e.compared++;
    }
    for (const [k, n] of bad) {
      const e = report.vsStored.byField[k] || (report.vsStored.byField[k] = { compared: 0, differ: 0 });
      e.differ += n;
    }
    fieldsTotal += fieldPaths.length;
    fieldsAgree += fieldPaths.length - diffs.length;
  }
  report.vsStored.leafValues = { compared: fieldsTotal, identical: fieldsAgree };
  writeFileSync(join(here, "out", "fixtures", "compare_report.json"), JSON.stringify(report, null, 1));
  console.log(`A. JS vs Python-now (same stored inputs): ${report.portCheck.identical}/${files.length} files identical`);
  for (const x of report.portCheck.different) console.log(`   ${x.file}\n     ${x.diffs.join("\n     ")}`);
  console.log(`B. JS vs stored historical values: ${fieldsAgree}/${fieldsTotal} leaf values identical`);
  for (const [k, e] of Object.entries(report.vsStored.byField).filter(([, e]) => e.differ).sort()) {
    console.log(`   ${k.padEnd(52)} differs ${e.differ}/${e.compared}   e.g. ${report.vsStored.examples[k]?.slice(0, 220)}`);
  }
  process.exitCode = report.portCheck.different.length ? 1 : 0;
}
