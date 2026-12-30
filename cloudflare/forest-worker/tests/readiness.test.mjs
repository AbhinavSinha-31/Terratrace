// Tile readiness when a layer's body cannot be built in time: the tile request waits a bounded time
// (TILE_PENDING_WAIT_MS) and then still answers 503 + Retry-After: 3 (retryable) — never an error page or a hang.
// No Queue consumer runs here, so no build can finish.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody } from "./harness.mjs";

const fake = new FakeEarthEngine();
const sv = loadCase("01-sv-real-recorded");
let mf, c;
before(async () => {
  mf = makeWorker(fake, { consumer: false, vars: { TILE_PENDING_WAIT_MS: 400 } });
  c = new Client(mf);
  const r = await c.post("/api/jobs/forest-change", caseBody(sv));   // registers the area; the job itself never runs
  assert.equal(r.status, 202);
});
after(async () => { await mf?.dispose(); });

test("layer not built within the wait: 503 retryable with Retry-After 3, after waiting about TILE_PENDING_WAIT_MS", async () => {
  const t0 = Date.now();
  const r = await c.get("/api/tiles/silent-valley/imagery/2020/10/725/480");
  const ms = Date.now() - t0;
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("retry-after"), "3");
  assert.equal(r.data.error.code, "tiles_unavailable");
  assert.equal(r.data.error.retryable, true);
  assert.ok(ms >= 350 && ms < 5000, `waited ${ms} ms`);
  assert.equal(fake.counts.maps, 0, "no map was created for an unbuilt layer");
  const ls = await c.layers("silent-valley", "layers");
  assert.deepEqual(ls.map((l) => [l.key, l.built]), [["imagery/2020", 0]]);
  assert.ok(ls[0].enqueued_ms > 0, "the build was queued");
});
