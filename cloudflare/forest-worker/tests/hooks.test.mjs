// Staging test hooks (TT_ENABLE_TEST_HOOKS=1): synthetic transient fault on the next Earth Engine attempt (Earth
// Engine not called) and duplicate copies of the current Queue message. Disabled everywhere else.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody } from "./harness.mjs";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";

const sv = loadCase("01-sv-real-recorded");
const open = [];
after(async () => { for (const m of open) await m.dispose(); });

test("hooks enabled: injected transient fault is retried, duplicates are dropped, result identical", async () => {
  const fake = new FakeEarthEngine();
  const mf = makeWorker(fake, { vars: { TT_ENABLE_TEST_HOOKS: "1", RETRY_BASE_S: "1" } }); open.push(mf);
  const c = new Client(mf);
  fake.load(sv.calls);
  const id = (await c.post("/api/jobs/forest-change", caseBody(sv))).data.jobId;
  const h = await c.post(`/api/jobs/${id}/_test`, { transientFaults: 1, duplicates: 3 });
  assert.equal(h.status, 200);
  const s = await c.waitTerminal(id);
  assert.equal(s.status, "READY");
  assert.deepEqual(deepDiff(roundTrip((await c.get(`/api/jobs/${id}/result`)).data), sv.result), []);
  const m = (await c.get(`/api/jobs/${id}/metrics`)).data;
  assert.equal(m.events.test_fault_injected, 1);
  assert.equal(m.events.retry_scheduled, 1);
  assert.ok(m.duplicatesDropped >= 3, `duplicates dropped ${m.duplicatesDropped}`);
  assert.equal(fake.counts.compute, sv.calls.length, "the injected fault never reached Earth Engine");
  const ev = (await c.get(`/api/jobs/${id}/events`)).data;
  assert.ok(Array.isArray(ev) && ev.some((e) => e.type === "test_hook"));
});

test("hooks disabled (default / production config): the routes do not exist", async () => {
  const fake = new FakeEarthEngine();
  const mf = makeWorker(fake, { consumer: false }); open.push(mf);
  const c = new Client(mf);
  const id = (await c.post("/api/jobs/forest-change", caseBody(sv))).data.jobId;
  assert.notEqual((await c.post(`/api/jobs/${id}/_test`, { duplicates: 3 })).status, 200);
  assert.notEqual((await c.get(`/api/jobs/${id}/events`)).status, 200);
  assert.equal((await c.job(id, "testHook", { duplicates: 3 })), null);
  assert.equal((await c.job(id, "metrics")).messagesSent, 1);
});

test("production build: hooks compiled out — even with TT_ENABLE_TEST_HOOKS=1 they do not exist", async () => {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const out = join(mkdtempSync(join(tmpdir(), "tt-prod-")), "worker.js");
  execFileSync(process.execPath, ["scripts/build.mjs", "--outfile", out], { env: process.env });
  const prod = readFileSync(out, "utf8");
  for (const s of ["env.TT_ENABLE_TEST_HOOKS", "test_fault_injected", "synthetic transient fault", "test_transient", "stub.testHook("]) assert.ok(!prod.includes(s), `production bundle contains ${s}`);
  // behaviour: the production bundle, deliberately given the staging variable
  const fake = new FakeEarthEngine();
  const mf = makeWorker(fake, { consumer: false, bundle: out, vars: { TT_ENABLE_TEST_HOOKS: "1" } }); open.push(mf);
  const c = new Client(mf);
  const id = (await c.post("/api/jobs/forest-change", caseBody(sv))).data.jobId;
  assert.equal((await c.post(`/api/jobs/${id}/_test`, { transientFaults: 1, duplicates: 3 })).status, 405);
  assert.equal((await c.get(`/api/jobs/${id}/events`)).status, 405);
  assert.equal(await c.job(id, "testHook", { duplicates: 3 }), null);
  assert.equal((await c.job(id, "metrics")).messagesSent, 1, "no duplicate was sent");
  assert.ok(readFileSync("dist/worker.js", "utf8").includes("env.TT_ENABLE_TEST_HOOKS"), "the staging bundle (npm test builds --staging) has them");
});
