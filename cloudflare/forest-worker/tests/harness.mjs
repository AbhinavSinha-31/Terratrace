// Test harness: the built Worker (dist/worker.js) in Miniflare — SQLite Durable Objects, a real local Queue (producer +
// consumer), R2 — with every outbound request answered by a FAKE Earth Engine running in this Node process.
//
// The fake Earth Engine never computes anything. It answers value:compute only when the request body is byte-identical
// to the next request the Python backend sent in a recorded parity case (forest-js parity/out/<case>/calls.json, sha256
// of the exact wire text), with the outcome Python received. Any other body is answered 400 and recorded as a mismatch.
// maps.create accepts only bodies whose sha256 equals a Python getMapId body (parity/out/tiles-sv/tiles.json).
// Faults (5xx, 429, expired map names, slow answers) are injected per test.
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { tool } from "../scripts/build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, "..");
export const PARITY = join(ROOT, "..", "forest-js", "parity", "out");
const { Miniflare } = tool("miniflare");

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function caseDirs() {
  return readdirSync(PARITY, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(PARITY, d.name, "calls.json"))).map((d) => d.name).sort();
}
export function loadCase(name) {
  const dir = join(PARITY, name);
  const read = (f) => JSON.parse(readFileSync(join(dir, f), "utf8"));
  return { name, input: read("input.json"), calls: read("calls.json"), result: read("result.json") };
}
export const pythonTiles = () => JSON.parse(readFileSync(join(PARITY, "tiles-sv", "tiles.json"), "utf8"));

// Throwaway service-account key generated for this test run only (never a real credential).
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class FakeEarthEngine {
  constructor() {
    this.project = "test-project";
    this.mapShas = new Set(pythonTiles().layers.map((l) => l.wire_sha256));
    this.reset();
  }
  reset() {
    this.calls = [];            // expected value:compute sequence (current case)
    this.next = 0;
    this.mismatches = [];
    this.computeFaults = [];    // queue of { status, body?, headers? } answered before the real outcome
    this.computeDelayMs = 0;
    this.tileFaults = [];       // queue of statuses answered before the real tile
    this.mapFaults = [];        // queue of { status, message } answered by maps.create before real behaviour
    this.expired = new Set();   // map names whose tiles answer 404 (an expired / unknown map id)
    this.mapsCreated = [];
    this.counts = { token: 0, compute: 0, maps: 0, tiles: 0, other: 0 };
    this.computeLog = [];
  }
  load(calls) { this.calls = calls; this.next = 0; }

  handler = async (req) => {
    const url = new URL(req.url);
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      this.counts.token++;
      const form = new URLSearchParams(await req.text());
      if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" || form.get("assertion")?.split(".").length !== 3) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: "fake-access-token", expires_in: 3600, token_type: "Bearer" });
    }
    if (url.hostname !== "earthengine.googleapis.com") { this.counts.other++; return new Response("blocked", { status: 599 }); }
    const p = url.pathname;
    if (req.method === "POST" && p === `/v1/projects/${this.project}/value:compute`) {
      this.counts.compute++;
      if (req.headers.get("authorization") !== "Bearer fake-access-token") return Response.json({ error: { code: 401, message: "unauthenticated" } }, { status: 401 });
      const text = await req.text();
      if (this.computeDelayMs) await sleep(this.computeDelayMs);
      const f = this.computeFaults.shift();
      if (f) return new Response(JSON.stringify(f.body ?? { error: { code: f.status, message: `injected ${f.status}` } }), { status: f.status, headers: { "content-type": "application/json", ...(f.headers || {}) } });
      const pre = '{"expression": ';
      const wire = text.startsWith(pre) && text.endsWith("}") ? text.slice(pre.length, -1) : null;
      let exp = this.calls[this.next];
      const got = wire === null ? null : sha256(wire);
      // Earth Engine is deterministic: a request re-sent after a lost answer (consumer killed, retry) gets the same answer.
      const prev = this.calls[this.next - 1];
      const repeat = Boolean(prev && got === prev.wire_sha256 && !(exp && got === exp.wire_sha256));
      this.computeLog.push({ i: repeat ? this.next - 1 : this.next, bytes: text.length, sha: got?.slice(0, 16), matched: repeat || Boolean(exp && got === exp.wire_sha256), repeat });
      if (repeat) exp = prev;
      else if (!exp || got !== exp.wire_sha256) {
        this.mismatches.push({ i: this.next, expected: exp?.wire_sha256?.slice(0, 16) ?? "none", got: got?.slice(0, 16) });
        return Response.json({ error: { code: 400, message: "fake EE: request does not match the recorded Python request" } }, { status: 400 });
      } else this.next++;
      const o = exp.outcome;
      if (o.ok) return new Response(JSON.stringify({ result: o.value }), { headers: { "content-type": "application/json" } });
      // a recorded Earth Engine error: answered as Earth Engine's REST API does (400 + its message)
      return Response.json({ error: { code: 400, message: o.error.message, status: "INVALID_ARGUMENT" } }, { status: 400 });
    }
    if (req.method === "POST" && p === `/v1/projects/${this.project}/maps` && url.searchParams.get("fields") === "name") {
      this.counts.maps++;
      const text = await req.text();
      const mf = this.mapFaults.shift();
      if (mf) return Response.json({ error: { code: mf.status, message: mf.message || `injected ${mf.status}`, status: mf.statusText || "PERMISSION_DENIED" } }, { status: mf.status });
      const s = sha256(text);
      if (!this.mapShas.has(s)) { this.mismatches.push({ map: s.slice(0, 16) }); return Response.json({ error: { code: 400, message: "fake EE: unexpected map request" } }, { status: 400 }); }
      const name = `projects/${this.project}/maps/m${this.mapsCreated.length + 1}-${s.slice(0, 8)}`;
      this.mapsCreated.push({ name, sha: s });
      return Response.json({ name });
    }
    const m = p.match(/^\/v1\/(projects\/[^/]+\/maps\/[^/]+)\/tiles\/(\d+)\/(\d+)\/(\d+)$/);
    if (req.method === "GET" && m) {
      this.counts.tiles++;
      const f = this.tileFaults.shift();
      if (f) return new Response("fault", { status: f.status ?? f, headers: f.headers || {} });
      if (this.expired.has(m[1]) || !this.mapsCreated.some((x) => x.name === m[1])) return new Response("not found", { status: 404 });
      return new Response(Buffer.concat([PNG_MAGIC, Buffer.from(`${m[1]}|${m[2]}/${m[3]}/${m[4]}`)]), { headers: { "content-type": "image/png" } });
    }
    this.counts.other++;
    return Response.json({ error: { code: 404, message: "fake EE: unknown endpoint" } }, { status: 404 });
  };
}

// Test-only entry: the production Worker plus a few /__test routes to reach the Queue producer and the Durable Objects
// directly (duplicate/stale messages, lease races). The production bundle itself is loaded unchanged.
const TEST_ENTRY = `
import worker, { ForestJob, AoiLayers } from "./worker.js";
export { ForestJob, AoiLayers };
const J = (v, s = 200) => new Response(JSON.stringify(v ?? null), { status: s, headers: { "content-type": "application/json" } });
// R2 fault injection for the tile cache tests: the next n get / put calls on TILES throw (as an R2 outage would).
const r2Faults = { get: 0, put: 0 };
const faultyR2 = (b) => ({
  get: (...a) => { if (r2Faults.get > 0) { r2Faults.get--; return Promise.reject(new Error("injected R2 get failure")); } return b.get(...a); },
  put: (...a) => { if (r2Faults.put > 0) { r2Faults.put--; return Promise.reject(new Error("injected R2 put failure")); } return b.put(...a); },
  head: (...a) => b.head(...a), list: (...a) => b.list(...a), delete: (...a) => b.delete(...a),
});
export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith("/__test/")) return worker.fetch(req, env.TILES && (r2Faults.get || r2Faults.put) ? { ...env, TILES: faultyR2(env.TILES) } : env, ctx);
    const p = u.pathname.split("/").filter(Boolean);
    const body = req.method === "POST" ? await req.json() : null;
    if (p[1] === "send") { await env.FOREST_STEPS.send(body.message, body.delaySeconds ? { delaySeconds: body.delaySeconds } : undefined); return J({ ok: true }); }
    if (p[1] === "job") { const s = env.FOREST_JOB.get(env.FOREST_JOB.idFromName(p[2])); return J(await s[p[3]](body ?? undefined)); }
    if (p[1] === "jobs-parallel") {
      const s = env.FOREST_JOB.get(env.FOREST_JOB.idFromName(p[2]));
      return J(await Promise.all(Array.from({ length: body.n }, () => s[p[3]](body.args))));
    }
    if (p[1] === "layers") { const s = env.AOI_LAYERS.get(env.AOI_LAYERS.idFromName(p[2])); return J(await s[p[3]](body ?? undefined)); }
    if (p[1] === "r2" && p[2] === "head") { const o = await env.TILES.head(u.searchParams.get("key")); return J(o ? { size: o.size, customMetadata: o.customMetadata, contentType: o.httpMetadata?.contentType } : null); }
    if (p[1] === "r2" && p[2] === "put") { await env.TILES.put(body.key, body.text, { customMetadata: body.customMetadata }); return J({ ok: true }); }
    if (p[1] === "r2" && p[2] === "fault") { Object.assign(r2Faults, body); return J(r2Faults); }
    if (p[1] === "r2" && p[2] === "list") { const l = await env.TILES.list({ include: ["customMetadata"] }); return J({ n: l.objects.length, bytes: l.objects.reduce((a, o) => a + o.size, 0), keys: l.objects.map((o) => o.key) }); }
    return J({ error: "unknown test route" }, 404);
  },
  queue: (batch, env, ctx) => worker.queue(batch, env, ctx),
};`;

export function makeWorker(fake, { vars = {}, consumer = true, persist = null, log = false, noR2 = false, bundle = null } = {}) {
  const code = readFileSync(bundle || join(ROOT, "dist", "worker.js"), "utf8");
  return new Miniflare({
    ...(persist ? { resourcePersistencePath: persist } : {}),
    workers: [{
      config: {
        name: "w", compatibilityDate: "2026-12-01",
        manifest: { mainModule: "test.mjs", modulesRoot: "/", modules: { "test.mjs": { type: "esm", contents: TEST_ENTRY }, "worker.js": { type: "esm", contents: code } } },
        exports: { ForestJob: { type: "durable-object", storage: "sqlite" }, AoiLayers: { type: "durable-object", storage: "sqlite" } },
        triggers: consumer ? [{ type: "queue", name: "tt-forest-steps", maxBatchSize: 1, maxBatchTimeout: 1, maxRetries: 10, retryDelay: 0 }] : [],
        env: {
          FOREST_JOB: { type: "durable-object", worker: "w", exportName: "ForestJob" },
          AOI_LAYERS: { type: "durable-object", worker: "w", exportName: "AoiLayers" },
          FOREST_STEPS: { type: "queue", name: "tt-forest-steps" },
          ...(noR2 ? {} : { TILES: { type: "r2", name: "tt-forest-tiles" } }),
          EE_SA_EMAIL: { type: "text", value: "test-sa@test-project.iam.gserviceaccount.com" },
          EE_SA_PRIVATE_KEY: { type: "text", value: privateKey },
          ...Object.fromEntries(Object.entries({
            EE_PROJECT: fake.project, STEP_BUDGET: "3", TT_ALLOW_TODAY_OVERRIDE: "1", TT_EXPOSE_METRICS: "1",
            RETRY_BASE_S: "0", TILE_BACKOFF_SCALE: "0.001", LOG_STEPS: log ? "1" : "0", ...vars,
          }).map(([k, v]) => [k, { type: "text", value: String(v) }])),
        },
      },
      dev: { outboundService: { type: "fetcher", handler: fake.handler } },
    }],
  });
}

export const tempDir = (tag) => mkdtempSync(join(tmpdir(), `tt-fw-${tag}-`));
export const rmDir = (d) => { try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows file locks */ } };

export class Client {
  constructor(mf) { this.mf = mf; }
  async req(method, path, body, headers = {}) {
    const r = await this.mf.dispatchFetch(`http://worker${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ct = r.headers.get("content-type") || "";
    const data = ct.startsWith("application/json") ? await r.json() : Buffer.from(await r.arrayBuffer());
    return { status: r.status, headers: r.headers, data };
  }
  get(p, h) { return this.req("GET", p, undefined, h); }
  post(p, b, h) { return this.req("POST", p, b ?? {}, h); }
  job(jobId, method, args) { return this.post(`/__test/job/${jobId}/${method}`, args ?? null).then((r) => r.data); }
  layers(aid, method, args) { return this.post(`/__test/layers/${encodeURIComponent(aid)}/${method}`, args ?? null).then((r) => r.data); }
  async waitFor(jobId, pred, timeoutMs = 120_000) {
    const t0 = Date.now();
    for (;;) {
      const s = (await this.get(`/api/jobs/${jobId}`)).data;
      if (pred(s)) return s;
      if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for job ${jobId}: ${JSON.stringify(s)}`);
      await sleep(40);
    }
  }
  waitTerminal(jobId, timeoutMs) { return this.waitFor(jobId, (s) => ["READY", "ERROR", "CANCELLED"].includes(s?.status), timeoutMs); }
}

/** The job request of a recorded parity case, as a client would POST it. */
export const caseBody = (c) => ({
  geometry: c.input.geometry, name: c.input.name, analysisId: c.input.analysisId,
  baselineYear: c.input.baselineYear, comparisonYear: c.input.comparisonYear, scope: c.input.scope, today: c.input.today,
});
