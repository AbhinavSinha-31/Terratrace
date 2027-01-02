// HTTP API of the Forest Change Worker.
//   POST /api/jobs/forest-change      { geometry, name?, analysisId?, baselineYear, comparisonYear, scope? }  → 202
//   GET  /api/jobs/:jobId             job status / progress
//   POST /api/jobs/:jobId/cancel
//   GET  /api/jobs/:jobId/result      the analysis result (as the Python backend returns it) once READY
//   GET  /api/tiles/:aid/:kind/:year/:z/:x/:y[?baseline=YYYY]   Forest Change map tiles (R2-cached)
//   PUT|GET /api/store/:ns/:key       the backend's method-versioned documents, integrity-checked (store.js)
import { begin, AnalysisError } from "../../forest-js/src/forest/pipeline.js";
import { LAYER_KINDS, TWO_YEAR_KINDS, layerName, tileRouteError, tileCacheKey, TILE_STYLE_VERSION } from "../../forest-js/src/forest/layers.js";
import { METHOD_VERSION } from "../../forest-js/src/forest/science.js";
import { F } from "../../forest-js/src/ee/serializer.js";
import { pyDumps } from "../../forest-js/src/ee/pyjson.js";
import { tileUrl } from "./ee.js";
import { sha256Hex } from "./consumer.js";
import { handleStore } from "./store.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
const err = (status, code, message, retryable = false, headers = {}) => json({ error: { code, message, retryable } }, status, headers);
const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const todayUtc = (env) => (env.TT_ALLOW_TODAY_OVERRIDE === "1" && env.TT_TODAY) || new Date().toISOString().slice(0, 10);

/** analysis.register_aoi: aid = "aoi-" + sha1(json.dumps(validated geometry, sort_keys=True))[:12] (coordinates are floats). */
async function customAoiId(geometry) {
  const floats = (c) => (Array.isArray(c) ? c.map(floats) : F(c));
  const text = pyDumps({ coordinates: floats(geometry.coordinates), type: geometry.type });
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return `aoi-${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12)}`;
}

const jobStub = (env, jobId) => env.FOREST_JOB.get(env.FOREST_JOB.idFromName(jobId));
const layersStub = (env, aid) => env.AOI_LAYERS.get(env.AOI_LAYERS.idFromName(aid));

async function createJob(request, env) {
  let body;
  try { body = await request.json(); } catch { return err(400, "invalid_json", "The request body is not JSON."); }
  const b = Number(body?.baselineYear), c = Number(body?.comparisonYear);
  if (!Number.isInteger(b) || !Number.isInteger(c) || !(b < c)) return err(422, "invalid_window", "The comparison year must be after the baseline year.");
  const scope = body.scope ?? "window";
  if (!["window", "history", "all"].includes(scope)) return err(422, "invalid_scope", "scope must be window, history or all.");
  const now = Date.now();
  const input = {
    geometry: body.geometry, name: typeof body.name === "string" ? body.name.slice(0, 120) : "Selected area",
    baselineYear: b, comparisonYear: c, scope, today: (env.TT_ALLOW_TODAY_OVERRIDE === "1" && body.today) || todayUtc(env),
    analysisId: typeof body.analysisId === "string" && /^[a-z0-9-]{1,80}$/.test(body.analysisId) ? body.analysisId : null,
    // provider deadline: Python gives a job ee_timeout_s + ee_request_deadline_s (300 s) from its start
    deadlineMs: now + Number(env.ANALYSIS_BUDGET_MS || 300_000),
    splitBuild: true, compsPerStep: Number(env.STEP_BUDGET || 3),
  };
  let first;
  try {
    first = begin({ ...input, analysisId: input.analysisId || "pending" });
  } catch (e) {
    if (e instanceof AnalysisError || e?.code) return err(422, e.code || "invalid_aoi", e.message);
    return err(422, "invalid_aoi", "The area could not be read as a GeoJSON polygon.");
  }
  if (!input.analysisId) {
    input.analysisId = await customAoiId(first.state.aoi.geometry);
    first = begin(input);
  }
  // The deadline is the only per-submission field; idempotency compares the analysis itself.
  const { deadlineMs: _d, ...identity } = input;
  const inputHash = await sha256Hex(JSON.stringify(identity));
  const idem = request.headers.get("Idempotency-Key");
  if (idem !== null && !/^[\x21-\x7e]{1,200}$/.test(idem)) return err(400, "invalid_idempotency_key", "Idempotency-Key must be 1–200 printable characters.");
  const idemKeyHash = idem === null ? null : await sha256Hex(`forest-change\u0000${idem}`);
  const jobId = idemKeyHash ? `j-${idemKeyHash.slice(0, 32)}` : `j-${crypto.randomUUID()}`;
  const r = await jobStub(env, jobId).create({ jobId, analysisId: input.analysisId, stateText: JSON.stringify(first.state), inputHash, idemKeyHash, label: first.local || first.request?.label });
  if (r.conflict) return err(409, "idempotency_conflict", "This Idempotency-Key was used for a different analysis request.");
  if (r.created) await layersStub(env, input.analysisId).register({ aid: input.analysisId, geometry: first.state.aoi.geometry });
  return json({ ...r.status, links: { self: `/api/jobs/${jobId}`, result: `/api/jobs/${jobId}/result`, cancel: `/api/jobs/${jobId}/cancel` } }, r.created ? 202 : 200);
}

// ------------------------------------------------------------------------------------------------------- tiles
const BACKOFF_S = [1, 2, 4, 8];
const MAX_RETRY_AFTER_S = 15;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TileExpired extends Error {}
class TileUnavailable extends Error {}

/** services/tiles.py _fetch: 200 image/* = the tile; 400/401/403/404 = map name rejected; 429/5xx/network = back off. */
async function fetchTile(env, url, stats) {
  const scale = Number(env.TILE_BACKOFF_SCALE || 1);
  let last = "unknown";
  for (let attempt = 0; attempt <= BACKOFF_S.length; attempt++) {
    let r = null;
    try { stats.tileFetches++; r = await fetch(url, { signal: AbortSignal.timeout(60_000) }); } catch (e) { last = e?.name || "network"; }
    if (r) {
      if (r.status === 200 && (r.headers.get("content-type") || "").startsWith("image/")) return { bytes: await r.arrayBuffer(), contentType: r.headers.get("content-type") };
      if ([400, 401, 403, 404].includes(r.status)) { await r.body?.cancel(); throw new TileExpired(`HTTP ${r.status}`); }
      last = `HTTP ${r.status}`;
      await r.body?.cancel();
      if (!RETRY_STATUS.has(r.status)) throw new TileUnavailable(last);
    }
    if (attempt === BACKOFF_S.length) break;
    let delay = BACKOFF_S[attempt] * (1 + Math.random() * 0.25);
    if (r?.status === 429) { const ra = Number(r.headers.get("retry-after")); if (Number.isFinite(ra) && ra > 0) delay = Math.min(MAX_RETRY_AFTER_S, Math.max(delay, ra)); }
    await sleep(delay * 1000 * scale);
  }
  throw new TileUnavailable(last);
}

const tileResponse = (bytes, cache) => new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=3600", "x-tt-tile-cache": cache } });

async function serveTile(env, url, aid, kind, year, z, x, y) {
  const notFound = (m = "This map layer does not exist for this analysis.") => err(404, "not_found", m);
  if (!(aid.length >= 1 && aid.length <= 80) || !LAYER_KINDS.includes(kind)) return notFound();
  if (!(x < 2 ** z && y < 2 ** z)) return notFound("This map tile does not exist.");
  const bq = url.searchParams.get("baseline");
  let baseline = bq === null || bq === "" ? null : Number(bq);
  if (baseline !== null && !Number.isInteger(baseline)) return err(422, "invalid_baseline", "baseline must be a year.");
  const routeErr = tileRouteError(kind, year, baseline, todayUtc(env));
  if (routeErr) return err(routeErr.status, routeErr.code, routeErr.message);
  const stub = layersStub(env, aid);
  if (TWO_YEAR_KINDS.includes(kind) && baseline === null) {
    const info = await stub.info();
    if (!info) return notFound();
    const candidates = [...new Set(info.windows.filter(([, cmp]) => cmp === year).map(([b]) => b))].sort();
    if (candidates.length !== 1) return notFound("This change layer needs its baseline year (?baseline=YYYY).");
    baseline = candidates[0];
  }
  if (TWO_YEAR_KINDS.includes(kind) && !(baseline < year)) return notFound();
  const layer = layerName(kind, baseline);
  const key = tileCacheKey(layer, aid, year, z, x, y);

  // R2 is optional: without the TILES binding (staging before R2 is enabled) every tile is fetched from Earth Engine
  // and served uncached ("x-tt-tile-cache: bypass"); map ids are still cached in AoiLayers.
  // R2 is only a cache: a failed read is treated as a miss, a failed write still serves the tile ("unstored").
  let hit = null;
  if (env.TILES) {
    try { hit = await env.TILES.get(key); } catch (e) { console.error({ op: "r2.get", key, error: String(e?.message || e).slice(0, 200) }); }
  }
  if (hit) {
    const m = hit.customMetadata || {};
    // a cached object is served only if it is what this key promises (method, style, area, layer, year, tile)
    if (m.method === METHOD_VERSION && m.style === TILE_STYLE_VERSION && m.aid === aid && m.layer === layer && m.year === String(year) && m.zxy === `${z}/${x}/${y}`) {
      return tileResponse(hit.body, "hit");
    }
  }
  const stats = { tileFetches: 0 };
  for (let attempt = 1; attempt <= 2; attempt++) {
    let t;
    try { t = await stub.template({ kind, year, baseline, wait: attempt === 1 }); } catch (e) { return err(503, "tiles_unavailable", "Map tiles are temporarily unavailable.", true, { "retry-after": "5" }); }
    if (t.notFound) return notFound();
    if (t.pending) return err(503, "tiles_unavailable", "This map layer is being prepared; retry shortly.", true, { "retry-after": "3" });
    if (t.unavailable) return err(503, "tiles_unavailable", "Map tiles are temporarily unavailable.", true, { "retry-after": String(t.retryAfterS) });
    let tile;
    try {
      tile = await fetchTile(env, tileUrl(t.name, z, x, y), stats);
    } catch (e) {
      if (e instanceof TileExpired) { await stub.expire({ key: t.key, name: t.name }); if (attempt === 2) break; continue; }
      return err(503, "tiles_unavailable", "Map tiles are temporarily unavailable.", true, { "retry-after": "5" });
    }
    if (!env.TILES) return tileResponse(tile.bytes, "bypass");
    try {
      await env.TILES.put(key, tile.bytes, {
        httpMetadata: { contentType: tile.contentType },
        customMetadata: { method: METHOD_VERSION, style: TILE_STYLE_VERSION, aid, layer, year: String(year), zxy: `${z}/${x}/${y}`, mapRequestSha256: t.wireSha256, mapName: t.name, fetchedAt: new Date().toISOString(), eeContentType: tile.contentType },
      });
    } catch (e) {
      console.error({ op: "r2.put", key, error: String(e?.message || e).slice(0, 200) });
      return tileResponse(tile.bytes, "unstored");
    }
    return tileResponse(tile.bytes, "miss");
  }
  return err(503, "tiles_unavailable", "Map tiles are temporarily unavailable.", true, { "retry-after": "5" });
}

// ------------------------------------------------------------------------------------------------------- access
// Staging guard: with TT_REQUIRE_API_TOKEN=1 every route except /api/health needs "Authorization: Bearer <TT_API_TOKEN>"
// (a Worker secret). Fail closed: required but not configured → 503. Compared as SHA-256 digests (constant length).
async function authorized(request, env) {
  if (env.TT_REQUIRE_API_TOKEN !== "1" && !env.TT_API_TOKEN) return { ok: true };
  if (!env.TT_API_TOKEN) return { ok: false, response: err(503, "not_configured", "The API is not configured.") };
  const m = /^Bearer ([\x21-\x7e]{16,512})$/.exec(request.headers.get("authorization") || "");
  if (m) {
    const [a, b] = await Promise.all([m[1], env.TT_API_TOKEN].map((t) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))));
    const x = new Uint8Array(a), y = new Uint8Array(b);
    let d = 0;
    for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
    if (d === 0) return { ok: true };
  }
  return { ok: false, response: err(401, "unauthorized", "A valid API token is required.", false, { "www-authenticate": "Bearer" }) };
}

// ------------------------------------------------------------------------------------------------------- router
export async function handleFetch(request, env) {
  const url = new URL(request.url);
  const p = url.pathname.split("/").filter(Boolean);
  try {
    if (p[0] !== "api") return err(404, "not_found", "Not found.");
    if (p[1] === "health" && p.length === 2) return json({ ok: true, method: METHOD_VERSION });
    const auth = await authorized(request, env);
    if (!auth.ok) return auth.response;
    if (p[1] === "jobs") {
      if (p.length === 3 && p[2] === "forest-change" && request.method === "POST") return await createJob(request, env);
      const jobId = p[2];
      if (!jobId || !JOB_ID.test(jobId)) return err(404, "not_found", "Unknown job.");
      const stub = jobStub(env, jobId);
      if (p.length === 3 && request.method === "GET") { const s = await stub.status(); return s ? json(s) : err(404, "not_found", "Unknown job."); }
      if (p.length === 4 && p[3] === "cancel" && request.method === "POST") { const s = await stub.cancel(); return s ? json(s) : err(404, "not_found", "Unknown job."); }
      if (p.length === 4 && p[3] === "result" && request.method === "GET") {
        const r = await stub.result();
        if (!r) return err(404, "not_found", "Unknown job.");
        if (!r.resultText) return json({ error: { code: "not_ready", message: `The job is ${r.status.status}.`, retryable: !["ERROR", "CANCELLED"].includes(r.status.status) }, job: r.status }, 409);
        return new Response(r.resultText, { headers: JSON_HEADERS });
      }
      if (p.length === 4 && p[3] === "metrics" && request.method === "GET" && env.TT_EXPOSE_METRICS === "1") { const m = await stub.metrics(); return m ? json(m) : err(404, "not_found", "Unknown job."); }
      if (p.length === 4 && p[3] === "_test" && request.method === "POST" && __TT_TEST_HOOKS__ && env.TT_ENABLE_TEST_HOOKS === "1") {
        let b = {};
        try { b = await request.json(); } catch { /* empty */ }
        const r = await stub.testHook({ transientFaults: Number(b.transientFaults) || 0, duplicates: Number(b.duplicates) || 0 });
        return r ? json(r) : err(404, "not_found", "Unknown job.");
      }
      if (p.length === 4 && p[3] === "events" && request.method === "GET" && __TT_TEST_HOOKS__ && env.TT_ENABLE_TEST_HOOKS === "1") { return json(await stub.eventLog()); }
      return err(405, "method_not_allowed", "Method not allowed.");
    }
    if (p[1] === "store" && p.length === 4) return await handleStore(request, env, p[2], decodeURIComponent(p[3]));
    if (p[1] === "tiles" && p.length === 8 && request.method === "GET") {
      const [, , aid, kind, ys, zs, xs, yys] = p;
      const ints = [ys, zs, xs, yys].map((v) => (/^\d{1,7}$/.test(v) ? Number(v) : NaN));
      if (ints.some(Number.isNaN) || ints[1] > 24) return err(404, "not_found", "This map tile does not exist.");
      return await serveTile(env, url, decodeURIComponent(aid), kind, ints[0], ints[1], ints[2], ints[3]);
    }
    return err(404, "not_found", "Not found.");
  } catch (e) {
    console.error(JSON.stringify({ route: url.pathname, error: e?.name, code: e?.code }));
    return err(500, "internal_error", "Something went wrong.", true);
  }
}
