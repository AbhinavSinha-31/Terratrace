// Forest Change map tiles: layer bodies byte-identical to the Python backend's getMapId requests, R2 caching with
// deterministic keys and verified metadata, hit/miss, expired map ids, transient errors and retries, baseline
// inference, on-demand layers, single-flight map creation, map-id TTL, R2 read/write failures (R2 is only a cache).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody, pythonTiles, PNG_MAGIC, sleep } from "./harness.mjs";
import { tileCacheKey, TILE_STYLE_VERSION } from "../../forest-js/src/forest/layers.js";
import { METHOD_VERSION } from "../../forest-js/src/forest/science.js";

const fake = new FakeEarthEngine();
const sv = loadCase("01-sv-real-recorded");
const py = pythonTiles();
const pySha = (kind, year, baseline = null) => py.layers.find((l) => l.kind === kind && l.year === year && (l.baseline ?? null) === baseline)?.wire_sha256;
const AID = "silent-valley";
let mf, c;
const tile = (kind, year, z, x, y, q = "") => c.get(`/api/tiles/${AID}/${kind}/${year}/${z}/${x}/${y}${q}`);
const head = (key) => c.get(`/__test/r2/head?key=${encodeURIComponent(key)}`).then((r) => r.data);
async function layersBuilt(pred = () => true, timeoutMs = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const ls = await c.layers(AID, "layers");
    if (ls.length && ls.filter(pred).every((l) => l.built)) return ls;
    if (Date.now() - t0 > timeoutMs) throw new Error(`layers not built: ${JSON.stringify(ls)}`);
    await sleep(50);
  }
}
async function untilReady(fn, timeoutMs = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const r = await fn();
    if (r.status !== 503 || Date.now() - t0 > timeoutMs) return r;
    await sleep(60);
  }
}

before(async () => {
  mf = makeWorker(fake, { vars: { MAPID_TTL_MS: 6000, MAP_ERROR_HOLD_MS: 1500 } });
  c = new Client(mf);
  fake.load(sv.calls);
  const r = await c.post("/api/jobs/forest-change", caseBody(sv));
  const s = await c.waitTerminal(r.data.jobId);
  assert.equal(s.status, "READY");
});
after(async () => { await mf?.dispose(); });

test("READY registers the result's layers; every built body is byte-identical to Python's getMapId request", async () => {
  const ls = await layersBuilt();
  const keys = ls.map((l) => l.key).sort();
  // the case-01 result advertises imagery 2018–2025, forest 2019–2025 and change 2019→2025; the window's NDVI-change
  // layer (whose URL the frontend builds itself) is prepared with them
  assert.ok(keys.includes("imagery/2018") && keys.includes("forest/2025") && keys.includes("change:2019/2025") && keys.includes("ndvi_change:2019/2025"), keys.join(" "));
  let compared = 0;
  for (const l of ls) {
    const want = pySha(l.kind, l.year, l.baseline);
    if (!want) continue;
    assert.equal(l.wire_sha256, want, `${l.key} body differs from Python's`);
    compared++;
  }
  assert.equal(compared, ls.length, "every registered layer has a Python-recorded body");
  const info = await c.layers(AID, "info");
  assert.deepEqual(info.windows, [[2019, 2025]]);
});

test("layer builds run as one chain in map order: change, NDVI change, comparison year, baseline year, newest first", async () => {
  const ls = (await layersBuilt()).slice().sort((a, b) => a.built_ms - b.built_ms);
  const order = ls.map((l) => l.key);
  assert.deepEqual(order.slice(0, 6), ["change:2019/2025", "ndvi_change:2019/2025", "forest/2025", "imagery/2025", "forest/2019", "imagery/2019"], order.join(" "));
  assert.deepEqual(order.slice(6), ["forest/2024", "imagery/2024", "forest/2023", "imagery/2023", "forest/2022", "imagery/2022", "forest/2021", "imagery/2021", "forest/2020", "imagery/2020", "imagery/2018"]);
  // one build at a time: each layer is queued only after the previous one was built
  for (let i = 1; i < ls.length; i++) assert.ok(ls[i].enqueued_ms >= ls[i - 1].built_ms, `${ls[i].key} queued before ${ls[i - 1].key} was built`);
});

test("NDVI change of the analysed window: ready with the result — the first tile is served directly (no 503)", async () => {
  const r = await tile("ndvi_change", 2025, 11, 1450, 960, "?baseline=2019");
  assert.equal(r.status, 200);
  assert.ok(r.data.subarray(0, 8).equals(PNG_MAGIC));
  assert.equal(fake.mapsCreated.at(-1).sha, pySha("ndvi_change", 2025, 2019), "Python's ndvi_change 2019→2025 getMapId body");
});

test("miss → Earth Engine tile → R2 with verifiable metadata; then hit without Earth Engine", async () => {
  const before = { ...fake.counts };
  const r = await tile("imagery", 2020, 11, 1450, 960);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-tt-tile-cache"), "miss");
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.equal(r.headers.get("cache-control"), "public, max-age=3600");
  assert.ok(r.data.subarray(0, 8).equals(PNG_MAGIC));
  assert.equal(fake.counts.maps - before.maps, 1);
  const map = fake.mapsCreated.at(-1);
  assert.equal(map.sha, pySha("imagery", 2020), "the map Earth Engine rendered is Python's imagery-2020 request");
  assert.equal(r.data.subarray(8).toString(), `${map.name}|11/1450/960`);
  const key = tileCacheKey("imagery", AID, 2020, 11, 1450, 960);
  assert.equal(key, `${METHOD_VERSION}/${TILE_STYLE_VERSION}/silent-valley/imagery/2020/11/1450/960`);
  const h = await head(key);
  assert.deepEqual({ ...h.customMetadata, fetchedAt: "-" }, {
    method: METHOD_VERSION, style: TILE_STYLE_VERSION, aid: AID, layer: "imagery", year: "2020", zxy: "11/1450/960",
    mapRequestSha256: pySha("imagery", 2020), mapName: map.name, fetchedAt: "-", eeContentType: "image/png",
  });
  const tilesBefore = fake.counts.tiles;
  const r2 = await tile("imagery", 2020, 11, 1450, 960);
  assert.equal(r2.headers.get("x-tt-tile-cache"), "hit");
  assert.ok(r2.data.equals(r.data));
  assert.equal(fake.counts.tiles, tilesBefore, "a hit makes no Earth Engine request");
  // another tile of the same layer reuses the map id (no new maps.create)
  const mapsBefore = fake.counts.maps;
  assert.equal((await tile("imagery", 2020, 11, 1451, 960)).status, 200);
  assert.equal(fake.counts.maps, mapsBefore);
});

test("change layer without ?baseline resolves to the READY event window's baseline (2019)", async () => {
  const r = await tile("change", 2025, 11, 1450, 960);
  assert.equal(r.status, 200);
  assert.equal(fake.mapsCreated.at(-1).sha, pySha("change", 2025, 2019));
  assert.ok(await head(tileCacheKey("change:2019", AID, 2025, 11, 1450, 960)));
});

test("on-demand layers (not in the result): the first tile waits for the Queue build, then Python-identical", async () => {
  for (const [kind, year, baseline] of [["change", 2025, 2018], ["ndvi_change", 2021, 2016], ["imagery", 1990, null], ["imagery", 2010, null], ["forest", 2018, null]]) {
    const q = baseline ? `?baseline=${baseline}` : "";
    const first = await tile(kind, year, 10, 725, 480, q);
    assert.equal(first.status, 200, `${kind} ${year}: ${JSON.stringify(first.data?.error ?? null)}`);
    assert.ok(first.data.subarray(0, 8).equals(PNG_MAGIC));
    assert.equal(fake.mapsCreated.at(-1).sha, pySha(kind, year, baseline), `${kind} ${year} ${baseline}`);
  }
});

test("layer rules: pre-2016 forest/change withheld, unknown kind/year/tile → 404, bad baseline → 422", async () => {
  assert.equal((await tile("forest", 2010, 10, 1, 1)).status, 404);
  assert.equal((await tile("change", 2025, 10, 1, 1, "?baseline=2010")).status, 404);
  assert.equal((await tile("change", 2019, 10, 1, 1, "?baseline=2025")).status, 404);
  assert.equal((await tile("canopy", 2020, 10, 1, 1)).status, 404);
  const thisYear = new Date().getUTCFullYear();   // was a fixed 2026, which stopped being the current year on 2027-01-01
  assert.equal((await tile("imagery", thisYear, 10, 1, 1)).status, 404, "the current year has no annual composite");
  assert.equal((await tile("imagery", 2020, 3, 8, 1)).status, 404, "x outside the zoom level");
  assert.equal((await tile("imagery", 2020, 25, 1, 1)).status, 404);
  assert.equal((await tile("imagery", 2020, 10, 1, 1, "?baseline=abc")).status, 422);
  assert.equal((await c.get("/api/tiles/unknown-area/imagery/2020/10/1/1")).status, 404);
  // a change year with no READY window and no ?baseline cannot be resolved
  assert.equal((await tile("change", 2024, 10, 1, 1)).status, 404);
});

test("expired map id: Earth Engine rejects the tile → map re-created from the stored body → served", async () => {
  await tile("imagery", 2021, 9, 362, 240);
  const old = fake.mapsCreated.at(-1);
  fake.expired.add(old.name);
  const r = await tile("imagery", 2021, 9, 363, 240);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-tt-tile-cache"), "miss");
  const fresh = fake.mapsCreated.at(-1);
  assert.notEqual(fresh.name, old.name);
  assert.equal(fresh.sha, old.sha, "the same Python-identical body, re-posted");
  assert.equal((await head(tileCacheKey("imagery", AID, 2021, 9, 363, 240))).customMetadata.mapName, fresh.name);
  const l = (await c.layers(AID, "layers")).find((x) => x.key === "imagery/2021");
  assert.equal(l.map_creates, 2);
});

test("transient tile errors back off and retry; persistent failure → 503 and nothing cached", async () => {
  await tile("imagery", 2022, 9, 362, 240);   // map exists
  fake.tileFaults.push(503, 502, { status: 429, headers: { "retry-after": "1" } });
  const t0 = fake.counts.tiles;
  const r = await tile("imagery", 2022, 9, 363, 240);
  assert.equal(r.status, 200);
  assert.equal(fake.counts.tiles - t0, 4);
  for (let i = 0; i < 5; i++) fake.tileFaults.push(500);
  const bad = await tile("imagery", 2022, 9, 364, 240);
  assert.equal(bad.status, 503);
  assert.equal(bad.headers.get("retry-after"), "5");
  assert.equal(bad.data.error.code, "tiles_unavailable");
  assert.equal(await head(tileCacheKey("imagery", AID, 2022, 9, 364, 240)), null);
  // a non-retryable status (e.g. 418) fails at once, also uncached
  fake.tileFaults.push(418);
  assert.equal((await tile("imagery", 2022, 9, 365, 240)).status, 503);
});

test("a cached object whose metadata does not match its key is never served", async () => {
  const key = tileCacheKey("imagery", AID, 2023, 9, 362, 240);
  await c.post("/__test/r2/put", { key, text: "WRONG", customMetadata: { method: METHOD_VERSION, style: TILE_STYLE_VERSION, aid: AID, layer: "forest", year: "2023", zxy: "9/362/240" } });
  const r = await tile("imagery", 2023, 9, 362, 240);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-tt-tile-cache"), "miss");
  assert.ok(r.data.subarray(0, 8).equals(PNG_MAGIC));
  assert.equal((await head(key)).customMetadata.layer, "imagery");
});

test("single flight: concurrent first requests for one layer share one maps.create", async () => {
  const before = fake.counts.maps;
  const rs = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => tile("forest", 2023, 9, 362 + i, 240)));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  assert.equal(fake.counts.maps - before, 1);
});

test("definitive maps.create refusal (403, as seen live): held — not re-posted on every tile — then retried", async () => {
  fake.mapFaults.push({ status: 403, message: "Permission 'earthengine.maps.create' denied on resource 'projects/test-project' (or it may not exist)." });
  const before = fake.counts.maps;
  const r1 = await tile("imagery", 2019, 9, 362, 240);
  assert.equal(r1.status, 503);
  assert.equal(r1.data.error.code, "tiles_unavailable");
  for (let i = 0; i < 5; i++) {
    const r = await tile("imagery", 2019, 9, 363 + i, 240);
    assert.equal(r.status, 503);
    assert.ok(Number(r.headers.get("retry-after")) >= 1);
  }
  assert.equal(fake.counts.maps - before, 1, "one maps.create for six tile requests");
  const l = (await c.layers(AID, "layers")).find((x) => x.key === "imagery/2019");
  assert.equal(l.map_error, "ee_permission_denied");
  await sleep(1700);   // MAP_ERROR_HOLD_MS = 1500 here (60 s in production)
  const ok = await tile("imagery", 2019, 9, 362, 240);
  assert.equal(ok.status, 200, "after the hold the layer is retried; the refusal is not permanent");
  assert.equal(fake.counts.maps - before, 2);
});

test("transient maps.create failure (503) is not held: the next request retries at once", async () => {
  fake.mapFaults.push({ status: 503, statusText: "UNAVAILABLE" });
  assert.equal((await tile("forest", 2020, 9, 362, 240)).status, 503);
  assert.equal((await tile("forest", 2020, 9, 362, 240)).status, 200);
});

test("R2 read failure: treated as a miss — tile served from Earth Engine and stored; then a hit", async () => {
  await tile("imagery", 2021, 9, 362, 240);   // map exists
  await c.post("/__test/r2/fault", { get: 1 });
  const t0 = fake.counts.tiles;
  const r = await tile("imagery", 2021, 9, 370, 240);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-tt-tile-cache"), "miss");
  assert.ok(r.data.subarray(0, 8).equals(PNG_MAGIC));
  assert.equal(fake.counts.tiles - t0, 1);
  assert.equal((await head(tileCacheKey("imagery", AID, 2021, 9, 370, 240))).customMetadata.zxy, "9/370/240");
  const again = await tile("imagery", 2021, 9, 370, 240);
  assert.equal(again.headers.get("x-tt-tile-cache"), "hit");
  assert.ok(again.data.equals(r.data));
  assert.equal(fake.counts.tiles - t0, 1, "the hit did not call Earth Engine");
});

test("R2 write failure: the Earth Engine tile is still served (\"unstored\"), nothing cached; the next request stores it", async () => {
  await c.post("/__test/r2/fault", { put: 1 });
  const key = tileCacheKey("imagery", AID, 2021, 9, 371, 240);
  const r = await tile("imagery", 2021, 9, 371, 240);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-tt-tile-cache"), "unstored");
  assert.ok(r.data.subarray(0, 8).equals(PNG_MAGIC));
  assert.equal(await head(key), null);
  const r2 = await tile("imagery", 2021, 9, 371, 240);
  assert.equal(r2.headers.get("x-tt-tile-cache"), "miss");
  assert.ok(r2.data.equals(r.data));
  assert.equal((await tile("imagery", 2021, 9, 371, 240)).headers.get("x-tt-tile-cache"), "hit");
});

test("map id TTL: an old map id is replaced before use", async () => {
  await tile("forest", 2024, 9, 362, 240);
  const first = fake.mapsCreated.at(-1).name;
  await sleep(6500);   // MAPID_TTL_MS = 6000 in this test runtime (3 h in production)
  await tile("forest", 2024, 9, 363, 240);
  assert.notEqual(fake.mapsCreated.at(-1).name, first);
  const list = (await c.get("/__test/r2/list")).data;
  console.log(JSON.stringify({ r2Objects: list.n, r2Bytes: list.bytes, mapsCreated: fake.counts.maps, tileFetches: fake.counts.tiles }));
});
