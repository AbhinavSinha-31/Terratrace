// TerraTrace — Earth Engine REST proof of concept (local only). Never returns or logs a token or key.
import { getAccessToken, importPkcs8, signServiceAccountJwt, AuthError, _expireCachedTokenForTest } from "./auth.js";
import { compute, eeRequest, EeError } from "./ee.js";
import { call, expression, imageLoad, polygon } from "./expr.js";

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const fail = (e) => json({ ok: false, code: e.code || "error", message: e.message, retryAfterS: e.retryAfterS ?? undefined, stats: e.stats }, e.status || 500);

// Silent Valley centre, 4 × 4 km (inside the published study area).
const RING = [[76.45, 11.09], [76.49, 11.09], [76.49, 11.13], [76.45, 11.13], [76.45, 11.09]];
const SRTM_MEAN = () => expression(call("Image.reduceRegion", { image: imageLoad("USGS/SRTMGL1_003"), reducer: call("Reducer.mean"), geometry: polygon(RING), scale: 30, maxPixels: 1e9 }));

async function route(req, env) {
  const url = new URL(req.url);
  const p = url.pathname;
  if (p === "/health") return json({ ok: true, poc: true });

  if (p === "/selftest/jwt") {
    // Service-account JWT path with a THROWAWAY in-memory key (no Google key exists on this machine): sign, then verify.
    const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`;
    const jwt = await signServiceAccountJwt(await importPkcs8(pem), "poc@example.iam.gserviceaccount.com");
    const [h, c, s] = jwt.split(".");
    const sig = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (x) => x.charCodeAt(0));
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", kp.publicKey, sig, new TextEncoder().encode(`${h}.${c}`));
    const claims = JSON.parse(atob(c.replace(/-/g, "+").replace(/_/g, "/")));
    return json({ ok, alg: JSON.parse(atob(h)).alg, aud: claims.aud, scope: claims.scope, lifetime_s: claims.exp - claims.iat });
  }

  if (p === "/ee/token") {
    const t = await getAccessToken(env, { force: url.searchParams.has("force") });
    return json({ ok: true, mode: t.mode, reused: t.reused, expires_in_s: Math.round(t.exp - Date.now() / 1000) });
  }

  if (p === "/ee/compute-min") { const r = await compute(env, SRTM_MEAN()); return json({ ok: true, result: r.data.result, stats: r.stats }); }

  if (p === "/ee/compute" && req.method === "POST") {
    const { expression: e, timeoutMs } = await req.json();
    const r = await compute(env, e, { timeoutMs: timeoutMs || 180_000 });
    return json({ ok: true, result: r.data.result, stats: r.stats });
  }

  if (p === "/ee/map") {
    const vis = expression(call("Image.visualize", { image: imageLoad("USGS/SRTMGL1_003"), min: 0, max: 2500, palette: ["000000", "ffffff"] }));
    const r = await eeRequest(env, `projects/${env.EE_PROJECT}/maps`, { method: "POST", json: { expression: vis, fileFormat: "PNG" } });
    return json({ ok: true, name: r.data.name, stats: r.stats });
  }

  if (p === "/ee/tile") {
    const name = url.searchParams.get("name");
    if (!/^projects\/[a-z0-9-]+\/maps\/[A-Za-z0-9-]+$/.test(name || "")) return json({ ok: false, code: "bad_map_name" }, 400);
    const [z, x, y] = ["z", "x", "y"].map((k) => Number(url.searchParams.get(k)));
    const r = await eeRequest(env, `${name}/tiles/${z}/${x}/${y}`, { raw: true });
    const png = new Uint8Array(r.buf).slice(0, 8).every((b, i) => b === [137, 80, 78, 71, 13, 10, 26, 10][i]);
    return json({ ok: true, contentType: r.contentType, bytes: r.buf.byteLength, isPng: png, stats: r.stats });
  }

  if (p === "/ee/export-test") {
    // Asynchronous operation: export a 1-feature table to a TEST asset, poll the operation, then delete the asset.
    const asset = `projects/${env.EE_PROJECT}/assets/tt_cf_poc_export_test`;
    const fc = expression(call("Collection", { features: [call("Feature", { geometry: call("GeometryConstructors.Point", { coordinates: [76.47, 11.11] }), metadata: { poc: 1 } })] }));
    const sub = await eeRequest(env, `projects/${env.EE_PROJECT}/table:export`, { method: "POST", json: { expression: fc, description: "tt_cf_poc_export_test", assetExportOptions: { earthEngineDestination: { name: asset } } } });
    const op = sub.data.name;
    const polls = [];
    let st = sub.data;
    for (let i = 0; i < 40 && !st.done; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      st = (await eeRequest(env, `${op}`)).data;
      polls.push(st.metadata?.state || (st.done ? "DONE" : "?"));
    }
    let deleted = null;
    if (st.done && !st.error) deleted = (await eeRequest(env, asset, { method: "DELETE" }).then(() => true, (e) => `delete failed: ${e.code}`));
    return json({ ok: !!st.done && !st.error, operation: op.replace(/^projects\/[^/]+\//, "projects/…/"), polls, finalState: st.metadata?.state, error: st.error?.message, testAssetDeleted: deleted });
  }

  if (p === "/ee/error-tests") {
    const out = {};
    // 1. invalid expression → classified 400
    out.invalid_expression = await compute(env, expression(call("Image.load", { id: "NOT/A/REAL/ASSET_tt_poc" }))).then(() => "unexpected success", (e) => e.code);
    // 2. expired token → refreshed once transparently
    _expireCachedTokenForTest();
    out.expired_token_refreshed = await compute(env, SRTM_MEAN()).then((r) => r.stats.tokenRefreshed, (e) => e.code);
    // 3. bad credentials → honest auth error (no secrets in the message)
    out.bad_credentials = await getAccessToken({ EE_REFRESH_TOKEN: "invalid", EE_OAUTH_CLIENT_ID: env.EE_OAUTH_CLIENT_ID, EE_OAUTH_CLIENT_SECRET: env.EE_OAUTH_CLIENT_SECRET }, { force: true }).then(() => "unexpected success", (e) => e.code);
    // restore a valid token for later calls
    await getAccessToken(env, { force: true });
    // 4. client-side timeout → classified, nothing hangs
    out.timeout = await compute(env, SRTM_MEAN(), { timeoutMs: 1 }).then(() => "finished within 1 ms", (e) => e.code);
    return json({ ok: true, results: out });
  }

  // Job architecture: POST creates a persisted job id (D1) and enqueues it; the queue consumer runs the Earth Engine
  // request (network wait is not CPU) and stores the outcome; clients poll GET /jobs/<id>.
  if (p === "/jobs" && req.method === "POST") {
    await ensureJobsTable(env);
    const id = crypto.randomUUID();
    const kind = url.searchParams.get("kind") === "invalid" ? "invalid" : "srtm_mean";
    await env.DB.prepare("INSERT INTO jobs (id, kind, status, created_at) VALUES (?, ?, 'QUEUED', ?)").bind(id, kind, new Date().toISOString()).run();
    await env.JOBS.send({ id, kind });
    return json({ ok: true, id, status: "QUEUED" }, 202);
  }
  if (p.startsWith("/jobs/")) {
    await ensureJobsTable(env);
    const row = await env.DB.prepare("SELECT id, kind, status, attempts, result, error_code, created_at, finished_at FROM jobs WHERE id = ?").bind(p.slice(6)).first();
    return row ? json({ ok: true, ...row, result: row.result ? JSON.parse(row.result) : null }) : json({ ok: false, code: "unknown_job" }, 404);
  }
  return json({ ok: false, code: "not_found" }, 404);
}

async function ensureJobsTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, result TEXT, error_code TEXT, created_at TEXT NOT NULL, finished_at TEXT)").run();
}

const RETRYABLE = new Set(["ee_rate_limited", "ee_unavailable", "ee_network", "ee_request_timeout", "auth_network", "auth_timeout"]);

export default {
  async queue(batch, env) {
    await ensureJobsTable(env);
    for (const msg of batch.messages) {
      const { id, kind } = msg.body;
      await env.DB.prepare("UPDATE jobs SET status = 'RUNNING', attempts = attempts + 1 WHERE id = ?").bind(id).run();
      try {
        const e = kind === "invalid" ? expression(call("Image.load", { id: "NOT/A/REAL/ASSET_tt_poc" })) : SRTM_MEAN();
        const r = await compute(env, e);
        await env.DB.prepare("UPDATE jobs SET status = 'READY', result = ?, finished_at = ? WHERE id = ?").bind(JSON.stringify(r.data.result), new Date().toISOString(), id).run();
        msg.ack();
      } catch (err) {
        const code = err.code || "internal";
        if (RETRYABLE.has(code) && msg.attempts < 3) { await env.DB.prepare("UPDATE jobs SET status = 'QUEUED', error_code = ? WHERE id = ?").bind(code, id).run(); msg.retry({ delaySeconds: 10 }); }
        else { await env.DB.prepare("UPDATE jobs SET status = 'ERROR', error_code = ?, finished_at = ? WHERE id = ?").bind(code, new Date().toISOString(), id).run(); msg.ack(); }
      }
    }
  },
  async fetch(req, env) {
    try { return await route(req, env); }
    catch (e) { if (e instanceof EeError || e instanceof AuthError) return fail(e); return json({ ok: false, code: "internal", message: String(e?.message || e).slice(0, 200) }, 500); }
  },
};
