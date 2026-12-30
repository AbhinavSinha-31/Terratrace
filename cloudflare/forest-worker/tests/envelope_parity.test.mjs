import { test } from "node:test";
import assert from "node:assert/strict";
import { compareEnvelopes } from "../scripts/envelope_parity.mjs";

const env = (over = {}) => ({ generated_at: "2026-12-30", summary: { kpis: { forest_latest_ha: 3008.4 }, years: [{ year: 2022, clear_obs_median: 30, dw_obs_median: 10, imagery_status: "good", ...over }] } });

test("identical envelopes, or only run timestamps differ → equivalent", () => {
  assert.equal(compareEnvelopes(env(), env()).equivalent, true);
  assert.equal(compareEnvelopes(env(), { ...env(), generated_at: "2026-12-31" }).equivalent, true);
});
test("observation-count medians within ±1 → equivalent, and reported", () => {
  const r = compareEnvelopes(env(), env({ clear_obs_median: 29, dw_obs_median: 11 }));
  assert.equal(r.equivalent, true);
  assert.equal(r.approxMedians.length, 2);
});
test("a median off by 2, a changed imagery status or any other field → not equivalent", () => {
  assert.equal(compareEnvelopes(env(), env({ clear_obs_median: 28 })).equivalent, false);
  assert.equal(compareEnvelopes(env(), env({ clear_obs_median: 7, imagery_status: "cloud_limited" })).equivalent, false);
  const b = env(); b.summary.kpis.forest_latest_ha = 3008.5;
  assert.equal(compareEnvelopes(env(), b).equivalent, false);
  assert.equal(compareEnvelopes(env(), env({ clear_obs_median: null })).equivalent, false);
});
