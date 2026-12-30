// LIVE end-to-end run of the Forest Change Worker against real Earth Engine (local Miniflare; nothing is deployed).
//
//   EE_SA_KEY_PATH=<service-account key file, outside the repository>  node scripts/live_sv.mjs [--out out/live-sv]
//
// 1. Silent Valley 2018–2025 submitted over HTTP; runs through Queue → consumer → ForestJob DO, real value:compute.
// 2. Restart: the runtime is disposed after the first Earth Engine answer and recreated over the same storage.
// 3. Failure recovery: the first attempt of Earth Engine request #3 is answered with a synthetic 503 (never sent).
// 4. Result fetched; real map tiles (imagery / forest / change) fetched through R2: miss, then hit.
// 5. Cancellation: a second job (2019–2024) is cancelled while its first Earth Engine request is in flight.
// 6. Usage recorded: Earth Engine requests/bytes, token requests, queue messages, DO storage, R2 objects.
// Every value:compute answer is saved verbatim (out/…/ee/) so scripts/compare_live.mjs can replay it through the
// UNCHANGED Python implementation. The key is read into memory only and handed to the local runtime as a binding; it
// is never printed or written. Requests are serial (one job at a time) to spare the Earth Engine quota.
import { readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { tool } from "./build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const argOut = process.argv.indexOf("--out");
const OUT = join(ROOT, argOut > 0 ? process.argv[argOut + 1] : "out/live-sv");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ------------------------------------------------------------------------------------------------ credentials
const keyPath = process.env.EE_SA_KEY_PATH;
if (!keyPath) { console.error("EE_SA_KEY_PATH is not set in this process — stopping (no other key location is searched)."); process.exit(2); }
let sa;
try { sa = JSON.parse(readFileSync(keyPath, "utf8")); } catch { console.error("The service-account key could not be read — stopping."); process.exit(2); }
if (sa.type !== "service_account" || !sa.client_email || !/^-----BEGIN PRIVATE KEY-----/.test(sa.private_key || "")) { console.error("Not a service-account key — stopping."); process.exit(2); }
say("service-account key loaded in memory (not printed)");

// ------------------------------------------------------------------------------------------------ outbound recorder
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "ee"), { recursive: true });
mkdirSync(join(OUT, "tiles"), { recursive: true });
const rec = { compute: [], token: [], maps: [], tiles: [], other: [] };
const inject = { computeFailOnce: new Set([2]) };   // request index (0-based) whose FIRST attempt gets a synthetic 503
let computeOk = 0;
let computeInFlight = 0;
const PASS_HEADERS = ["content-type", "retry-after", "cache-control"];

async function outbound(req) {
  const url = new URL(req.url);
  const body = req.method === "POST" ? await req.text() : undefined;
  const kind = url.hostname === "oauth2.googleapis.com" ? "token"
    : url.pathname.endsWith("/value:compute") ? "compute"
      : /\/maps$/.test(url.pathname) ? "maps" : /\/tiles\/\d+\/\d+\/\d+$/.test(url.pathname) ? "tiles" : "other";
  const t0 = performance.now();
  if (kind === "compute" && inject.computeFailOnce.has(computeOk)) {
    inject.computeFailOnce.delete(computeOk);
    rec.compute.push({ index: computeOk, injected: 503, reqBytes: body.length });
    return new Response(JSON.stringify({ error: { code: 503, message: "synthetic 503 (test injection; not sent to Earth Engine)", status: "UNAVAILABLE" } }), { status: 503, headers: { "content-type": "application/json" } });
  }
  if (kind === "other") { rec.other.push({ host: url.hostname }); return new Response("blocked by the live harness", { status: 599 }); }
  if (kind === "compute") computeInFlight++;
  let r, buf;
  try {
    r = await fetch(req.url, { method: req.method, headers: req.headers, body });
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    rec[kind].push({ exception: e?.name, cause: e?.cause?.code, ms: Math.round(performance.now() - t0) });   // network-level failure
    throw e;
  } finally { if (kind === "compute") computeInFlight--; }
  const ms = Math.round(performance.now() - t0);
  if (kind === "token") rec.token.push({ status: r.status, ms });                       // the token itself is never kept
  else if (kind === "compute") {
    const pre = '{"expression": ';
    const wire = body.startsWith(pre) && body.endsWith("}") ? body.slice(pre.length, -1) : null;
    const entry = { index: computeOk, status: r.status, ms, reqBytes: body.length, resBytes: buf.length, wireSha256: wire && sha256(wire) };
    if (r.ok) { writeFileSync(join(OUT, "ee", `res_${computeOk}.raw.json`), buf); computeOk++; }
    else entry.error = buf.toString("utf8").slice(0, 300);
    rec.compute.push(entry);
  } else if (kind === "maps") rec.maps.push({ status: r.status, ms, bodySha256: sha256(body), reqBytes: body.length });
  else rec.tiles.push({ status: r.status, ms, bytes: buf.length, contentType: r.headers.get("content-type"), path: url.pathname.replace(/^\/v1\/projects\/[^/]+\/maps\/[^/]+/, "…") });
  const headers = new Headers();
  for (const h of PASS_HEADERS) if (r.headers.get(h)) headers.set(h, r.headers.get(h));
  return new Response(buf, { status: r.status, headers });
}

// ------------------------------------------------------------------------------------------------ runtime
const { Miniflare } = tool("miniflare");
const code = readFileSync(join(ROOT, "dist", "worker.js"), "utf8");
const PERSIST = mkdtempSync(join(tmpdir(), "tt-live-sv-"));   // local DO / Queue / R2 storage (outside the synced folder)
const vars = { EE_PROJECT: "terratrace-509821", STEP_BUDGET: "3", TT_EXPOSE_METRICS: "1", RETRY_BASE_S: "2", WATCHDOG_MS: "5000" };
const boot = () => new Miniflare({
  resourcePersistencePath: PERSIST,
  workers: [{
    config: {
      name: "forest", compatibilityDate: "2026-12-01",
      manifest: { mainModule: "worker.js", modulesRoot: "/", modules: { "worker.js": { type: "esm", contents: code } } },
      exports: { ForestJob: { type: "durable-object", storage: "sqlite" }, AoiLayers: { type: "durable-object", storage: "sqlite" } },
      triggers: [{ type: "queue", name: "tt-forest-steps", maxBatchSize: 1, maxBatchTimeout: 1, maxRetries: 10 }],
      env: {
        FOREST_JOB: { type: "durable-object", worker: "forest", exportName: "ForestJob" },
        AOI_LAYERS: { type: "durable-object", worker: "forest", exportName: "AoiLayers" },
        FOREST_STEPS: { type: "queue", name: "tt-forest-steps" },
        TILES: { type: "r2", name: "tt-forest-tiles" },
        EE_SA_EMAIL: { type: "text", value: sa.client_email },
        EE_SA_PRIVATE_KEY: { type: "text", value: sa.private_key },
        ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, { type: "text", value: v }])),
      },
    },
    dev: { outboundService: { type: "fetcher", handler: outbound } },
  }],
});
let mf = boot();
const api = async (method, path, body, headers = {}) => {
  const r = await mf.dispatchFetch(`http://forest${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = r.headers.get("content-type") || "";
  return { status: r.status, headers: r.headers, data: ct.startsWith("application/json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};
const status = (id) => api("GET", `/api/jobs/${id}`).then((r) => r.data);

const report = { startedAt: new Date().toISOString(), project: vars.EE_PROJECT, stepBudget: Number(vars.STEP_BUDGET) };
try {
  const input = JSON.parse(readFileSync(join(ROOT, "..", "forest-js", "parity", "out", "01-sv-real-recorded", "input.json"), "utf8"));
  const today = new Date().toISOString().slice(0, 10);
  const job = { geometry: input.geometry, name: input.name, analysisId: "silent-valley", baselineYear: 2018, comparisonYear: 2025, scope: "window" };

  // 1 ── submit
  const t0 = Date.now();
  const created = await api("POST", "/api/jobs/forest-change", job, { "Idempotency-Key": `live-sv-2018-2025-${report.startedAt}` });
  if (created.status !== 202) throw new Error(`submit failed: ${created.status} ${JSON.stringify(created.data)}`);
  const id = created.data.jobId;
  say("submitted", id);

  // 2 ── restart after the first Earth Engine answer
  for (;;) {
    const m = (await api("GET", `/api/jobs/${id}/metrics`)).data;
    if (m.eeRequests >= 1) break;
    if (Date.now() - t0 > 600_000) throw new Error("no first Earth Engine answer within 10 min");
    await sleep(100);
  }
  const atKill = await status(id);
  say(`restart: disposing the runtime at version ${atKill.version} (${atKill.step})`);
  await mf.dispose();
  await sleep(1000);
  mf = boot();
  const afterBoot = await status(id);
  say(`restart: recreated; job at version ${afterBoot.version}, status ${afterBoot.status}`);
  report.restart = { versionAtKill: atKill.version, stepAtKill: atKill.step, versionAfterRestart: afterBoot.version, statusAfterRestart: afterBoot.status, stateSurvived: afterBoot.version === atKill.version };

  // 3 ── run to the end
  let s;
  for (;;) {
    s = await status(id);
    if (["READY", "ERROR", "CANCELLED"].includes(s.status)) break;
    if (Date.now() - t0 > 900_000) throw new Error("job did not finish within 15 min");
    await sleep(250);
  }
  report.job = { jobId: id, status: s.status, resultStatus: s.resultStatus, error: s.error, wallMs: Date.now() - t0, stages: s.stages };
  say(`job ${s.status} (${s.resultStatus ?? s.error?.code}) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  report.jobMetrics = (await api("GET", `/api/jobs/${id}/metrics`)).data;
  try {
    const ns = await mf.getDurableObjectNamespace("FOREST_JOB");
    report.jobEvents = (await ns.get(ns.idFromName(id)).eventLog()).map((e) => ({ v: e.version, type: e.type, detail: e.type === "retry_scheduled" || e.type === "watchdog_requeue" ? e.detail : undefined }));
  } catch (e) { report.jobEvents = `unavailable: ${e?.message}`; }
  if (s.status !== "READY") throw new Error(`job ended ${s.status}: ${JSON.stringify(s.error)}`);
  const result = await api("GET", `/api/jobs/${id}/result`);
  writeFileSync(join(OUT, "result.json"), JSON.stringify(result.data, null, 1));
  report.today = today;
  report.calls = rec;
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 1));

  // 4 ── tiles: the tile containing the Silent Valley centre at z=12 (and its east neighbour)
  const [lon, lat] = [76.47, 11.11];
  const z = 12, n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
  report.tiles = [];
  for (const [kind, year, q] of [["imagery", 2025, ""], ["forest", 2025, ""], ["change", 2025, ""], ["imagery", 2018, ""]]) {
    for (const [tx, pass] of [[x, "first"], [x, "again"], [x + 1, "neighbour"]]) {
      let r; const tt = Date.now();
      // retry only while the layer body is being built ("being prepared"); any other 503 is recorded as it is
      for (let k = 0; k < 60; k++) {
        r = await api("GET", `/api/tiles/silent-valley/${kind}/${year}/${z}/${tx}/${y}${q}`);
        if (!(r.status === 503 && /being prepared/.test(r.data?.error?.message || ""))) break;
        await sleep(500);
      }
      const isPng = Buffer.isBuffer(r.data) && r.data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const isJpeg = Buffer.isBuffer(r.data) && r.data[0] === 0xff && r.data[1] === 0xd8;
      if (r.status === 200 && pass !== "again") writeFileSync(join(OUT, "tiles", `${kind}-${year}-${z}-${tx}-${y}.${isJpeg ? "jpg" : "png"}`), r.data);
      report.tiles.push({ kind, year, z, x: tx, y, pass, status: r.status, cache: r.headers.get("x-tt-tile-cache"), bytes: r.data.length, format: isPng ? "png" : isJpeg ? "jpeg" : "other", ms: Date.now() - tt, error: r.status === 200 ? undefined : r.data?.error, retryAfter: r.headers.get("retry-after") ?? undefined });
      say(`tile ${kind}/${year}/${z}/${tx}/${y} (${pass}): ${r.status} ${r.headers.get("x-tt-tile-cache") ?? ""} ${r.data.length} B`);
    }
  }
  const bucket = await mf.getR2Bucket("TILES");
  const listed = await bucket.list({ include: ["customMetadata"] });
  report.r2 = { objects: listed.objects.length, bytes: listed.objects.reduce((a, o) => a + o.size, 0), sample: listed.objects[0] ? { key: listed.objects[0].key, customMetadata: listed.objects[0].customMetadata } : null };
  try {
    const ns = await mf.getDurableObjectNamespace("AOI_LAYERS");
    report.layers = await ns.get(ns.idFromName("silent-valley")).layers();
  } catch (e) { report.layers = `unavailable: ${e?.message}`; }

  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 1));

  // 5 ── cancellation while the first Earth Engine request of a second job is in flight
  const before = rec.compute.length;
  const second = await api("POST", "/api/jobs/forest-change", { ...job, baselineYear: 2019, comparisonYear: 2024 });
  const id2 = second.data.jobId;
  const tc = Date.now();
  while (computeInFlight === 0 && Date.now() - tc < 120_000) await sleep(10);
  const inflightSeen = computeInFlight > 0;
  const cancelled = await api("POST", `/api/jobs/${id2}/cancel`);
  say(`cancel: in-flight request seen ${inflightSeen}; status ${cancelled.data.status}`);
  while (computeInFlight > 0) await sleep(100);
  await sleep(8000);   // any step that could still run would have run by now
  const s2 = await status(id2);
  report.cancellation = {
    jobId: id2, inflightAtCancel: inflightSeen, statusAfterCancel: cancelled.data.status, statusLater: s2.status, versionAtCancel: cancelled.data.version, versionLater: s2.version,
    computeRequestsOfSecondJob: rec.compute.length - before, events: (await api("GET", `/api/jobs/${id2}/metrics`)).data.events,
  };

  report.earthEngine = {
    computeAttempts: rec.compute.length, computeOk, injectedFailures: rec.compute.filter((c) => c.injected).length,
    computeRequestBytes: rec.compute.reduce((a, c) => a + (c.reqBytes || 0), 0), computeResponseBytes: rec.compute.reduce((a, c) => a + (c.resBytes || 0), 0),
    tokenRequests: rec.token.length, mapsCreate: rec.maps.length, tileFetches: rec.tiles.length, tileBytes: rec.tiles.reduce((a, t) => a + t.bytes, 0), blockedOther: rec.other.length,
  };
  report.calls = rec;
} catch (e) {
  report.failure = String(e?.stack || e);
  console.error("LIVE RUN FAILED:", e?.message);
  process.exitCode = 1;
} finally {
  await mf.dispose().catch(() => {});
  try { rmSync(PERSIST, { recursive: true, force: true }); } catch { /* locked on Windows: left in the temp dir */ }
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 1));
  say(`report: ${join(OUT, "report.json")}`);
}
