// Comprehensive staging E2E of the DEPLOYED Forest Change Worker — drives the existing deployment only (no deploy,
// no secret/binding changes). Real Cloudflare + real Earth Engine.
//
//   node scripts/staging_full_e2e.mjs [--out out/staging/full]
//
//   0. preflight: deployed version, bindings, secret NAMES, production Worker absent, hooks reachable, bucket private
//   1. PRIMARY: Silent Valley 2018–2025, clean (no hooks) → status transitions, Queue/DO, result vs Python references
//   2. tiles from the primary result's own templates (imagery/forest/change), at coordinates verified absent from R2:
//      MISS → object in R2 byte-identical → HIT; key format; content types; map creation per layer (tail)
//   3. disposable jobs, each separate and serial: transient fault (same inputs → result must still match Python),
//      duplicate messages (same inputs → must match), cancellation (2019–2024); idempotency + error handling
//   4. usage: tail (requests, CPU, wall by type), Queue ops, DO storage, R2 objects, Earth Engine requests
// Redeploy recovery is NOT run here (it needs a deployment). The token is read from the local file, never printed.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";
import { tileCacheKey, layerName } from "../../forest-js/src/forest/layers.js";
import { METHOD_VERSION } from "../../forest-js/src/forest/science.js";
import { TOKEN_FILE, INFO_FILE, wrangler } from "./staging_deploy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = join(ROOT, arg("--out", "out/staging/full"));
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 16);
const info = JSON.parse(readFileSync(INFO_FILE, "utf8"));
const TOKEN = readFileSync(TOKEN_FILE, "utf8").trim();
const BASE = info.url, WORKER = info.worker, BUCKET = "terratrace-forest-staging", QUEUE = "tt-forest-steps-staging";
const report = { startedAt: new Date().toISOString(), url: BASE, worker: WORKER, phases: {}, checks: [] };
const check = (phase, name, pass, detail) => { report.checks.push({ phase, name, pass: pass === null ? null : Boolean(pass), detail }); say(`${pass === null ? "NOT RUN" : pass ? "PASS" : "FAIL"}  [${phase}] ${name}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`); };
const save = () => writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 1));

async function api(method, path, body, { auth = true, headers = {} } = {}) {
  const t0 = Date.now();
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = r.headers.get("content-type") || "";
  const raw = Buffer.from(await r.arrayBuffer());
  let data = raw;
  if (ct.startsWith("application/json")) { try { data = JSON.parse(raw.toString("utf8")); } catch { /* keep raw */ } }
  return { status: r.status, headers: r.headers, ms: Date.now() - t0, data, raw };
}
const status = (id) => api("GET", `/api/jobs/${id}`).then((r) => r.data);
const metrics = (id) => api("GET", `/api/jobs/${id}/metrics`).then((r) => r.data);
async function follow(id, timeoutMs, onTick) {
  const t0 = Date.now(), transitions = [];
  let last = "";
  for (;;) {
    const s = await status(id);
    const sig = `${s.status}|${s.step ?? ""}`;
    if (sig !== last) { transitions.push({ t: Date.now() - t0, status: s.status, step: s.step ?? null, version: s.version, progress: s.progress ?? null }); last = sig; }
    if (["READY", "ERROR", "CANCELLED"].includes(s.status)) return { s, transitions, wallMs: Date.now() - t0 };
    if (onTick) { const stop = await onTick(s); if (stop) return { s, transitions, wallMs: Date.now() - t0, stopped: true }; }
    if (Date.now() - t0 > timeoutMs) return { s, transitions, wallMs: Date.now() - t0, timedOut: true };
    await sleep(1000);
  }
}
const imageInfo = (b) => (Buffer.isBuffer(b) && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? { format: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
  : Buffer.isBuffer(b) && b[0] === 0xff && b[1] === 0xd8 ? { format: "jpeg", complete: b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9 } : { format: "unknown" });
const compare = (result, p) => {
  if (!existsSync(p)) return { missing: p };
  const diffs = deepDiff(roundTrip(result), JSON.parse(readFileSync(p, "utf8")), "$", [], 50);
  const onlyDate = diffs.length > 0 && diffs.every((d) => d.startsWith("$.summary.provenance.generated_at:"));
  return { identical: diffs.length === 0, onlyGeneratedAtDiffers: onlyDate, diffs: diffs.slice(0, 10) };
};
const REF_LIVE = join(ROOT, "out", "live-sv", "result.json");                                         // = Python replay of the same EE answers
const REF_PY = join(ROOT, "..", "forest-js", "parity", "out", "01-sv-real-recorded", "result.json");  // Python backend, 2026-12-29
const parityOk = (c) => c.identical || c.onlyGeneratedAtDiffers;

// ------------------------------------------------------------------------------------------------ wrangler tail
const WR = (() => { for (const base of [join(ROOT, "node_modules") + "/", process.env.TT_TOOLS_DIR + "/"]) { try { return join(dirname(createRequire(base).resolve("wrangler/package.json")), "bin", "wrangler.js"); } catch { /* next */ } } throw new Error("wrangler not found"); })();
const events = [];
let tailBuf = "", tailErr = "", phaseNow = "preflight";
const tail = spawn(process.execPath, [WR, "tail", WORKER, "--format", "json"], { cwd: ROOT, env: { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" } });
tail.stdout.setEncoding("utf8");
tail.stdout.on("data", (chunk) => {
  tailBuf += chunk;
  for (;;) {
    const start = tailBuf.indexOf("{");
    if (start < 0) { tailBuf = ""; return; }
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = start; i < tailBuf.length; i++) {
      const ch = tailBuf[i];
      if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true; else if (ch === "{") depth++; else if (ch === "}" && --depth === 0) { end = i; break; }
    }
    if (end < 0) { tailBuf = tailBuf.slice(start); return; }
    try { const e = JSON.parse(tailBuf.slice(start, end + 1)); e.__phase = phaseNow; events.push(e); } catch { /* not an event */ }
    tailBuf = tailBuf.slice(end + 1);
  }
});
tail.stderr.on("data", (d) => { tailErr += d; });
const kindOf = (e) => `${e.executionModel || "?"}:${e.event?.request ? "fetch" : e.event?.queue ? "queue" : e.event?.scheduledTime !== undefined ? "alarm" : e.event?.rpcMethod ? "rpc" : Object.keys(e.event || {}).join("+") || "other"}`;
const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
function summarise(evs) {
  const groups = {};
  for (const e of evs) {
    const g = (groups[kindOf(e)] ||= { n: 0, outcomes: {}, cpu: [], wall: [] });
    g.n++; g.outcomes[e.outcome] = (g.outcomes[e.outcome] || 0) + 1;
    if (typeof e.cpuTime === "number") g.cpu.push(e.cpuTime);
    if (typeof e.wallTime === "number") g.wall.push(e.wallTime);
  }
  const cpu = evs.filter((e) => typeof e.cpuTime === "number").map((e) => e.cpuTime);
  return {
    all: { invocations: evs.length, cpuMs: cpu.length ? { p50: pct(cpu, 50), p95: pct(cpu, 95), max: Math.max(...cpu), over10: cpu.filter((x) => x > 10).length } : null, nonOk: evs.filter((e) => e.outcome !== "ok").map((e) => ({ outcome: e.outcome, kind: kindOf(e), exceptions: (e.exceptions || []).map((x) => x.message).slice(0, 2) })) },
    byType: Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, { invocations: g.n, outcomes: g.outcomes, cpuMs: g.cpu.length ? { p50: pct(g.cpu, 50), p95: pct(g.cpu, 95), max: Math.max(...g.cpu), over10: g.cpu.filter((x) => x > 10).length } : null, wallMs: g.wall.length ? { p50: pct(g.wall, 50), p95: pct(g.wall, 95), max: Math.max(...g.wall) } : null }])),
  };
}

const SV = JSON.parse(readFileSync(join(ROOT, "..", "forest-js", "parity", "out", "01-sv-real-recorded", "input.json"), "utf8"));
const svJob = { geometry: SV.geometry, name: SV.name, analysisId: "silent-valley", baselineYear: 2018, comparisonYear: 2025, scope: "window" };
const RUN = report.startedAt.replace(/[:.]/g, "");
const tmp = mkdtempSync(join(tmpdir(), "tt-full-e2e-"));
const r2get = (key, file) => { const r = wrangler(["r2", "object", "get", `${BUCKET}/${key}`, "--file", join(tmp, file), "--remote"], { quiet: true }); let b = null; try { b = readFileSync(join(tmp, file)); } catch { /* none */ } return { ok: r.ok && b !== null, bytes: b }; };
const jobs = {};

try {
  // ============================================================================================ 0 preflight
  const dl = wrangler(["deployments", "list", "--name", WORKER, "--json"], { quiet: true });
  let active = null;
  try { const arr = JSON.parse(dl.out.slice(dl.out.indexOf("["))); const last = arr[arr.length - 1]; active = last?.versions?.[0]?.version_id || null; report.phases.preflight = { deployments: arr.length, activeVersion: active, activeSince: last?.created_on }; } catch { report.phases.preflight = { deploymentsListError: dl.out.trim().split("\n").slice(-2).join(" | ") }; }
  const vv = active ? wrangler(["versions", "view", active, "--name", WORKER, "--json"], { quiet: true }) : { ok: false, out: "" };
  let bindings = [];
  try { bindings = JSON.parse(vv.out.slice(vv.out.indexOf("{"))).resources?.bindings || []; } catch { /* below */ }
  const b = Object.fromEntries(bindings.map((x) => [x.name, x]));
  report.phases.preflight.bindings = bindings.filter((x) => x.type !== "secret_text").map((x) => ({ name: x.name, type: x.type, target: x.bucket_name || x.queue_name || x.class_name || (x.type === "plain_text" ? x.text : undefined) }));
  report.phases.preflight.secretNames = bindings.filter((x) => x.type === "secret_text").map((x) => x.name);
  check("preflight", "active version has TILES→terratrace-forest-staging, FOREST_STEPS→tt-forest-steps-staging, FOREST_JOB, AOI_LAYERS",
    b.TILES?.bucket_name === BUCKET && b.FOREST_STEPS?.queue_name === QUEUE && b.FOREST_JOB?.class_name === "ForestJob" && b.AOI_LAYERS?.class_name === "AoiLayers", { activeVersion: active });
  check("preflight", "secrets present (names only): EE_SA_EMAIL, EE_SA_PRIVATE_KEY, TT_API_TOKEN", ["EE_SA_EMAIL", "EE_SA_PRIVATE_KEY", "TT_API_TOKEN"].every((n) => report.phases.preflight.secretNames.includes(n)), report.phases.preflight.secretNames);
  check("preflight", "staging vars: TT_REQUIRE_API_TOKEN=1, TT_ENABLE_TEST_HOOKS=1, EE_PROJECT=terratrace-509821", b.TT_REQUIRE_API_TOKEN?.text === "1" && b.TT_ENABLE_TEST_HOOKS?.text === "1" && b.EE_PROJECT?.text === "terratrace-509821");
  const prod = wrangler(["deployments", "list", "--name", "terratrace-forest-worker", "--json"], { quiet: true });
  check("preflight", "production Worker terratrace-forest-worker is NOT deployed (not involved)", !prod.ok || /not found|does not exist|10007/i.test(prod.out), { listOk: prod.ok });
  const dev = wrangler(["r2", "bucket", "dev-url", "get", BUCKET], { quiet: true }), dom = wrangler(["r2", "bucket", "domain", "list", BUCKET], { quiet: true });
  check("preflight", "bucket private: r2.dev URL disabled, no custom domains", /is disabled/i.test(dev.out) && /no custom domains/i.test(dom.out));
  const h = await api("GET", "/api/health", undefined, { auth: false }), ha = await api("GET", "/api/health");
  check("preflight", "health 200 (open) and with token 200; method version", h.status === 200 && ha.status === 200 && h.data?.method === METHOD_VERSION, { method: h.data?.method });
  const hookProbe = await api("POST", "/api/jobs/j-00000000-0000-0000-0000-000000000000/_test", {});
  check("preflight", "staging test hooks reachable (unknown job → 404, not 405)", hookProbe.status === 404, hookProbe.status);
  const noTok = await api("POST", "/api/jobs/forest-change", svJob, { auth: false }), badTok = await api("GET", "/api/jobs/j-00000000-0000-0000-0000-000000000000", undefined, { auth: false, headers: { authorization: "Bearer not-the-staging-token-xxxxxxxx" } });
  check("preflight", "auth: no token 401, wrong token 401", noTok.status === 401 && badTok.status === 401, { noToken: noTok.status, wrongToken: badTok.status });
  save();

  // ============================================================================================ 1 primary
  phaseNow = "primary";
  const keyP = `full-e2e-primary-${RUN}`;
  const c1 = await api("POST", "/api/jobs/forest-change", svJob, { headers: { "Idempotency-Key": keyP } });
  if (c1.status !== 202) throw new Error(`primary submit ${c1.status} ${JSON.stringify(c1.data)}`);
  const P = c1.data.jobId;
  jobs.primary = P;
  say(`primary job ${P}`);
  const fp = await follow(P, 15 * 60_000);
  const mp = await metrics(P);
  const evP = (await api("GET", `/api/jobs/${P}/events`)).data;
  report.phases.primary = { jobId: P, submitMs: c1.ms, wallMs: fp.wallMs, final: fp.s, transitions: fp.transitions, metrics: mp };
  writeFileSync(join(OUT, "primary-events.json"), JSON.stringify(evP, null, 1));
  check("primary", "Silent Valley 2018–2025 READY (real Earth Engine)", fp.s.status === "READY", { status: fp.s.status, wallS: Math.round(fp.wallMs / 1000), error: fp.s.error ?? null });
  const statuses = [...new Set(fp.transitions.map((t) => t.status))];
  check("primary", "status transitions observed and progress reported", fp.transitions.length >= 3 && statuses.at(-1) === "READY", { statuses, distinctSteps: fp.transitions.length });
  check("primary", "Earth Engine requests = Python's 4; no retries, no faults, no duplicates (clean run)", mp.eeRequests === 4 && !mp.events?.retry_scheduled && !mp.events?.test_fault_injected && !mp.duplicatesDropped, { eeRequests: mp.eeRequests, retries: mp.events?.retry_scheduled ?? 0, duplicatesDropped: mp.duplicatesDropped });
  check("primary", "Queue processing: every step a Queue message (ee + local steps)", mp.messagesSent >= mp.eeRequests + mp.localSteps, { messagesSent: mp.messagesSent, eeSteps: mp.eeRequests, localSteps: mp.localSteps });
  check("primary", "state persisted in the job's Durable Object (SQLite)", mp.databaseBytes > 0 && mp.maxStateBytes > 0, { databaseBytes: mp.databaseBytes, maxStateBytes: mp.maxStateBytes });
  const resP = (await api("GET", `/api/jobs/${P}/result`)).data;
  writeFileSync(join(OUT, "primary-result.json"), JSON.stringify(resP, null, 1));
  const parP = { vsLocalLiveRun: compare(resP, REF_LIVE), vsPython20261229: compare(resP, REF_PY), generatedAt: resP.summary?.provenance?.generated_at };
  report.phases.primary.parity = parP;
  check("primary", "result identical to the Python references (only generated_at may differ)", parityOk(parP.vsLocalLiveRun) && parityOk(parP.vsPython20261229), parP);
  const realFlags = JSON.stringify(resP).match(/"(real|reference|simulated|synthetic|placeholder)":(true|false)/g) || [];
  check("primary", "no simulated data: layers flagged real:true, no simulated/synthetic/placeholder:true", !realFlags.some((f) => /"(simulated|synthetic|placeholder|reference)":true/.test(f)) && realFlags.some((f) => f === '"real":true'), { flags: [...new Set(realFlags)] });
  report.phases.primary.headline = { summaryKeys: Object.keys(resP.summary || {}).slice(0, 12), provenance: resP.summary?.provenance };
  save();
  if (fp.s.status !== "READY") throw new Error("primary analysis did not finish READY — stopping before further tests");

  // ============================================================================================ 2 tiles + R2
  phaseNow = "tiles";
  const tpl = [...new Set(JSON.stringify(resP).match(/\/api\/tiles\/[^"]+/g))];
  const pick = (kind) => tpl.find((t) => t.includes(`/${kind}/2025/`));
  const [z, x, y] = [12, 2917, 1922];
  report.phases.tiles = [];
  const mapCreateRpc = [];
  for (const kind of ["imagery", "forest", "change"]) {
    const t = pick(kind);
    if (!t) { check("tiles", `${kind}: template present in result`, false); continue; }
    const baseline = Number(new URL("http://x" + t).searchParams.get("baseline")) || null;
    const key = tileCacheKey(layerName(kind, baseline), "silent-valley", 2025, z, x, y);
    const path = t.replace("{z}", z).replace("{x}", x).replace("{y}", y);
    const pre = r2get(key, `${kind}-pre.bin`);
    const e = { kind, key, path, preCached: pre.ok };
    const t0 = events.length;
    let first;
    for (let k = 0; k < 60; k++) { first = await api("GET", path); if (!(first.status === 503 && /being prepared/.test(first.data?.error?.message || ""))) break; await sleep(2000); }
    const stored = r2get(key, `${kind}-stored.bin`);
    const second = await api("GET", path);
    const nb = await api("GET", t.replace("{z}", z).replace("{x}", x + 1).replace("{y}", y));   // same layer, uncached neighbour
    Object.assign(e, {
      first: { status: first.status, cache: first.headers.get("x-tt-tile-cache"), contentType: first.headers.get("content-type"), bytes: first.raw.length, sha: sha(first.raw), image: imageInfo(first.raw), ms: first.ms },
      stored: { inBucket: stored.ok, sha: stored.bytes ? sha(stored.bytes) : null },
      second: { status: second.status, cache: second.headers.get("x-tt-tile-cache"), sha: sha(second.raw), ms: second.ms },
      neighbour: { status: nb.status, cache: nb.headers.get("x-tt-tile-cache"), ms: nb.ms },
    });
    await sleep(3000);
    const rpcs = events.slice(t0).filter((ev) => ev.event?.rpcMethod).map((ev) => ({ m: ev.event.rpcMethod, wall: ev.wallTime }));
    e.rpc = rpcs;
    mapCreateRpc.push(...rpcs);
    report.phases.tiles.push(e);
    if (first.status === 200) writeFileSync(join(OUT, `${kind}-2025-${z}-${x}-${y}.${e.first.image.format === "jpeg" ? "jpg" : "png"}`), first.raw);
    check("tiles", `${kind}: key absent from R2 before the test`, !pre.ok, { key });
    check("tiles", `${kind}: first request 200 MISS, valid ${e.first.image.format} from Earth Engine`, first.status === 200 && e.first.cache === "miss" && ["png", "jpeg"].includes(e.first.image.format), { ms: first.ms, bytes: e.first.bytes });
    check("tiles", `${kind}: R2 object written via TILES, byte-identical to the served tile`, stored.ok && stored.bytes.equals(first.raw), { served: e.first.sha, stored: e.stored.sha });
    check("tiles", `${kind}: second request 200 HIT, identical bytes`, second.status === 200 && e.second.cache === "hit" && second.raw.equals(first.raw), { ms: second.ms });
    check("tiles", `${kind}: key format ${METHOD_VERSION}/<style>/<aid>/<layer>/<year>/<z>/<x>/<y>`, key.startsWith(`${METHOD_VERSION}/`) && key.endsWith(`/silent-valley/${layerName(kind, baseline).replace(":", "-")}/2025/${z}/${x}/${y}`)   /* Python cache_key: ':' → '-' */, key);
  }
  const ct = report.phases.tiles.map((t) => `${t.kind}:${t.first?.contentType}/${t.first?.image?.format}`);
  check("tiles", "response content-type is image/png for every layer (Python parity: routes.py serves image/png); imagery bytes are JPEG", report.phases.tiles.every((t) => t.first?.contentType === "image/png"), ct);
  const tmplCalls = mapCreateRpc.filter((r) => r.m === "template");
  report.phases.tilesRpc = { templateCalls: tmplCalls.length, slow: tmplCalls.filter((r) => r.wall > 800).length, walls: tmplCalls.map((r) => r.wall) };
  check("tiles", "HIT requests make no AoiLayers/Earth Engine call; map ids reused (≤ 1 slow template call per layer)", report.phases.tilesRpc.slow <= 3 && tmplCalls.length <= 6, report.phases.tilesRpc);
  const dev2 = wrangler(["r2", "bucket", "dev-url", "get", BUCKET], { quiet: true });
  check("tiles", "bucket still private after the test", /is disabled/i.test(dev2.out));
  save();

  // ============================================================================================ 3 reliability (disposable jobs)
  // 3a transient fault on a separate job with the SAME inputs
  phaseNow = "transient";
  const cT = await api("POST", "/api/jobs/forest-change", svJob, { headers: { "Idempotency-Key": `full-e2e-transient-${RUN}` } });
  const T = cT.data.jobId; jobs.transient = T;
  const hT = await api("POST", `/api/jobs/${T}/_test`, { transientFaults: 1 });
  const fT = await follow(T, 15 * 60_000);
  const mT = await metrics(T);
  const rT = fT.s.status === "READY" ? (await api("GET", `/api/jobs/${T}/result`)).data : null;
  const parT = rT ? compare(rT, REF_PY) : null;
  report.phases.transient = { jobId: T, hook: hT.data, wallMs: fT.wallMs, final: fT.s, metrics: mT, parityVsPython: parT };
  check("reliability", "transient fault: injected once, retried via delayed Queue message, job READY", hT.status === 200 && mT.events?.test_fault_injected === 1 && mT.events?.retry_scheduled >= 1 && fT.s.status === "READY", { injected: mT.events?.test_fault_injected, retries: mT.events?.retry_scheduled, status: fT.s.status });
  check("reliability", "transient fault: Earth Engine requests still 4 and result still matches Python", mT.eeRequests === 4 && parT && parityOk(parT), { eeRequests: mT.eeRequests, parity: parT && { identical: parT.identical, onlyDate: parT.onlyGeneratedAtDiffers } });
  save();

  // 3b duplicate messages on a separate job with the SAME inputs
  phaseNow = "duplicates";
  const cD = await api("POST", "/api/jobs/forest-change", svJob, { headers: { "Idempotency-Key": `full-e2e-dupes-${RUN}` } });
  const D = cD.data.jobId; jobs.duplicates = D;
  const hD = await api("POST", `/api/jobs/${D}/_test`, { duplicates: 3 });
  const fD = await follow(D, 15 * 60_000);
  const mD = await metrics(D);
  const rD = fD.s.status === "READY" ? (await api("GET", `/api/jobs/${D}/result`)).data : null;
  const parD = rD ? compare(rD, REF_PY) : null;
  report.phases.duplicates = { jobId: D, hook: hD.data, wallMs: fD.wallMs, final: fD.s, metrics: mD, parityVsPython: parD };
  check("reliability", "duplicates: 3 copies sent, all dropped as stale; no extra step or Earth Engine call", hD.status === 200 && mD.duplicatesDropped >= 3 && mD.eeRequests === 4 && fD.s.status === "READY", { duplicatesDropped: mD.duplicatesDropped, eeRequests: mD.eeRequests, status: fD.s.status });
  check("reliability", "duplicates: result still matches Python", parD && parityOk(parD), parD && { identical: parD.identical, onlyDate: parD.onlyGeneratedAtDiffers });
  save();

  // 3c idempotency + error handling
  phaseNow = "idempotency";
  const again = await api("POST", "/api/jobs/forest-change", svJob, { headers: { "Idempotency-Key": keyP } });
  const conflict = await api("POST", "/api/jobs/forest-change", { ...svJob, comparisonYear: 2024 }, { headers: { "Idempotency-Key": keyP } });
  const stP = await status(P);
  check("reliability", "idempotency: same key + same body → same job (200), no new work; same key + different body → 409", again.status === 200 && again.data.jobId === P && conflict.status === 409 && stP.version === fp.s.version, { resubmit: again.status, sameJob: again.data.jobId === P, conflict: conflict.status, primaryVersionUnchanged: stP.version === fp.s.version });
  const errs = {
    invalidWindow: (await api("POST", "/api/jobs/forest-change", { ...svJob, baselineYear: 2025, comparisonYear: 2018 })).status,
    invalidGeometry: (await api("POST", "/api/jobs/forest-change", { ...svJob, geometry: { type: "Point", coordinates: [76.4, 11.1] } })).status,
    unknownJob: (await api("GET", "/api/jobs/j-00000000-0000-0000-0000-000000000000")).status,
    unknownLayer: (await api("GET", "/api/tiles/silent-valley/canopy/2025/12/1/1")).status,
    forestBefore2016: (await api("GET", "/api/tiles/silent-valley/forest/2010/12/1/1")).status,
    resultOfCancelled: null,
  };
  check("reliability", "error handling: 422 / 422 / 404 / 404 / 404", errs.invalidWindow === 422 && errs.invalidGeometry === 422 && errs.unknownJob === 404 && errs.unknownLayer === 404 && errs.forestBefore2016 === 404, errs);

  // 3d cancellation (separate job, different window)
  phaseNow = "cancel";
  const cC = await api("POST", "/api/jobs/forest-change", { ...svJob, baselineYear: 2019, comparisonYear: 2024 }, { headers: { "Idempotency-Key": `full-e2e-cancel-${RUN}` } });
  const C = cC.data.jobId; jobs.cancel = C;
  const fC = await follow(C, 5 * 60_000, (s) => /getInfo/.test(s.step || ""));
  const cancel = await api("POST", `/api/jobs/${C}/cancel`, {});
  await sleep(20_000);
  const afterC = await status(C), mC = await metrics(C), resC = await api("GET", `/api/jobs/${C}/result`);
  errs.resultOfCancelled = resC.status;
  report.phases.cancel = { jobId: C, cancelledAtStep: fC.s.step, cancelResponse: cancel.data, after20s: afterC, metrics: mC };
  check("reliability", "cancellation: CANCELLED at once, no progress afterwards, result 409, no further Earth Engine requests", cancel.data?.status === "CANCELLED" && afterC.status === "CANCELLED" && afterC.version === cancel.data?.version && resC.status === 409 && mC.eeRequests <= 1, { step: fC.s.step, versionAtCancel: cancel.data?.version, versionAfter20s: afterC.version, result: resC.status, eeRequests: mC.eeRequests });

  check("reliability", "Worker redeploy recovery", null, "NOT RUN: needs a deployment (not approved for this run). Evidence from 2026-12-30 15:14 run: out/staging/report-2026-12-30T1514-redeploy-run.json");
  check("reliability", "watchdog / lease-expiry recovery on staging", null, "NOT RUN on staging: cannot be induced without new code (needs a crashed consumer). Covered by local Miniflare tests (tests/do.test.mjs, tests/queue.test.mjs)");
  save();
} catch (e) {
  report.error = String(e?.stack || e);
  check("run", "script completed without an unexpected error", false, String(e?.message || e));
} finally {
  phaseNow = "end";
  await sleep(8000);   // let the last tail events arrive
  tail.kill();
  // ============================================================================================ 4 usage
  const byPhase = {};
  for (const ph of [...new Set(events.map((e) => e.__phase))]) byPhase[ph] = summarise(events.filter((e) => e.__phase === ph));
  const queueInvocations = events.filter((e) => e.event?.queue).length;
  const bi = wrangler(["r2", "bucket", "info", BUCKET], { quiet: true });
  const qi = wrangler(["queues", "info", QUEUE], { quiet: true });
  const jm = {};
  for (const [k, id] of Object.entries(jobs)) { try { jm[k] = await metrics(id); } catch { /* ignore */ } }
  report.usage = {
    tail: { total: summarise(events), byPhase, tailStderr: tailErr.trim().split("\n").filter((l) => /error/i.test(l)).slice(-3) },
    queue: { consumerInvocations: queueInvocations, messagesSentByJobs: Object.fromEntries(Object.entries(jm).map(([k, m]) => [k, m?.messagesSent])), estimatedOps: queueInvocations * 3, queuesInfo: qi.out.split("\n").filter((l) => /backlog|consumer|producer|created/i.test(l)).map((l) => l.trim()) },
    durableObjects: { rpcInvocations: events.filter((e) => e.event?.rpcMethod).length, alarmInvocations: events.filter((e) => e.event?.scheduledTime !== undefined && e.executionModel === "durableObject").length, databaseBytesByJob: Object.fromEntries(Object.entries(jm).map(([k, m]) => [k, m?.databaseBytes])) },
    r2: { bucketInfo: bi.out.split("\n").filter((l) => /object_count|bucket_size/.test(l)).map((l) => l.trim()), note: "bucket summary lags by minutes" },
    earthEngine: { computeRequestsByJob: Object.fromEntries(Object.entries(jm).map(([k, m]) => [k, m?.eeRequests])), eeMsByJob: Object.fromEntries(Object.entries(jm).map(([k, m]) => [k, m?.eeMs])) },
  };
  report.finishedAt = new Date().toISOString();
  rmSync(tmp, { recursive: true, force: true });
  writeFileSync(join(OUT, "tail.json"), JSON.stringify(events.map((e) => ({ phase: e.__phase, kind: kindOf(e), outcome: e.outcome, cpuTime: e.cpuTime, wallTime: e.wallTime, rpc: e.event?.rpcMethod, url: e.event?.request?.url?.replace(/j-[0-9a-f-]+/, "j-…"), ts: e.eventTimestamp }))));
  save();
  const counted = report.checks.filter((c) => c.pass !== null);
  const failed = counted.filter((c) => !c.pass);
  console.log(`\nchecks: ${counted.length - failed.length}/${counted.length} passed, ${report.checks.length - counted.length} not run${failed.length ? "\nFAILED: " + failed.map((c) => c.name).join(" | ") : ""}`);
  console.log(JSON.stringify(report.usage.tail.total, null, 1));
  say(`report: ${join(OUT, "report.json")}`);
  process.exit(failed.length ? 1 : 0);
}
