// End-to-end check of the DEPLOYED staging Forest Change Worker (real Cloudflare + real Earth Engine).
//
//   node scripts/staging_e2e.mjs [--redeploy] [--out out/staging]
//
// Reads the staging URL and access token from %LOCALAPPDATA%\TerraTrace\forest-staging (written by
// staging_deploy.mjs; the token is never printed). While it runs, `wrangler tail --format json` records every
// invocation Cloudflare reports (fetch, queue, Durable Object, alarm) with its outcome and CPU / wall time.
//   1. access guard (health open, 401 without token)          5. tiles imagery/forest/change: miss → R2 → hit, valid images
//   2. Silent Valley 2018–2025 submitted (+ idempotent resubmit)  6. error handling (422 / 404 / 409)
//   3. --redeploy: a new deployment mid-run (fresh isolates)  7. cancellation of a second job mid-run
//   4. result compared with the Python-verified result        8. CPU / wall per invocation type, Queue + DO usage
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";
import { STAGING_DIR, TOKEN_FILE, INFO_FILE, wrangler } from "./staging_deploy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = join(ROOT, arg("--out", "out/staging"));
const REDEPLOY = process.argv.includes("--redeploy");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
mkdirSync(OUT, { recursive: true });

if (!existsSync(INFO_FILE) || !existsSync(TOKEN_FILE)) { console.error(`No staging deployment recorded in ${STAGING_DIR} — run staging_deploy.mjs --apply first.`); process.exit(2); }
const info = JSON.parse(readFileSync(INFO_FILE, "utf8"));
const TOKEN = readFileSync(TOKEN_FILE, "utf8").trim();
const BASE = info.url;
const report = { startedAt: new Date().toISOString(), url: BASE, deployment: info, steps: {}, checks: [] };
const check = (name, pass, detail) => { report.checks.push({ name, pass: Boolean(pass), detail }); say(`${pass ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`); };

async function api(method, path, body, { auth = true, headers = {} } = {}) {
  const t0 = Date.now();
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = r.headers.get("content-type") || "";
  return { status: r.status, headers: r.headers, ms: Date.now() - t0, data: ct.startsWith("application/json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
}
const status = (id) => api("GET", `/api/jobs/${id}`).then((r) => r.data);
async function waitTerminal(id, timeoutMs, onTick) {
  const t0 = Date.now();
  for (;;) {
    const s = await status(id);
    if (["READY", "ERROR", "CANCELLED"].includes(s.status)) return s;
    if (onTick) await onTick(s);
    if (Date.now() - t0 > timeoutMs) throw new Error(`job ${id} not finished after ${timeoutMs / 1000} s: ${JSON.stringify(s)}`);
    await sleep(1000);
  }
}
const imageInfo = (b) => (Buffer.isBuffer(b) && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? { format: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
  : Buffer.isBuffer(b) && b[0] === 0xff && b[1] === 0xd8 ? { format: "jpeg", complete: b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9 } : { format: "unknown" });

// ------------------------------------------------------------------------------------------------ wrangler tail
const WR = (() => { for (const base of [join(ROOT, "node_modules") + "/", process.env.TT_TOOLS_DIR + "/"]) { try { return join(dirname(createRequire(base).resolve("wrangler/package.json")), "bin", "wrangler.js"); } catch { /* next */ } } throw new Error("wrangler not found"); })();
const events = [];
let tailBuf = "";
const tail = spawn(process.execPath, [WR, "tail", info.worker, "--format", "json"], { cwd: ROOT, env: { ...process.env, WRANGLER_HIDE_BANNER: "true" } });
tail.stdout.setEncoding("utf8");
tail.stdout.on("data", (chunk) => {
  tailBuf += chunk;
  // tail prints one JSON object per event (possibly pretty-printed): split on balanced braces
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
    try { events.push(JSON.parse(tailBuf.slice(start, end + 1))); } catch { /* not an event */ }
    tailBuf = tailBuf.slice(end + 1);
  }
});
let tailErr = "";
tail.stderr.on("data", (d) => { tailErr += d; });

function summariseTail() {
  const kindOf = (e) => `${e.executionModel || "?"}:${e.event?.request ? "fetch" : e.event?.queue ? "queue" : e.event?.scheduledTime !== undefined ? "alarm" : e.event?.rpcMethod ? "rpc" : Object.keys(e.event || {}).join("+") || "other"}`;
  const groups = {};
  for (const e of events) {
    const k = kindOf(e);
    const g = (groups[k] ||= { n: 0, outcomes: {}, cpu: [], wall: [] });
    g.n++;
    g.outcomes[e.outcome] = (g.outcomes[e.outcome] || 0) + 1;
    const cpu = e.cpuTime ?? e.cpuTimeMs ?? e.$workers?.cpuTimeMs;
    const wall = e.wallTime ?? e.wallTimeMs ?? e.$workers?.wallTimeMs;
    if (typeof cpu === "number") g.cpu.push(cpu);
    if (typeof wall === "number") g.wall.push(wall);
  }
  const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
  const all = events.filter((e) => typeof e.cpuTime === "number");
  const cpuAll = all.map((e) => e.cpuTime);
  const label = (e) => { for (const l of e.logs || []) { try { const m = JSON.parse(l.message?.[0] ?? ""); if (m.outcome) return `${m.msg?.type}:${m.msg?.version ?? m.msg?.key} ${m.outcome}`; } catch { /* not ours */ } } return e.event?.request?.url ? new URL(e.event.request.url).pathname.replace(/j-[0-9a-f-]+/, "j-…") : e.event?.rpcMethod || ""; };
  report.tailTop = all.sort((a, b) => b.cpuTime - a.cpuTime).slice(0, 12).map((e) => ({ kind: kindOf(e), cpuMs: e.cpuTime, wallMs: e.wallTime, outcome: e.outcome, what: label(e) }));
  report.tailAll = cpuAll.length ? { invocations: cpuAll.length, p50: pct(cpuAll, 50), p95: pct(cpuAll, 95), max: Math.max(...cpuAll), over10: cpuAll.filter((x) => x > 10).length, nonOk: events.filter((x) => x.outcome !== "ok").map((x) => ({ outcome: x.outcome, kind: kindOf(x), what: label(x) })) } : null;
  return Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, {
    invocations: g.n, outcomes: g.outcomes,
    cpuMs: g.cpu.length ? { p50: pct(g.cpu, 50), p95: pct(g.cpu, 95), max: Math.max(...g.cpu), over10: g.cpu.filter((x) => x > 10).length } : "not reported",
    wallMs: g.wall.length ? { p50: pct(g.wall, 50), p95: pct(g.wall, 95), max: Math.max(...g.wall) } : "not reported",
  }]));
}

// ------------------------------------------------------------------------------------------------ run
const SV = JSON.parse(readFileSync(join(ROOT, "..", "forest-js", "parity", "out", "01-sv-real-recorded", "input.json"), "utf8"));
const job = { geometry: SV.geometry, name: SV.name, analysisId: "silent-valley", baselineYear: 2018, comparisonYear: 2025, scope: "window" };
try {
  await sleep(4000);   // let the tail connect
  // 1 ── access guard
  const h = await api("GET", "/api/health", undefined, { auth: false });
  const noAuth = await api("POST", "/api/jobs/forest-change", job, { auth: false });
  const badToken = await api("GET", "/api/jobs/j-00000000-0000-0000-0000-000000000000", undefined, { auth: false, headers: { authorization: "Bearer not-the-staging-token-xxxxxxxx" } });
  const tileNoAuth = await api("GET", "/api/tiles/silent-valley/imagery/2025/12/2918/1920", undefined, { auth: false });
  report.steps.access = { health: h.status, withoutToken: noAuth.status, wrongToken: badToken.status, tileWithoutToken: tileNoAuth.status };
  check("health endpoint open", h.status === 200 && h.data?.ok === true, h.status);
  check("job submit without token → 401", noAuth.status === 401, noAuth.status);
  check("wrong token → 401", badToken.status === 401, badToken.status);
  check("tiles without token → 401", tileNoAuth.status === 401, tileNoAuth.status);
  if (h.status !== 200 || noAuth.status !== 401) throw new Error("access guard check failed");

  // 2 ── submit + idempotent resubmit
  const key = `staging-sv-${report.startedAt}`;
  const t0 = Date.now();
  const c1 = await api("POST", "/api/jobs/forest-change", job, { headers: { "Idempotency-Key": key } });
  if (c1.status !== 202) throw new Error(`submit: ${c1.status} ${JSON.stringify(c1.data)}`);
  const id = c1.data.jobId;
  const c2 = await api("POST", "/api/jobs/forest-change", job, { headers: { "Idempotency-Key": key } });
  report.steps.submit = { jobId: id, status: c1.status, ms: c1.ms, resubmit: { status: c2.status, sameJob: c2.data.jobId === id } };
  say(`submitted ${id} (${c1.ms} ms); resubmit → ${c2.status} same=${c2.data.jobId === id}`);
  check("idempotent resubmit returns the same job", c2.status === 200 && c2.data.jobId === id, c2.status);
  // staging test hooks: one synthetic transient Earth Engine failure + 3 duplicate copies of the current message
  const hook = await api("POST", `/api/jobs/${id}/_test`, { transientFaults: 1, duplicates: 3 });
  report.steps.hooks = { status: hook.status, data: hook.data };
  check("test hooks armed (1 transient fault, 3 duplicate messages)", hook.status === 200, hook.data);

  // 3 ── optional mid-run redeploy
  let redeployed = null;
  const s = await waitTerminal(id, 15 * 60_000, async (st) => {
    if (REDEPLOY && !redeployed && st.version >= 8) {
      redeployed = { atVersion: st.version, step: st.step, startedAt: Date.now() };
      say(`redeploying at version ${st.version} (${st.step})`);
      const r = spawnSync(process.execPath, [join(here, "staging_deploy.mjs"), "--redeploy-only", ...(info.r2 === false ? ["--no-r2"] : []), ...(info.warmup === false ? ["--no-warmup"] : [])], { cwd: ROOT, encoding: "utf8", env: process.env });
      redeployed.ok = r.status === 0;
      redeployed.ms = Date.now() - redeployed.startedAt;
      const after = await status(id);
      redeployed.versionAfter = after.version;
      say(`redeploy ${redeployed.ok ? "done" : "FAILED"} in ${(redeployed.ms / 1000).toFixed(0)} s; job at version ${after.version}`);
    }
  });
  const wallMs = Date.now() - t0;
  report.steps.job = { status: s.status, resultStatus: s.resultStatus, error: s.error, wallMs, versions: s.version, redeployed };
  report.steps.jobMetrics = (await api("GET", `/api/jobs/${id}/metrics`)).data;
  say(`job ${s.status} (${s.resultStatus ?? s.error?.code}) in ${(wallMs / 1000).toFixed(1)} s`);
  check("Silent Valley 2018–2025 job READY", s.status === "READY", { status: s.status, resultStatus: s.resultStatus, wallS: Math.round(wallMs / 1000), error: s.error });
  if (s.status !== "READY") throw new Error(`job ended ${s.status}`);
  const jm = report.steps.jobMetrics;
  report.steps.events = (await api("GET", `/api/jobs/${id}/events`)).data;
  check("Earth Engine requests = Python's 4", jm.eeRequests === 4, jm.eeRequests);
  check("transient fault injected and retried via a delayed Queue message", jm.events.test_fault_injected === 1 && jm.events.retry_scheduled >= 1, { injected: jm.events.test_fault_injected, retries: jm.events.retry_scheduled });
  check("duplicate messages dropped (no extra step, no extra Earth Engine call)", jm.duplicatesDropped >= 3 && jm.eeRequests === 4, { duplicatesDropped: jm.duplicatesDropped });
  if (REDEPLOY) check("job survived a redeployment mid-run", redeployed?.ok && s.status === "READY", redeployed);
  check("state in Durable Object storage (not in messages)", jm.maxStateBytes > 0 && jm.databaseBytes > 0, { maxStateBytes: jm.maxStateBytes, databaseBytes: jm.databaseBytes });

  // 4 ── result vs the Python-verified results
  const result = (await api("GET", `/api/jobs/${id}/result`)).data;
  writeFileSync(join(OUT, "result.json"), JSON.stringify(result, null, 1));
  const today = new Date().toISOString().slice(0, 10);
  const cmp = (p) => {
    if (!existsSync(p)) return { missing: p };
    const diffs = deepDiff(roundTrip(result), JSON.parse(readFileSync(p, "utf8")), "$", [], 50);
    const onlyDate = diffs.every((d) => d.startsWith("$.summary.provenance.generated_at:"));
    return { identical: diffs.length === 0, onlyGeneratedAtDiffers: diffs.length > 0 && onlyDate, diffs: onlyDate ? diffs : diffs.slice(0, 20) };
  };
  report.steps.parity = {
    vsLocalLiveRun: cmp(join(ROOT, "out", "live-sv", "result.json")),           // = Python replay of the same EE answers (compare_live)
    vsPythonRecorded20261229: cmp(join(ROOT, "..", "forest-js", "parity", "out", "01-sv-real-recorded", "result.json")),
    generatedAt: result.summary?.provenance?.generated_at, today,
  };
  check("result identical to the Python-verified baseline (only generated_at may differ)", (report.steps.parity.vsLocalLiveRun.identical || report.steps.parity.vsLocalLiveRun.onlyGeneratedAtDiffers) && (report.steps.parity.vsPythonRecorded20261229.identical || report.steps.parity.vsPythonRecorded20261229.onlyGeneratedAtDiffers), { generatedAt: report.steps.parity.generatedAt });
  say(`parity vs local live run: ${JSON.stringify({ identical: report.steps.parity.vsLocalLiveRun.identical, onlyDate: report.steps.parity.vsLocalLiveRun.onlyGeneratedAtDiffers })}; vs Python 2026-12-29: ${JSON.stringify({ identical: report.steps.parity.vsPythonRecorded20261229.identical, onlyDate: report.steps.parity.vsPythonRecorded20261229.onlyGeneratedAtDiffers })}`);

  // 5 ── tiles
  const [z, x, y] = [12, 2918, 1920];
  report.steps.tiles = [];
  for (const kind of ["imagery", "forest", "change"]) {
    for (const [tx, pass] of [[x, "first"], [x, "again"], [x + 1, "neighbour"]]) {
      let r;
      for (let k = 0; k < 60; k++) { r = await api("GET", `/api/tiles/silent-valley/${kind}/2025/${z}/${tx}/${y}`); if (!(r.status === 503 && /being prepared/.test(r.data?.error?.message || ""))) break; await sleep(1000); }
      const e = { kind, pass, status: r.status, cache: r.headers.get("x-tt-tile-cache"), ms: r.ms, bytes: Buffer.isBuffer(r.data) ? r.data.length : undefined, image: r.status === 200 ? imageInfo(r.data) : undefined, error: r.status === 200 ? undefined : r.data?.error };
      if (r.status === 200 && pass === "first") writeFileSync(join(OUT, `${kind}-2025-${z}-${tx}-${y}.${e.image.format === "jpeg" ? "jpg" : "png"}`), r.data);
      report.steps.tiles.push(e);
      say(`tile ${kind} ${pass}: ${r.status} ${e.cache ?? ""} ${e.bytes ?? ""} B ${r.ms} ms`);
    }
  }

  const tl = report.steps.tiles;
  const noR2 = info.r2 === false;
  for (const kind of ["imagery", "forest", "change"]) {
    const [a, b2] = [tl.find((t) => t.kind === kind && t.pass === "first"), tl.find((t) => t.kind === kind && t.pass === "again")];
    check(`tile ${kind}: real Earth Engine map + valid image`, a.status === 200 && ["png", "jpeg"].includes(a.image?.format), { status: a.status, bytes: a.bytes, image: a.image });
    if (!noR2) check(`tile ${kind} first request: R2 miss → stored (or hit on a re-run)`, ["miss", "hit"].includes(a.cache), { cache: a.cache });
    check(`tile ${kind} second request: ${noR2 ? "cache BYPASSED (R2 unavailable)" : "served from R2"}`, b2.status === 200 && b2.cache === (noR2 ? "bypass" : "hit"), { cache: b2.cache });
  }

  // 6 ── error handling
  const unknownJob = await api("GET", "/api/jobs/j-00000000-0000-0000-0000-000000000000");
  report.steps.errors = {
    invalidWindow: (await api("POST", "/api/jobs/forest-change", { ...job, baselineYear: 2025, comparisonYear: 2018 })).status,
    invalidGeometry: (await api("POST", "/api/jobs/forest-change", { ...job, geometry: { type: "Point", coordinates: [76.4, 11.1] } })).status,
    idempotencyConflict: (await api("POST", "/api/jobs/forest-change", { ...job, comparisonYear: 2024 }, { headers: { "Idempotency-Key": key } })).status,
    unknownJob: unknownJob.status,
    unknownLayer: (await api("GET", "/api/tiles/silent-valley/canopy/2025/12/1/1")).status,
    forestBefore2016: (await api("GET", "/api/tiles/silent-valley/forest/2010/12/1/1")).status,
  };
  const er = report.steps.errors;
  check("error handling: 422 / 422 / 409 / 404 / 404 / 404", er.invalidWindow === 422 && er.invalidGeometry === 422 && er.idempotencyConflict === 409 && er.unknownJob === 404 && er.unknownLayer === 404 && er.forestBefore2016 === 404, er);

  // 7 ── cancellation mid-run
  const j2 = (await api("POST", "/api/jobs/forest-change", { ...job, baselineYear: 2019, comparisonYear: 2024 })).data.jobId;
  let st2;
  for (let k = 0; k < 120; k++) { st2 = await status(j2); if (/getInfo/.test(st2.step || "") || ["READY", "ERROR"].includes(st2.status)) break; await sleep(250); }
  const cancel = await api("POST", `/api/jobs/${j2}/cancel`);
  await sleep(20_000);
  const later = await status(j2);
  report.steps.cancellation = { jobId: j2, stepAtCancel: st2.step, versionAtCancel: cancel.data.version, status: cancel.data.status, statusLater: later.status, versionLater: later.version, resultStatus: (await api("GET", `/api/jobs/${j2}/result`)).status, metrics: (await api("GET", `/api/jobs/${j2}/metrics`)).data };
  check("cancellation: CANCELLED at once, nothing committed afterwards, no result", cancel.data.status === "CANCELLED" && later.status === "CANCELLED" && later.version === cancel.data.version && report.steps.cancellation.resultStatus === 409, { stepAtCancel: st2.step, version: [cancel.data.version, later.version] });

  // 8 ── Queue state
  const qi = wrangler(["queues", "info", "tt-forest-steps-staging"], { quiet: true });
  report.steps.queueInfo = qi.out.split("\n").filter((l) => /:/.test(l)).map((l) => l.trim()).slice(0, 20);
} catch (e) {
  report.failure = String(e?.stack || e);
  console.error("STAGING E2E FAILED:", e?.message);
  process.exitCode = 1;
} finally {
  await sleep(10_000);   // late tail events
  tail.kill();
  report.tail = { events: events.length, byType: summariseTail(), stderr: tailErr.slice(0, 500) };
  writeFileSync(join(OUT, "tail.json"), JSON.stringify(events, null, 1));
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 1));
  console.log(JSON.stringify({ all: report.tailAll, byType: report.tail.byType, top: report.tailTop }, null, 1));
  const passed = report.checks.filter((c) => c.pass).length;
  console.log(`\nchecks: ${passed}/${report.checks.length} passed${report.failure ? "  (run aborted: " + report.failure.split("\n")[0] + ")" : ""}`);
  if (passed !== report.checks.length) process.exitCode = 1;
  say(`report: ${join(OUT, "report.json")}`);
}
