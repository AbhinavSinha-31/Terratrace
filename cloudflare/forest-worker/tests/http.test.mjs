// HTTP API: validation, idempotency keys, routing and error shapes. No Queue consumer (jobs stay QUEUED).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody } from "./harness.mjs";

const fake = new FakeEarthEngine();
let mf, c;
before(() => { mf = makeWorker(fake, { consumer: false }); c = new Client(mf); });
after(async () => { await mf?.dispose(); });
const sv = loadCase("01-sv-real-recorded");
const body = (x = {}) => ({ ...caseBody(sv), ...x });

test("health", async () => {
  const r = await c.get("/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
});

test("create → 202 with links; status and result (409 not_ready, retryable) while queued", async () => {
  const r = await c.post("/api/jobs/forest-change", body());
  assert.equal(r.status, 202);
  assert.match(r.data.jobId, /^j-[0-9a-f-]{36}$/);
  assert.equal(r.data.links.result, `/api/jobs/${r.data.jobId}/result`);
  assert.equal(r.data.analysisId, "silent-valley");
  const res = await c.get(`/api/jobs/${r.data.jobId}/result`);
  assert.equal(res.status, 409);
  assert.equal(res.data.error.code, "not_ready");
  assert.equal(res.data.error.retryable, true);
});

test("Idempotency-Key: same request → same job (200); different request → 409; malformed key → 400", async () => {
  const h = { "Idempotency-Key": "client-42-attempt" };
  const a = await c.post("/api/jobs/forest-change", body(), h);
  assert.equal(a.status, 202);
  const b = await c.post("/api/jobs/forest-change", body(), h);
  assert.equal(b.status, 200);
  assert.equal(b.data.jobId, a.data.jobId);
  assert.equal((await c.get(`/api/jobs/${a.data.jobId}`)).data.version, 1, "no second job, no second message");
  const m = await c.job(a.data.jobId, "metrics");
  assert.equal(m.messagesSent, 1);
  const d = await c.post("/api/jobs/forest-change", body({ comparisonYear: 2024 }), h);
  assert.equal(d.status, 409);
  assert.equal(d.data.error.code, "idempotency_conflict");
  assert.equal((await c.post("/api/jobs/forest-change", body(), { "Idempotency-Key": "" })).status, 400);
  // without a key every submission is a new job
  const e = await c.post("/api/jobs/forest-change", body());
  const f = await c.post("/api/jobs/forest-change", body());
  assert.notEqual(e.data.jobId, f.data.jobId);
});

test("validation: window, scope, JSON, geometry", async () => {
  assert.equal((await c.post("/api/jobs/forest-change", body({ baselineYear: 2025, comparisonYear: 2018 }))).data.error.code, "invalid_window");
  assert.equal((await c.post("/api/jobs/forest-change", body({ baselineYear: "x" }))).status, 422);
  assert.equal((await c.post("/api/jobs/forest-change", body({ scope: "everything" }))).data.error.code, "invalid_scope");
  const bad = await mf.dispatchFetch("http://worker/api/jobs/forest-change", { method: "POST", body: "{not json" });
  assert.equal(bad.status, 400);
  const pt = await c.post("/api/jobs/forest-change", body({ geometry: { type: "Point", coordinates: [76.4, 11.1] } }));
  assert.equal(pt.status, 422);
  const none = await c.post("/api/jobs/forest-change", body({ geometry: null }));
  assert.equal(none.status, 422);
});

test("custom areas get a deterministic aoi- id from the validated geometry", async () => {
  const a = await c.post("/api/jobs/forest-change", body({ analysisId: undefined }));
  const b = await c.post("/api/jobs/forest-change", body({ analysisId: undefined, name: "other name" }));
  assert.equal(a.status, 202);
  assert.match(a.data.analysisId, /^aoi-[0-9a-f]{12}$/);
  assert.equal(a.data.analysisId, b.data.analysisId);
  // = analysis.register_aoi in the Python backend: "aoi-" + AOI.fingerprint() of the same geometry (computed there)
  assert.equal(a.data.analysisId, "aoi-6aca27afd0d8");
});

test("routing: unknown job / bad id / unknown route / method / metrics hidden by default", async () => {
  assert.equal((await c.get("/api/jobs/j-00000000-0000-0000-0000-000000000000")).status, 404);
  assert.equal((await c.get("/api/jobs/x")).status, 404);
  assert.equal((await c.get("/api/jobs/j-00000000-0000/result")).status, 404);
  assert.equal((await c.post("/api/jobs/j-00000000-0000-0000-0000-000000000000/cancel")).status, 404);
  assert.equal((await c.get("/nope")).status, 404);
  assert.equal((await c.req("DELETE", "/api/jobs/j-00000000-0000-0000-0000-000000000000")).status, 405);
  const mf2 = makeWorker(fake, { consumer: false, vars: { TT_EXPOSE_METRICS: "0" } });
  try {
    const c2 = new Client(mf2);
    const r = await c2.post("/api/jobs/forest-change", body());
    assert.equal((await c2.get(`/api/jobs/${r.data.jobId}/metrics`)).status, 405);
  } finally { await mf2.dispose(); }
});

test("staging access guard: fail closed without a configured token; Bearer token required except /api/health", async () => {
  const closed = makeWorker(fake, { consumer: false, vars: { TT_REQUIRE_API_TOKEN: "1" } });
  const token = "test-token-0123456789abcdef";
  const guarded = makeWorker(fake, { consumer: false, vars: { TT_REQUIRE_API_TOKEN: "1", TT_API_TOKEN: token } });
  try {
    const c1 = new Client(closed);
    assert.equal((await c1.get("/api/health")).status, 200);
    assert.equal((await c1.post("/api/jobs/forest-change", body())).status, 503);
    const c2 = new Client(guarded);
    assert.equal((await c2.get("/api/health")).status, 200);
    const none = await c2.post("/api/jobs/forest-change", body());
    assert.equal(none.status, 401);
    assert.equal(none.headers.get("www-authenticate"), "Bearer");
    assert.equal((await c2.post("/api/jobs/forest-change", body(), { authorization: `Bearer ${token}x` })).status, 401);
    assert.equal((await c2.post("/api/jobs/forest-change", body(), { authorization: token })).status, 401);
    assert.equal((await c2.get("/api/tiles/silent-valley/imagery/2020/10/1/1")).status, 401, "tiles are guarded too");
    const ok = await c2.post("/api/jobs/forest-change", body(), { authorization: `Bearer ${token}` });
    assert.equal(ok.status, 202);
    assert.equal((await c2.get(`/api/jobs/${ok.data.jobId}`, { authorization: `Bearer ${token}` })).status, 200);
  } finally { await closed.dispose(); await guarded.dispose(); }
});
