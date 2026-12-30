// Browser → backend (Worker mode) → staging Worker → Earth Engine, end to end, against a LOCAL backend started with
// TT_FOREST_WORKER_URL / TT_FOREST_WORKER_TOKEN. Makes the browser's own calls (with its Origin header).
//
//   node scripts/proxy_e2e.mjs --backend http://127.0.0.1:8002 --backend-log <uvicorn log> [--tile z/x/y]   (pick a tile not yet in R2)
//
// The Worker token is read from the local staging file only to (a) check the Worker side directly and (b) prove it never
// appears in any backend response. It is never printed.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { tileCacheKey } from "../../forest-js/src/forest/layers.js";
import { TOKEN_FILE, INFO_FILE, wrangler } from "./staging_deploy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const BACKEND = arg("--backend", "http://127.0.0.1:8002");
const BACKEND_LOG = arg("--backend-log");
const OUT = join(ROOT, "out", "staging", "proxy");
mkdirSync(OUT, { recursive: true });
const ORIGIN = "http://localhost:5173";
const info = JSON.parse(readFileSync(INFO_FILE, "utf8"));
const TOKEN = readFileSync(TOKEN_FILE, "utf8").trim();
const BUCKET = "terratrace-forest-staging";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 16);
const report = { startedAt: new Date().toISOString(), backend: BACKEND, checks: [] };
const check = (name, pass, detail) => { report.checks.push({ name, pass: Boolean(pass), detail }); say(`${pass ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`); };
const bodies = [];   // every backend response body, scanned for the token at the end

async function be(method, path, body) {
  const t0 = Date.now();
  const r = await fetch(BACKEND + path, { method, signal: AbortSignal.timeout(150_000), headers: { origin: ORIGIN, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const raw = Buffer.from(await r.arrayBuffer());
  bodies.push(raw);
  let data = raw; try { data = JSON.parse(raw.toString("utf8")); } catch { /* binary */ }
  return { status: r.status, headers: r.headers, data, raw, ms: Date.now() - t0 };
}
async function worker(path) {
  const r = await fetch(info.url + path, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(150_000) });
  const raw = Buffer.from(await r.arrayBuffer());
  let data = raw; try { data = JSON.parse(raw.toString("utf8")); } catch { /* binary */ }
  return { status: r.status, cache: r.headers.get("x-tt-tile-cache"), data, raw };
}
const workerJobsInLog = () => (BACKEND_LOG && existsSync(BACKEND_LOG) ? [...readFileSync(BACKEND_LOG, "utf8").matchAll(/Forest Worker job (j-[0-9a-f]+) for (\S+) (\d+)-(\d+)/g)].map((m) => ({ jobId: m[1], aid: m[2], b: +m[3], c: +m[4] })) : []);
async function pollJob(id, timeoutMs = 330_000) {
  const t0 = Date.now(), stages = [];
  for (;;) {
    const j = (await be("GET", `/api/analysis-jobs/${id}`)).data;
    if (stages.at(-1) !== j.stage) stages.push(j.stage);
    if (!["QUEUED", "PROCESSING"].includes(j.status)) return { j, stages, ms: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) return { j, stages, ms: Date.now() - t0, timedOut: true };
    await sleep(2000);
  }
}

// ------------------------------------------------------------------ wrangler tail (Worker CPU during this run)
const WR = (() => { for (const base of [join(ROOT, "node_modules") + "/", process.env.TT_TOOLS_DIR + "/"]) { try { return join(dirname(createRequire(base).resolve("wrangler/package.json")), "bin", "wrangler.js"); } catch { /* next */ } } throw new Error("wrangler not found"); })();
const events = [];
let buf = "";
const tail = spawn(process.execPath, [WR, "tail", info.worker, "--format", "json"], { cwd: ROOT, env: { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" } });
tail.stdout.setEncoding("utf8");
tail.stdout.on("data", (c) => {
  buf += c;
  for (;;) {
    const s = buf.indexOf("{"); if (s < 0) { buf = ""; return; }
    let d = 0, q = false, esc = false, end = -1;
    for (let i = s; i < buf.length; i++) { const ch = buf[i]; if (q) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') q = false; continue; } if (ch === '"') q = true; else if (ch === "{") d++; else if (ch === "}" && --d === 0) { end = i; break; } }
    if (end < 0) { buf = buf.slice(s); return; }
    try { events.push(JSON.parse(buf.slice(s, end + 1))); } catch { /* skip */ }
    buf = buf.slice(end + 1);
  }
});

const tmp = mkdtempSync(join(tmpdir(), "tt-proxy-e2e-"));
const r2get = (key, file) => { const r = wrangler(["r2", "object", "get", `${BUCKET}/${key}`, "--file", join(tmp, file), "--remote"], { quiet: true }); try { return r.ok ? readFileSync(join(tmp, file)) : null; } catch { return null; } };
try {
  await sleep(4000);
  // 1 ── backend up, Worker mode, CORS for the frontend origin
  const h = await be("GET", "/api/health");
  check("backend health 200; analysis ready; CORS allows the frontend origin", h.status === 200 && h.headers.get("access-control-allow-origin") === ORIGIN, { status: h.status, analysis: h.data?.analysis?.status, acao: h.headers.get("access-control-allow-origin") });

  // 2 ── the browser's analysis flow: POST job → poll → READY envelope
  const before = workerJobsInLog().length;
  const t0 = Date.now();
  const created = await be("POST", "/api/analysis-jobs", { aoi_id: "silent-valley", baseline: 2018, comparison: 2025 });
  check("POST /api/analysis-jobs returns at once with a job id", created.status === 200 && /^[0-9a-f]{16}$/.test(created.data.job_id) && created.ms < 5000, { status: created.status, ms: created.ms });
  const p = await pollJob(created.data.job_id);
  report.primary = { jobId: created.data.job_id, wallMs: Date.now() - t0, stages: p.stages, status: p.j.status, publicStages: p.j.stages };
  writeFileSync(join(OUT, "envelope.json"), JSON.stringify(p.j.result, null, 1));
  const wj = workerJobsInLog().slice(before);
  report.primary.workerJobs = wj;
  check("analysis READY through backend → Worker (real Earth Engine)", p.j.status === "READY" && p.j.result?.analysisStatus === "READY", { status: p.j.status, wallS: Math.round((Date.now() - t0) / 1000), stages: p.stages });
  check("the backend ran it on the Worker (one Worker job for this analysis)", wj.length === 1 && wj[0].aid === "silent-valley" && wj[0].b === 2018 && wj[0].c === 2025, wj);
  if (wj[0]) {
    const m = (await worker(`/api/jobs/${wj[0].jobId}/metrics`)).data;
    report.primary.workerMetrics = m;
    check("Worker job: 4 Earth Engine requests (Python's), Queue steps, DO state", m.eeRequests === 4 && m.messagesSent > 4 && m.databaseBytes > 0, { eeRequests: m.eeRequests, localSteps: m.localSteps, messagesSent: m.messagesSent, eeMs: m.eeMs });
  }
  check("progress: real public stages reported while it ran", p.stages.includes("PREPARING_IMAGERY") && p.stages.includes("DETECTING_CHANGE"), p.stages);

  // 3 ── tiles through the backend: Worker MISS → R2, then HIT
  const env = p.j.result || {};
  const tpls = [...new Set(JSON.stringify(env).match(/\/api\/tiles\/[^"]+/g) || [])];
  const forestTpl = tpls.find((t) => t.includes("/forest/2025/"));
  const [z, x, y] = arg("--tile", "12/2916/1923").split("/").map(Number);   // pick an uncached tile per run so the MISS is real
  const key = tileCacheKey("forest", "silent-valley", 2025, z, x, y);
  const path = forestTpl?.replace("{z}", z).replace("{x}", x).replace("{y}", y);
  check("envelope advertises backend tile templates (/api/tiles/...), never the Worker URL", !!forestTpl && !JSON.stringify(env).includes("workers.dev"), forestTpl);
  const pre = r2get(key, "pre.bin");
  check("tile key absent from R2 before the test", pre === null, key);
  const t1 = await be("GET", path);
  const isPng = t1.raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  check("tile via backend: 200 image/png (Worker fetched it from Earth Engine)", t1.status === 200 && isPng && t1.headers.get("content-type") === "image/png", { status: t1.status, bytes: t1.raw.length, ms: t1.ms });
  const stored = r2get(key, "stored.bin");
  check("Worker MISS stored the tile in R2, byte-identical to what the backend served", stored !== null && stored.equals(t1.raw), { served: sha(t1.raw), stored: stored ? sha(stored) : null });
  const t2 = await be("GET", path);
  check("same tile again via backend: served from the backend's tile cache (identical)", t2.status === 200 && t2.raw.equals(t1.raw), { ms: t2.ms });
  // The Worker now answers this tile from R2. NOTE: a running backend also keeps the last 512 tiles in memory
  // (services/tiles.py _memory), so deleting its disk file does NOT make it ask the Worker again. The backend→Worker
  // R2 HIT path is proven with a backend PROCESS whose caches are empty (restart it with a fresh TT_CACHE_DIR, then
  // GET this tile with a wrangler tail running: one Worker invocation, 200, sub-second wall = R2 hit; a miss needs EE).
  const direct = await worker(path);
  check("Worker answers the stored tile from R2 (HIT), byte-identical to what the backend served", direct.cache === "hit" && direct.raw.equals(t1.raw), { workerCache: direct.cache });

  // 4 ── cancellation through the backend reaches the Worker job
  const before2 = workerJobsInLog().length;
  const cj = await be("POST", "/api/analysis-jobs", { aoi_id: "silent-valley", baseline: 2019, comparison: 2024 });
  let wj2 = [];
  for (let k = 0; k < 60 && !wj2.length; k++) { await sleep(500); wj2 = workerJobsInLog().slice(before2); }
  await sleep(3000);
  const cancel = await be("POST", `/api/analysis-jobs/${cj.data.job_id}/cancel`);
  let ws = null;
  for (let k = 0; k < 20; k++) { await sleep(1000); ws = wj2[0] ? (await worker(`/api/jobs/${wj2[0].jobId}`)).data : null; if (ws?.status === "CANCELLED") break; }
  const wm = wj2[0] ? (await worker(`/api/jobs/${wj2[0].jobId}/metrics`)).data : null;
  report.cancel = { backendJob: cj.data.job_id, workerJob: wj2[0]?.jobId, backend: cancel.data?.status, worker: ws?.status, workerStep: ws?.step, eeRequests: wm?.eeRequests };
  check("cancel via backend: backend CANCELLED and the Worker job CANCELLED too", cancel.data?.status === "CANCELLED" && ws?.status === "CANCELLED", report.cancel);

  // 5 ── no secret in any backend response
  const leaked = bodies.some((b) => b.includes(Buffer.from(TOKEN)));
  check("the Worker token appears in no backend response body", !leaked, { responsesScanned: bodies.length });
} catch (e) {
  report.error = String(e?.stack || e);
  check("run completed without an unexpected error", false, String(e?.message || e));
} finally {
  await sleep(8000);
  tail.kill();
  rmSync(tmp, { recursive: true, force: true });
  const q = events.filter((e) => e.event?.queue && typeof e.cpuTime === "number").map((e) => e.cpuTime).sort((a, b) => a - b);
  const all = events.filter((e) => typeof e.cpuTime === "number").map((e) => e.cpuTime).sort((a, b) => a - b);
  const pct = (xs, p) => xs.length ? xs[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)] : null;
  report.workerCpu = { invocations: all.length, p50: pct(all, 50), p95: pct(all, 95), max: all.at(-1) ?? null, over10: all.filter((x) => x > 10).length,
    queue: { n: q.length, p50: pct(q, 50), p95: pct(q, 95), max: q.at(-1) ?? null, over10: q.filter((x) => x > 10).length }, nonOk: events.filter((e) => e.outcome && e.outcome !== "ok").length };
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 1));
  const failed = report.checks.filter((c) => !c.pass);
  console.log(`\nchecks: ${report.checks.length - failed.length}/${report.checks.length} passed${failed.length ? " — FAILED: " + failed.map((c) => c.name).join(" | ") : ""}`);
  console.log("Worker CPU during this run:", JSON.stringify(report.workerCpu));
  process.exit(failed.length ? 1 : 0);
}
