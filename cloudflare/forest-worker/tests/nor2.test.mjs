// Staging without R2 (env "staging-no-r2"): the analysis is unaffected; tiles are fetched from Earth Engine on every
// request and served uncached ("bypass"), while the map id is still created once and reused.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { FakeEarthEngine, makeWorker, Client, loadCase, caseBody, pythonTiles, PNG_MAGIC } from "./harness.mjs";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";

const fake = new FakeEarthEngine();
const sv = loadCase("01-sv-real-recorded");
let mf, c;
before(() => { mf = makeWorker(fake, { noR2: true }); c = new Client(mf); });
after(async () => { await mf?.dispose(); });

test("no R2 binding: analysis READY and identical to Python; tiles served uncached from Earth Engine", async () => {
  fake.load(sv.calls);
  const r = await c.post("/api/jobs/forest-change", caseBody(sv));
  const s = await c.waitTerminal(r.data.jobId);
  assert.equal(s.status, "READY");
  assert.deepEqual(deepDiff(roundTrip((await c.get(`/api/jobs/${r.data.jobId}/result`)).data), sv.result), []);
  let t;
  for (let k = 0; k < 100; k++) { t = await c.get("/api/tiles/silent-valley/imagery/2025/11/1450/960"); if (t.status !== 503) break; await new Promise((x) => setTimeout(x, 50)); }
  assert.equal(t.status, 200);
  assert.equal(t.headers.get("x-tt-tile-cache"), "bypass");
  assert.ok(t.data.subarray(0, 8).equals(PNG_MAGIC));
  const tiles = fake.counts.tiles, maps = fake.counts.maps;
  const again = await c.get("/api/tiles/silent-valley/imagery/2025/11/1450/960");
  assert.equal(again.headers.get("x-tt-tile-cache"), "bypass");
  assert.equal(fake.counts.tiles, tiles + 1, "no cache: Earth Engine fetched again");
  assert.equal(fake.counts.maps, maps, "the map id is reused");
  assert.equal(fake.mapsCreated.at(-1).sha, pythonTiles().layers.find((l) => l.kind === "imagery" && l.year === 2025).wire_sha256);
});
