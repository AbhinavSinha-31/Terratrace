// Durable document store (src/store.js): persistence, retrieval, integrity, versions, access and missing objects.
// Synthetic documents only (shapes, never shown in the app); no Earth Engine request is made by any of these routes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, sha256 } from "./harness.mjs";

const METHOD = "tt-ee-2.4";
const TOKEN = "test-token-0123456789abcdef";
const fake = new FakeEarthEngine();
let mf, noR2, open;
before(() => {
  mf = makeWorker(fake, { consumer: false, vars: { TT_REQUIRE_API_TOKEN: "1", TT_API_TOKEN: TOKEN } });
  noR2 = makeWorker(fake, { consumer: false, noR2: true, vars: { TT_REQUIRE_API_TOKEN: "1", TT_API_TOKEN: TOKEN } });
  open = makeWorker(fake, { consumer: false });   // no token configured at all (local development)
});
after(async () => { await Promise.all([mf, noR2, open].map((w) => w?.dispose())); });

const ready = (extra = {}) => ({ status: "READY", reasonCode: null, reason: null, quality: { years: [], issues: [] },
  summary: { kpis: { gross_loss_ha: 12.5 } }, events: { type: "FeatureCollection", features: [] }, layers: {}, method_version: METHOD,
  geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }, ...extra });

async function put(w, ns, key, doc, { headers = {}, text, sha } = {}) {
  const body = text ?? JSON.stringify(doc);
  const r = await w.dispatchFetch(`http://worker/api/store/${ns}/${encodeURIComponent(key)}`, {
    method: "PUT", body,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-tt-sha256": sha ?? sha256(body),
      "x-tt-producer": "terratrace-backend", "x-tt-engine": "worker", "x-tt-source-commit": "82d352980cba9493e6b794055dc714d8d0e34c3b",
      "x-tt-computed-at": "2026-12-30T20:51:27Z", ...headers },
  });
  return { status: r.status, headers: r.headers, data: await r.json() };
}
async function get(w, ns, key, headers = { authorization: `Bearer ${TOKEN}` }) {
  const r = await w.dispatchFetch(`http://worker/api/store/${ns}/${encodeURIComponent(key)}`, { headers });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, data: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

test("a stored result is returned byte-identical, with its integrity and provenance", async () => {
  const key = `rondonia-frontier-2019-2025-${METHOD}`;
  const text = JSON.stringify(ready());
  const w = await put(mf, "results", key, null, { text });
  assert.equal(w.status, 201);
  assert.equal(w.data.stored, true);
  assert.equal(w.data.sha256, sha256(text));
  const r = await get(mf, "results", key);
  assert.equal(r.status, 200);
  assert.equal(r.text, text, "byte-identical");
  assert.equal(r.headers.get("x-tt-sha256"), sha256(text));
  assert.equal(r.headers.get("x-tt-producer"), "terratrace-backend");
  assert.equal(r.headers.get("x-tt-engine"), "worker");
  assert.equal(r.headers.get("x-tt-source-commit"), "82d352980cba9493e6b794055dc714d8d0e34c3b");
  assert.equal(r.headers.get("x-tt-computed-at"), "2026-12-30T20:51:27Z");
  assert.match(r.headers.get("x-tt-stored-at"), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(r.headers.get("x-tt-store-schema"), "tt-store-1");
  assert.equal(fake.counts.compute + fake.counts.maps + fake.counts.tiles, 0, "the store never calls Earth Engine");
});

test("the object lives under the private store prefix with its provenance metadata", async () => {
  const key = `similipal-2018-2025-${METHOD}`;
  await put(mf, "results", key, ready());
  const bucket = await mf.getR2Bucket("TILES");
  const obj = await bucket.head(`store/v1/results/${key}.json`);
  assert.ok(obj);
  const m = obj.customMetadata;
  assert.equal(m.schema, "tt-store-1");
  assert.equal(m.ns, "results");
  assert.equal(m.key, key);
  assert.equal(m.version, METHOD);
  assert.equal(m.workerMethod, METHOD);
  assert.equal(m.sha256, sha256(JSON.stringify(ready())));
});

test("writing the same document again is a no-op; a new computation replaces it (latest stored_at)", async () => {
  const key = `silent-valley-2019-2025-${METHOD}`;
  const first = await put(mf, "results", key, ready());
  const same = await put(mf, "results", key, ready());
  assert.equal(same.status, 200);
  assert.equal(same.data.unchanged, true);
  assert.equal(same.data.storedAt, first.data.storedAt);
  const next = await put(mf, "results", key, ready({ summary: { kpis: { gross_loss_ha: 13.0 } } }));
  assert.equal(next.status, 201);
  assert.equal(next.data.replaced, true);
  assert.equal((await get(mf, "results", key)).data.summary.kpis.gross_loss_ha, 13.0);
});

test("a missing document is 404", async () => {
  const r = await get(mf, "results", `hasdeo-arand-2019-2025-${METHOD}`);
  assert.equal(r.status, 404);
  assert.equal(r.data.error.code, "not_found");
});

test("a corrupted object (bytes or metadata) is reported, never served, and not deleted", async () => {
  const bucket = await mf.getR2Bucket("TILES");
  const key = `corrupt-2019-2025-${METHOD}`;
  await put(mf, "results", key, ready());
  const rkey = `store/v1/results/${key}.json`;
  const good = await bucket.head(rkey);
  // bytes altered after the write (metadata still promises the original SHA-256)
  await bucket.put(rkey, JSON.stringify(ready({ summary: { kpis: { gross_loss_ha: 999 } } })), { customMetadata: good.customMetadata });
  let r = await get(mf, "results", key);
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, "store_corrupt");
  assert.ok(await bucket.head(rkey), "kept for inspection");
  // metadata that does not belong to this key
  await bucket.put(rkey, JSON.stringify(ready()), { customMetadata: { ...good.customMetadata, key: "another-key" } });
  r = await get(mf, "results", key);
  assert.equal(r.status, 409);
  // an object without store metadata at all (e.g. written by something else)
  await bucket.put(rkey, JSON.stringify(ready()));
  assert.equal((await get(mf, "results", key)).status, 409);
  // truncated JSON whose SHA-256 matches its metadata
  const cut = JSON.stringify(ready()).slice(0, 40);
  await bucket.put(rkey, cut, { customMetadata: { ...good.customMetadata, sha256: sha256(cut) } });
  assert.equal((await get(mf, "results", key)).data.error.code, "store_corrupt");
});

test("a damaged body is repaired by the next identical write (not reported as unchanged)", async () => {
  const bucket = await mf.getR2Bucket("TILES");
  const key = `repair-2019-2025-${METHOD}`;
  const doc = ready();
  assert.equal((await put(mf, "results", key, doc)).status, 201);
  const rkey = `store/v1/results/${key}.json`;
  const good = await bucket.head(rkey);
  await bucket.put(rkey, JSON.stringify(doc).replace("12.5", "99.5"), { customMetadata: good.customMetadata });   // bytes damaged, metadata intact
  assert.equal((await get(mf, "results", key)).data.error.code, "store_corrupt");
  const w = await put(mf, "results", key, doc);   // the same document, recomputed byte-identical
  assert.equal(w.status, 201, JSON.stringify(w.data));
  assert.equal(w.data.stored, true);
  const r = await get(mf, "results", key);
  assert.equal(r.status, 200);
  assert.equal(r.text, JSON.stringify(doc));
  // and an intact object is still a no-op
  assert.equal((await put(mf, "results", key, doc)).data.unchanged, true);
});

test("integrity on write: a body that does not match its declared SHA-256 is refused", async () => {
  const key = `mismatch-2019-2025-${METHOD}`;
  const w = await put(mf, "results", key, ready(), { sha: sha256("something else") });
  assert.equal(w.status, 422);
  assert.equal(w.data.error.code, "integrity_mismatch");
  const none = await put(mf, "results", key, ready(), { headers: { "x-tt-sha256": "" } });
  assert.equal(none.data.error.code, "integrity_required");
  assert.equal((await get(mf, "results", key)).status, 404, "nothing was stored");
});

test("versions: the document must carry the key's version and this Worker's method", async () => {
  // key promises one version, document carries another
  let w = await put(mf, "results", `x-2019-2025-tt-ee-2.3`, ready());
  assert.equal(w.data.error.code, "version_mismatch");
  // an older (or newer) method, consistently labelled: refused, so no outdated result is ever stored
  w = await put(mf, "results", `x-2019-2025-tt-ee-2.3`, ready({ method_version: "tt-ee-2.3" }));
  assert.equal(w.status, 409);
  assert.equal(w.data.error.code, "method_mismatch");
  w = await put(mf, "history", `x-history-2019-2025-${METHOD}`, { years: [], method_version: undefined });
  assert.equal(w.data.error.code, "version_mismatch");
  // context is versioned by its own dataset version, not the analysis method
  const ctx = { context_version: "ctx-2-abc123", terrain: {} };
  w = await put(mf, "context", "rondonia-frontier-ctx-2-abc123", ctx);
  assert.equal(w.status, 201);
  assert.deepEqual((await get(mf, "context", "rondonia-frontier-ctx-2-abc123")).data, ctx);
  assert.equal((await put(mf, "context", "rondonia-frontier-ctx-2-zzz", ctx)).data.error.code, "version_mismatch");
});

test("only deterministic outcomes are stored: ERROR / diagnostics are refused", async () => {
  const key = `err-2019-2025-${METHOD}`;
  assert.equal((await put(mf, "results", key, ready({ status: "ERROR" }))).data.error.code, "not_storable");
  assert.equal((await put(mf, "results", key, ready({ diagnostic: { stage: "x" } }))).data.error.code, "not_storable");
  assert.equal((await put(mf, "results", key, ready({ status: "UNAVAILABLE", reasonCode: "insufficient_imagery" }))).status, 201);
  assert.equal((await put(mf, "results", key, null, { text: "[1,2]" })).data.error.code, "invalid_document");
  assert.equal((await put(mf, "results", key, null, { text: "{not json" })).data.error.code, "invalid_json");
});

test("history and availability documents round-trip", async () => {
  const hist = { years: [{ year: 2016 }], periods: [], history: [], quality_years: [], method_version: METHOD, aoi_id: "x", window: [2019, 2025] };
  assert.equal((await put(mf, "history", `x-history-2019-2025-${METHOD}`, hist)).status, 201);
  assert.deepEqual((await get(mf, "history", `x-history-2019-2025-${METHOD}`)).data, hist);
  const av = { aoi_id: "x", method_version: METHOD, years: [{ year: 2018, analysable: false }] };
  assert.equal((await put(mf, "availability", `x-2025-${METHOD}`, av)).status, 201);
  assert.deepEqual((await get(mf, "availability", `x-2025-${METHOD}`)).data, av);
});

test("access: the store always needs the API token, and refuses bad names, methods and sizes", async () => {
  const key = `auth-2019-2025-${METHOD}`;
  await put(mf, "results", key, ready());
  assert.equal((await get(mf, "results", key, {})).status, 401);
  assert.equal((await get(mf, "results", key, { authorization: "Bearer wrong-token-0123456789" })).status, 401);
  // no token configured: every other route may be open for local development, the store is not
  const r = await open.dispatchFetch(`http://worker/api/store/results/${key}`);
  assert.equal(r.status, 503);
  assert.equal((await get(mf, "unknown", key)).status, 404);
  assert.equal((await get(mf, "results", "../tiles/x")).data.error.code, "invalid_key", "no path escape: an encoded ../ is refused");
  assert.equal((await get(mf, "results", "UPPER-case")).data.error.code, "invalid_key");
  const del = await mf.dispatchFetch(`http://worker/api/store/results/${key}`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(del.status, 405, "there is no delete");
  // Over the size limit: streamed without content-length, so the Worker reads it and its size check must refuse it.
  // (A declared oversize content-length is refused before reading; Miniflare's local transport resets the socket
  // while such an upload is still being sent, so that branch is not exercised here.)
  const big = JSON.stringify(ready({ pad: "x".repeat(8 * 1024 * 1024) }));
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
  const r413 = await mf.dispatchFetch(`http://worker/api/store/results/big-2019-2025-${METHOD}`, {
    method: "PUT", body: stream, duplex: "half", headers: { authorization: `Bearer ${TOKEN}`, "x-tt-sha256": sha256(big) } });
  assert.equal(r413.status, 413);
  assert.equal((await get(mf, "results", `big-2019-2025-${METHOD}`)).status, 404, "nothing was stored");
});

test("without the R2 binding the store answers 503 (the backend keeps working from its own disk)", async () => {
  const r = await noR2.dispatchFetch(`http://worker/api/store/results/x-2019-2025-${METHOD}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, "store_unavailable");
});

test("tiles are unaffected: the store prefix never collides with tile keys", async () => {
  const bucket = await mf.getR2Bucket("TILES");
  const listed = await bucket.list({ prefix: `${METHOD}/` });
  assert.equal(listed.objects.length, 0, "no store object under the tile prefix");
});
