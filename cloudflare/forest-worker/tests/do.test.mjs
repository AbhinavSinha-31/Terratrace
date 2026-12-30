// ForestJob Durable Object: lease / commit protocol, duplicate and stale protection, lease races, lease expiry
// takeover, transient-failure accounting, cancellation, watchdog alarm. No Queue consumer runs here: the test drives
// the RPCs itself (through the test entry's /__test routes), so every interleaving is deterministic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody, sleep } from "./harness.mjs";
import { joinWire } from "../../forest-js/src/forest/pipeline.js";

const fake = new FakeEarthEngine();
let mf, c;
before(() => { mf = makeWorker(fake, { consumer: false, vars: { LEASE_LOCAL_MS: 400, LEASE_EE_MS: 400, MAX_EE_ATTEMPTS: 3, WATCHDOG_MS: 1500 } }); c = new Client(mf); });
after(async () => { await mf?.dispose(); });

const sv = loadCase("01-sv-real-recorded");
async function newJob(extra = {}) {
  const r = await c.post("/api/jobs/forest-change", { ...caseBody(sv), ...extra });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  return r.data.jobId;
}
const step = (n, extra = {}) => ({ stateText: JSON.stringify({ n }), label: `local ${n}`, stages: ["preparing_imagery"], ...extra });

test("create stores the real begin() state; status is QUEUED at version 1", async () => {
  const id = await newJob();
  const s = (await c.get(`/api/jobs/${id}`)).data;
  assert.equal(s.status, "QUEUED");
  assert.equal(s.version, 1);
  const l = await c.job(id, "lease", { version: 1 });
  const state = JSON.parse(l.stateText);
  assert.equal(state.input.analysisId, "silent-valley");
  assert.equal(l.kind, "local");
});

test("lease → commit advances exactly once; duplicates and stale versions change nothing", async () => {
  const id = await newJob();
  const l1 = await c.job(id, "lease", { version: 1 });
  assert.ok(l1.token);
  // a second consumer of the same message while the lease is live: busy (retried later), no token
  const dup = await c.job(id, "lease", { version: 1 });
  assert.equal(dup.busy, true);
  assert.ok(dup.retryAfterS >= 1);
  // a forged/foreign token cannot commit
  assert.deepEqual(await c.job(id, "commit", { version: 1, token: "nope", step: step(2) }), { ok: false, reason: "lease_lost" });
  const ok = await c.job(id, "commit", { version: 1, token: l1.token, step: step(2) });
  assert.deepEqual(ok, { ok: true, status: "RUNNING", version: 2 });
  // replay of the same commit (duplicate delivery after success): rejected
  assert.equal((await c.job(id, "commit", { version: 1, token: l1.token, step: step(99) })).ok, false);
  // the old message arriving again: stale, dropped
  assert.deepEqual(await c.job(id, "lease", { version: 1 }), { skip: "stale" });
  // a message from the future (cannot exist, but must not be accepted)
  assert.deepEqual(await c.job(id, "lease", { version: 7 }), { skip: "stale" });
  const l2 = await c.job(id, "lease", { version: 2 });
  assert.equal(JSON.parse(l2.stateText).n, 2, "the committed state, not the replayed one");
  const m = await c.job(id, "metrics");
  assert.equal(m.localSteps, 1);
  assert.ok(m.duplicatesDropped >= 3);
});

test("concurrent consumers: of 12 simultaneous leases exactly one wins", async () => {
  const id = await newJob();
  const rs = (await c.post(`/__test/jobs-parallel/${id}/lease`, { n: 12, args: { version: 1 } })).data;
  assert.equal(rs.filter((r) => r.token).length, 1);
  assert.equal(rs.filter((r) => r.busy).length, 11);
  // and of 12 simultaneous commits with the winning token, exactly one is applied
  const token = rs.find((r) => r.token).token;
  const cs = (await c.post(`/__test/jobs-parallel/${id}/commit`, { n: 12, args: { version: 1, token, step: step(2) } })).data;
  assert.equal(cs.filter((r) => r.ok).length, 1);
  assert.equal((await c.get(`/api/jobs/${id}`)).data.version, 2);
});

test("an expired lease is taken over; the slow consumer's late commit is rejected", async () => {
  const id = await newJob();
  const slow = await c.job(id, "lease", { version: 1 });
  await sleep(600);   // LEASE_LOCAL_MS = 400
  const fresh = await c.job(id, "lease", { version: 1 });
  assert.ok(fresh.token && fresh.token !== slow.token);
  assert.equal((await c.job(id, "commit", { version: 1, token: slow.token, step: step(2) })).reason, "lease_lost");
  assert.equal((await c.job(id, "commit", { version: 1, token: fresh.token, step: step(3) })).ok, true);
  const ev = (await c.job(id, "eventLog")).map((e) => e.type);
  assert.ok(ev.includes("lease_expired_takeover") && ev.includes("commit_rejected"));
});

test("request text is stored outside the state, joined from its parts, and dropped once answered", async () => {
  const id = await newJob();
  let l = await c.job(id, "lease", { version: 1 });
  await c.job(id, "commit", { version: 1, token: l.token, step: step(2, { wirePart: '"1": {"a": 1}' }) });
  l = await c.job(id, "lease", { version: 2 });
  await c.job(id, "commit", { version: 2, token: l.token, step: step(3, { wirePart: '"0": {"b": 2}', request: { label: "req #1" }, label: "req #1" }) });
  l = await c.job(id, "lease", { version: 3 });
  assert.equal(l.kind, "ee");
  assert.equal(l.wire, joinWire(['"1": {"a": 1}', '"0": {"b": 2}']));
  assert.ok(!l.stateText.includes('"a": 1'), "the state never carries request text");
  await c.job(id, "commit", { version: 3, token: l.token, step: step(4, { metrics: { eeMs: 5, requestBytes: 30, responseBytes: 7 } }) });
  l = await c.job(id, "lease", { version: 4 });
  assert.equal(l.kind, "local");
  assert.equal(l.requestNo, 1);
  const m = await c.job(id, "metrics");
  assert.equal(m.eeRequests, 1);
  assert.equal(m.eeRequestBytes, 30);
});

test("transient failures retry the same version with backoff, then give up at MAX_EE_ATTEMPTS", async () => {
  const id = await newJob();
  let l = await c.job(id, "lease", { version: 1 });
  await c.job(id, "commit", { version: 1, token: l.token, step: step(2, { wirePart: "x", request: { label: "r" } }) });
  const err = { code: "ee_unavailable", message: "Earth Engine is temporarily unavailable" };
  for (let a = 1; a <= 2; a++) {
    l = await c.job(id, "lease", { version: 2 });
    assert.equal(l.attempts, a - 1);
    const f = await c.job(id, "fail", { version: 2, token: l.token, error: err });
    assert.equal(f.status, "RUNNING");
    assert.equal((await c.get(`/api/jobs/${id}`)).data.version, 2, "a retry never advances the version");
  }
  l = await c.job(id, "lease", { version: 2 });
  const f = await c.job(id, "fail", { version: 2, token: l.token, error: err });
  assert.equal(f.status, "ERROR");
  const s = (await c.get(`/api/jobs/${id}`)).data;
  assert.equal(s.status, "ERROR");
  assert.equal(s.error.code, "ee_unavailable");
  assert.match(s.error.message, /gave up after 3 attempts/);
  assert.deepEqual(await c.job(id, "lease", { version: 2 }), { skip: "terminal" });
  // a stale fail (old token) changes nothing
  assert.deepEqual(await c.job(id, "fail", { version: 2, token: l.token, error: err }), { ok: false });
});

test("cancel is terminal at once; an in-flight step cannot commit afterwards; cancel is idempotent", async () => {
  const id = await newJob();
  const l = await c.job(id, "lease", { version: 1 });
  const r = await c.post(`/api/jobs/${id}/cancel`);
  assert.equal(r.status, 200);
  assert.equal(r.data.status, "CANCELLED");
  assert.deepEqual(await c.job(id, "commit", { version: 1, token: l.token, step: step(2) }), { ok: false, reason: "terminal" });
  assert.deepEqual(await c.job(id, "lease", { version: 1 }), { skip: "terminal" });
  assert.equal((await c.post(`/api/jobs/${id}/cancel`)).data.status, "CANCELLED");
  const res = await c.get(`/api/jobs/${id}/result`);
  assert.equal(res.status, 409);
  assert.equal(res.data.error.retryable, false);
});

test("watchdog alarm re-enqueues a job that made no progress (lost message / dead consumer)", async () => {
  const id = await newJob();
  const before = (await c.job(id, "metrics")).messagesSent;
  assert.equal(before, 1);
  await sleep(4200);  // WATCHDOG_MS = 1500, no consumer running
  const m = await c.job(id, "metrics");
  assert.ok(m.messagesSent >= 2, `messages ${m.messagesSent}`);
  assert.ok(m.events.watchdog_requeue >= 1);
  // a live lease holds the watchdog off until it expires
  const l = await c.job(id, "lease", { version: 1 });
  assert.ok(l.token);
});

test("storage: one job is one small SQLite database", async () => {
  const id = await newJob();
  const m = await c.job(id, "metrics");
  assert.ok(m.databaseBytes > 0 && m.databaseBytes < 1_000_000, `${m.databaseBytes} B`);
});
