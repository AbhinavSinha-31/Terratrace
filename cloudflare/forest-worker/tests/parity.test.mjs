// Worker runtime end to end: every recorded parity case submitted over HTTP, run through Queue → consumer → ForestJob
// Durable Object, answered by the fake Earth Engine only for byte-identical Python requests; the result served by
// GET /api/jobs/:id/result must equal Python's analyze() result value for value.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, caseDirs, loadCase, caseBody } from "./harness.mjs";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";

const fake = new FakeEarthEngine();
let mf, c;
const summary = [];
before(() => { mf = makeWorker(fake); c = new Client(mf); });
after(async () => { await mf?.dispose(); console.log(JSON.stringify(summary)); });

export async function runCaseThroughWorker(client, fakeEe, name) {
  const k = loadCase(name);
  fakeEe.reset();
  fakeEe.load(k.calls);
  const t0 = Date.now();
  const r = await client.post("/api/jobs/forest-change", caseBody(k));
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const s = await client.waitTerminal(r.data.jobId, 120_000);
  return { k, jobId: r.data.jobId, s, ms: Date.now() - t0 };
}

for (const name of caseDirs()) {
  test(`worker parity: ${name}`, async () => {
    const { k, jobId, s, ms } = await runCaseThroughWorker(c, fake, name);
    assert.deepEqual(fake.mismatches, [], "every Earth Engine request byte-identical to Python's");
    assert.equal(fake.next, k.calls.length, "Python's exact number of Earth Engine requests");
    const m = (await c.get(`/api/jobs/${jobId}/metrics`)).data;
    summary.push({ case: name, status: s.status, ms, eeRequests: m.eeRequests, localSteps: m.localSteps, messages: m.messagesSent, maxStateBytes: m.maxStateBytes, dbBytes: m.databaseBytes });
    if (k.result.__exception__) {
      // Python's analyze() raised: the job ends in ERROR with the same message, and serves no result
      assert.equal(s.status, "ERROR");
      assert.equal(s.error.message, k.result.message);
      const r = await c.get(`/api/jobs/${jobId}/result`);
      assert.equal(r.status, 409);
      assert.equal(r.data.error.retryable, false);
      return;
    }
    assert.equal(s.status, "READY", JSON.stringify(s.error));
    const r = await c.get(`/api/jobs/${jobId}/result`);
    assert.equal(r.status, 200);
    assert.equal(s.resultStatus, k.result.status);
    assert.deepEqual(deepDiff(roundTrip(r.data), k.result), [], "result identical to Python");
    assert.equal(m.eeRequests, k.calls.length);
    assert.equal(m.duplicatesDropped, 0);
    assert.ok(m.maxStateBytes < 190_000, `state ${m.maxStateBytes} B`);
  });
}
