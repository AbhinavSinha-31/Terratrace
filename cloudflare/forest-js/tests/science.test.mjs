// science.py parity: METHOD text, severity / evidence formulas, year quality, validity rules, KPIs, periods.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, d, rt } from "./helpers.mjs";
import * as sc from "../src/forest/science.js";

const fx = fixture("py_science.json");

test("METHOD (user-visible methodology text) is identical", () => {
  assert.deepEqual(rt(sc.METHOD), fx.METHOD);
});

test("severity_of — 6,005 random and threshold cases", () => {
  const bad = [];
  for (const c of fx.severity) {
    const [ct, dn, db, conv, area] = c.in;
    const got = rt(sc.severityOf(ct, d(dn), d(db), conv, d(area)));
    try { assert.deepEqual(got, c.out); } catch { bad.push({ in: [ct, d(dn), d(db), conv, d(area)], got, want: c.out }); }
  }
  assert.deepEqual(bad.slice(0, 3), []);
});

test("evidence_of — 6,000 cases incl. null persistence / clear_obs / reference", () => {
  const bad = [];
  for (const c of fx.evidence) {
    const [dn, db, dt, pers, clear, ref] = c.in;
    const got = rt(sc.evidenceOf(d(dn), d(db), d(dt), pers, clear, ref));
    try { assert.deepEqual(got, c.out); } catch { bad.push({ in: c.in, got, want: c.out }); }
  }
  assert.deepEqual(bad.slice(0, 3), []);
});

test("assess_year — coverage, seasonal quarters, null semantics", () => {
  const bad = [];
  for (const c of fx.assess) {
    const got = sc.assessYear(...c.in);
    try { assert.deepEqual(got, c.out); } catch { bad.push({ in: c.in, got, want: c.out }); }
  }
  assert.deepEqual(bad.slice(0, 3), []);
});

test("component_driver", () => {
  for (const c of fx.driver) assert.deepEqual(sc.componentDriver(c.in), c.out, JSON.stringify(c.in));
});

test("evaluate / context_issues / kpis_for / classify_periods / events_meta — 1,500 random histories", () => {
  const bad = [];
  for (const c of fx.evaluate) {
    const [rows, aoi, w] = c.in;
    const win = w ? [w[0], w[1]] : null;
    const kpis = c.pair ? rt(sc.kpisFor(rows, [], win[0], win[1], c.pair)) : null;
    const got = {
      kpis, out: rt(sc.evaluate(rows, aoi, win, c.kpis)), ctx: rt(sc.contextIssues(rows, aoi, win)),
      periods: rt(sc.classifyPeriods(rows, 2025)), meta: rt(sc.eventsMeta(...c.meta_in)),
    };
    const want = { kpis: c.kpis, out: c.out, ctx: c.ctx, periods: c.periods, meta: c.meta };
    try { assert.deepEqual(got, want); } catch { bad.push({ rows, got, want }); }
  }
  assert.equal(bad.length, 0, JSON.stringify(bad[0])?.slice(0, 3000));
});

test("evaluate status mix is non-trivial (guards against a degenerate fixture)", () => {
  const counts = {};
  for (const c of fx.evaluate) counts[c.out[0]] = (counts[c.out[0]] || 0) + 1;
  for (const s of ["READY", "INVALID_ANALYSIS", "UNAVAILABLE"]) assert.ok(counts[s] > 50, `${s}: ${counts[s]}`);
});

test("mean_confidence on 25 rounding boundaries where naive addition would round differently", () => {
  const b = fixture("py_boundaries.json");
  assert.ok(b.mean_confidence.length >= 20);
  for (const c of b.mean_confidence) {
    const base = [{ year: 2018, forest_ha: 100.0, passes_quality: true, loss_ha: null, gain_ha: null },
      { year: 2024, forest_ha: 90.0, passes_quality: true, loss_ha: 3.3, gain_ha: 1.1 }];
    assert.deepEqual(rt(sc.kpisFor(base, c.features, 2018, 2024, c.pair)), c.kpis);
  }
});

test("event centroid follows provider.py round(sum()/len, 5)", async () => {
  const { ringCentroid } = await import("../src/forest/pipeline.js");
  const b = fixture("py_boundaries.json");
  for (const c of b.centroid) assert.deepEqual(ringCentroid(c.lons.map(d), c.lats.map(d)), c.centroid);
  console.log(`# centroid boundary cases found: ${b.centroid.length} in ${b.centroid_tries} random pixel-grid rings`);
});
