// Queue-driven execution under faults: transient Earth Engine errors (retry with the same version), giving up,
// definitive errors, duplicate deliveries during a run, cancellation while an Earth Engine request is in flight, and
// survival of a full runtime restart (Miniflare disposed and recreated over the same persisted storage).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody, sleep, tempDir, rmDir } from "./harness.mjs";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";

const sv = loadCase("01-sv-real-recorded");
const open = [];
after(async () => { for (const m of open) await m.dispose().catch(() => {}); });
function boot(fake, opts) { const mf = makeWorker(fake, opts); open.push(mf); return { mf, c: new Client(mf) }; }
async function submit(c, fake, k = sv) {
  fake.load(k.calls);   // each test has its own fake; faults/delays it set before submitting stay in force
  const r = await c.post("/api/jobs/forest-change", caseBody(k));
  assert.equal(r.status, 202, JSON.stringify(r.data));
  return r.data.jobId;
}
async function assertPythonResult(c, jobId, k = sv) {
  const r = await c.get(`/api/jobs/${jobId}/result`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(deepDiff(roundTrip(r.data), k.result), []);
}

test("transient 503 / 429 / network-level 5xx: same version retried; result still identical to Python", async () => {
  const fake = new FakeEarthEngine();
  const { c } = boot(fake);
  const id = await submit(c, fake);
  fake.computeFaults.push({ status: 503 }, { status: 429 }, { status: 500 });
  const s = await c.waitTerminal(id);
  assert.equal(s.status, "READY");
  await assertPythonResult(c, id);
  assert.deepEqual(fake.mismatches, []);
  assert.equal(fake.counts.compute, sv.calls.length + 3);
  const m = (await c.get(`/api/jobs/${id}/metrics`)).data;
  assert.equal(m.events.retry_scheduled, 3);
  assert.equal(m.eeRequests, sv.calls.length, "a failed attempt is not a consumed request");
});

test("persistent rate limiting: ERROR after MAX_EE_ATTEMPTS, no further Earth Engine calls", async () => {
  const fake = new FakeEarthEngine();
  const { c } = boot(fake, { vars: { MAX_EE_ATTEMPTS: 3 } });
  const id = await submit(c, fake);
  for (let i = 0; i < 20; i++) fake.computeFaults.push({ status: 429 });
  const s = await c.waitTerminal(id);
  assert.equal(s.status, "ERROR");
  assert.equal(s.error.code, "ee_rate_limited");
  assert.match(s.error.message, /gave up after 3 attempts/);
  const n = fake.counts.compute;
  assert.equal(n, 3);
  await sleep(500);
  assert.equal(fake.counts.compute, n);
});

test("a definitive Earth Engine error (400) ends the job with Earth Engine's code — not retried", async () => {
  const fake = new FakeEarthEngine();
  const { c } = boot(fake);
  const id = await submit(c, fake);
  fake.computeFaults.push({ status: 400, body: { error: { code: 400, message: "Image.select: Band pattern 'B4' did not match any bands.", status: "INVALID_ARGUMENT" } } });
  const s = await c.waitTerminal(id);
  assert.equal(s.status, "ERROR");
  assert.equal(s.error.code, "ee_invalid_request");
  assert.match(s.error.message, /did not match any bands/);
  assert.equal(fake.counts.compute, 1);
});

test("duplicate deliveries during a run are dropped: one Earth Engine call per request, identical result", async () => {
  const fake = new FakeEarthEngine();
  const { c } = boot(fake);
  fake.computeDelayMs = 150;
  const id = await submit(c, fake);
  // flood the queue with copies of the first versions while the job runs
  for (let v = 1; v <= 6; v++) for (let k = 0; k < 3; k++) await c.post("/__test/send", { message: { type: "step", jobId: id, version: v } });
  const s = await c.waitTerminal(id);
  assert.equal(s.status, "READY");
  await assertPythonResult(c, id);
  assert.equal(fake.counts.compute, sv.calls.length, "no duplicate Earth Engine requests");
  // and after READY, further copies (any version) are skipped as terminal
  for (let v = 1; v <= 3; v++) await c.post("/__test/send", { message: { type: "step", jobId: id, version: v } });
  await sleep(400);
  const m = (await c.get(`/api/jobs/${id}/metrics`)).data;
  assert.ok(m.duplicatesDropped >= 1);
  assert.equal(m.eeRequests, sv.calls.length);
  assert.equal((await c.get(`/api/jobs/${id}`)).data.version, s.version);
  // unknown message types and unknown jobs are acknowledged and ignored
  await c.post("/__test/send", { message: { type: "nonsense" } });
  await c.post("/__test/send", { message: { type: "step", jobId: "j-does-not-exist", version: 1 } });
});

test("cancellation while an Earth Engine request is in flight: CANCELLED, the late answer is discarded", async () => {
  const fake = new FakeEarthEngine();
  const { c } = boot(fake);
  fake.computeDelayMs = 1500;
  const id = await submit(c, fake);
  const t0 = Date.now();
  while (fake.counts.compute < 1 && Date.now() - t0 < 30_000) await sleep(20);
  assert.equal(fake.counts.compute, 1, "request #0 in flight");
  const before = (await c.get(`/api/jobs/${id}`)).data;
  const r = await c.post(`/api/jobs/${id}/cancel`);
  assert.equal(r.data.status, "CANCELLED");
  await sleep(2500);
  const s = (await c.get(`/api/jobs/${id}`)).data;
  assert.equal(s.status, "CANCELLED");
  assert.equal(s.version, before.version, "the in-flight step committed nothing");
  assert.equal(fake.counts.compute, 1, "no further Earth Engine requests");
  assert.equal((await c.get(`/api/jobs/${id}/result`)).status, 409);
});

test("restart survival: runtime killed mid-request, recreated over the same storage → completes, identical result", async () => {
  const dir = tempDir("restart");
  try {
    const fake = new FakeEarthEngine();
    const vars = { WATCHDOG_MS: 2000, LEASE_EE_MS: 2500, LEASE_LOCAL_MS: 2500 };
    let { mf, c } = boot(fake, { persist: dir, vars });
    fake.computeDelayMs = 1200;
    const id = await submit(c, fake);
    const t0 = Date.now();
    while (fake.counts.compute < 2 && Date.now() - t0 < 30_000) await sleep(20);
    const mid = (await c.get(`/api/jobs/${id}`)).data;
    assert.equal(mid.status, "RUNNING");
    await mf.dispose();                 // kill: the in-flight Earth Engine step dies with the runtime
    fake.computeDelayMs = 0;
    ({ mf, c } = boot(fake, { persist: dir, vars }));
    const after1 = (await c.get(`/api/jobs/${id}`)).data;
    assert.equal(after1.version, mid.version, "state survived the restart");
    const s = await c.waitTerminal(id, 60_000);
    assert.equal(s.status, "READY");
    await assertPythonResult(c, id);
    assert.deepEqual(fake.mismatches, []);
    const m = (await c.get(`/api/jobs/${id}/metrics`)).data;
    console.log(JSON.stringify({ restart: { versionAtKill: mid.version, events: m.events, computeCalls: fake.counts.compute, repeats: fake.computeLog.filter((x) => x.repeat).length } }));
    await mf.dispose();
  } finally { rmDir(dir); }
});
