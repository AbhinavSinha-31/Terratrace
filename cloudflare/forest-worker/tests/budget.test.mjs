// STEP_BUDGET 2 (smaller CPU-only steps, after the staging CPU measurements of 2026-12-30): retries and duplicate
// deliveries behave exactly as at budget 3, the result is still identical to Python, and the job takes more, smaller steps.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody, sleep } from "./harness.mjs";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";

const sv = loadCase("01-sv-real-recorded");
const open = [];
after(async () => { for (const m of open) await m.dispose().catch(() => {}); });

async function run(budget, { faults = [], duplicates = false } = {}) {
  const fake = new FakeEarthEngine();
  const mf = makeWorker(fake, { vars: { STEP_BUDGET: String(budget) } });
  open.push(mf);
  const c = new Client(mf);
  fake.load(sv.calls);
  fake.computeDelayMs = duplicates ? 120 : 0;
  const r = await c.post("/api/jobs/forest-change", caseBody(sv));
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const id = r.data.jobId;
  fake.computeFaults.push(...faults);
  if (duplicates) for (let v = 1; v <= 8; v++) for (let k = 0; k < 2; k++) await c.post("/__test/send", { message: { type: "step", jobId: id, version: v } });
  const s = await c.waitTerminal(id);
  assert.equal(s.status, "READY", JSON.stringify(s));
  const res = await c.get(`/api/jobs/${id}/result`);
  assert.deepEqual(deepDiff(roundTrip(res.data), sv.result), [], "identical to Python");
  assert.deepEqual(fake.mismatches, []);
  await sleep(200);
  return { m: (await c.get(`/api/jobs/${id}/metrics`)).data, fake };
}

test("budget 2: transient faults retried and duplicate deliveries dropped; result identical to Python; no extra Earth Engine requests", async () => {
  const { m, fake } = await run(2, { faults: [{ status: 503 }, { status: 429 }], duplicates: true });
  assert.equal(m.eeRequests, sv.calls.length);
  assert.equal(fake.counts.compute, sv.calls.length + 2, "only the two injected failures were re-sent");
  assert.equal(m.events.retry_scheduled, 2);
  assert.ok(m.duplicatesDropped >= 1);
});

test("budget 2 takes more, smaller CPU-only steps than budget 3 (same Earth Engine requests)", async () => {
  const [b2, b3] = [await run(2), await run(3)];
  assert.equal(b2.m.eeRequests, b3.m.eeRequests);
  assert.ok(b2.m.localSteps > b3.m.localSteps, `budget 2: ${b2.m.localSteps} local steps, budget 3: ${b3.m.localSteps}`);
});
