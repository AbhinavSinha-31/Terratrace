// Durable document store for the Python backend (R2, private bucket; bearer-token routes only).
//
//   PUT /api/store/:ns/:key     store one method-versioned JSON document   (header x-tt-sha256 = sha256 of the body)
//   GET /api/store/:ns/:key     read it back, integrity-checked
//
// Why: the backend (Render free plan) keeps its computed results on an ephemeral disk that is emptied on every
// restart / wake. It writes each freshly COMPUTED deterministic document here as well and reads it back on a local miss.
// The Python backend stays the source of truth for what a document means; this store only keeps bytes safe:
//   - one private prefix (store/v1/<ns>/<key>.json) in the Worker's existing R2 bucket, never public, never listed;
//   - the body's SHA-256 is verified on write (against the sender's header) and on every read (against R2 metadata):
//     a truncated or altered object is reported as `store_corrupt`, never served, and never deleted here;
//   - the version in the document must be the one the key promises; method-versioned namespaces must also carry this
//     Worker's METHOD_VERSION (a backend on another method version can neither write nor read them);
//   - results: only deterministic outcomes (READY / UNAVAILABLE / INVALID_ANALYSIS), never a diagnostic envelope;
//   - provenance (producer, engine, source commit, computed_at, stored_at) is kept in R2 custom metadata and returned.
// Nothing here computes anything or calls Earth Engine. There is no delete and no listing route.
import { METHOD_VERSION } from "../../forest-js/src/forest/science.js";
import { sha256Hex } from "./consumer.js";

export const STORE_SCHEMA = "tt-store-1";
export const STORE_PREFIX = "store/v1";
export const MAX_DOC_BYTES = 8 * 1024 * 1024;
export const NAMESPACES = {
  results: { version: "method_version", method: true, statuses: ["READY", "UNAVAILABLE", "INVALID_ANALYSIS"] },
  history: { version: "method_version", method: true },
  availability: { version: "method_version", method: true },
  context: { version: "context_version", method: false },
};
const KEY = /^[a-z0-9][a-z0-9._-]{0,159}$/;
const SHA = /^[0-9a-f]{64}$/;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
const err = (status, code, message, retryable = false) => json({ error: { code, message, retryable } }, status);

export const objectKey = (ns, key) => `${STORE_PREFIX}/${ns}/${key}.json`;

/** Provenance a writer may declare: short, printable, validated — never free text from a document. */
function provenance(request) {
  const h = (n) => (request.headers.get(n) || "").trim();
  const pick = (v, re) => (re.test(v) ? v : "");
  return {
    producer: pick(h("x-tt-producer"), /^[a-z0-9-]{1,40}$/) || "unknown",
    engine: pick(h("x-tt-engine"), /^(worker|python)$/) || "unknown",
    sourceCommit: pick(h("x-tt-source-commit"), /^[0-9a-f]{7,40}$/),
    computedAt: pick(h("x-tt-computed-at"), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/),
  };
}

/** Why a document may not be stored under ns/key, or null. Checked on write AND on read. */
function invalidDoc(ns, key, doc) {
  const rule = NAMESPACES[ns];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["invalid_document", "The document must be a JSON object."];
  const v = doc[rule.version];
  if (typeof v !== "string" || !v || !key.endsWith(`-${v}`)) return ["version_mismatch", `The document's ${rule.version} does not match its key.`];
  if (rule.method && v !== METHOD_VERSION) return ["method_mismatch", `Only ${METHOD_VERSION} documents are stored.`];
  if (rule.statuses && !rule.statuses.includes(doc.status)) return ["not_storable", "Only deterministic outcomes are stored."];
  if (rule.statuses && doc.diagnostic) return ["not_storable", "Diagnostic results are never stored."];
  return null;
}

function metaHeaders(m) {
  return {
    "x-tt-sha256": m.sha256, "x-tt-stored-at": m.storedAt, "x-tt-producer": m.producer, "x-tt-engine": m.engine,
    "x-tt-source-commit": m.sourceCommit || "", "x-tt-computed-at": m.computedAt || "", "x-tt-store-schema": m.schema,
    "x-tt-version": m.version || "",
  };
}

export async function handleStore(request, env, ns, key) {
  if (!NAMESPACES[ns]) return err(404, "not_found", "Unknown store.");
  if (!KEY.test(key)) return err(422, "invalid_key", "Invalid document key.");
  // The store is never open: it needs the API token even where the other routes do not (fail closed).
  if (!env.TT_API_TOKEN) return err(503, "not_configured", "The store is not configured.");
  if (!env.TILES) return err(503, "store_unavailable", "The document store is not available.", true);
  const rkey = objectKey(ns, key);
  if (request.method === "PUT") return put(request, env, ns, key, rkey);
  if (request.method === "GET") return get(env, ns, key, rkey);
  return err(405, "method_not_allowed", "Method not allowed.");
}

async function put(request, env, ns, key, rkey) {
  const declared = (request.headers.get("x-tt-sha256") || "").toLowerCase();
  if (!SHA.test(declared)) return err(422, "integrity_required", "The x-tt-sha256 header (SHA-256 of the body) is required.");
  if (Number(request.headers.get("content-length") || 0) > MAX_DOC_BYTES) {
    try { await request.body?.cancel(); } catch { /* already closed */ }
    return err(413, "too_large", "The document is too large.");
  }
  const text = await request.text();
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_DOC_BYTES) return err(413, "too_large", "The document is too large.");
  const sha = await sha256Hex(text);
  if (sha !== declared) return err(422, "integrity_mismatch", "The body does not match its SHA-256.");
  let doc;
  try { doc = JSON.parse(text); } catch { return err(422, "invalid_json", "The body is not JSON."); }
  const bad = invalidDoc(ns, key, doc);
  if (bad) return err(bad[0] === "method_mismatch" ? 409 : 422, bad[0], bad[1]);
  let existing = null;
  try { existing = await env.TILES.head(rkey); } catch (e) { console.error(JSON.stringify({ op: "store.head", ns, key, error: String(e?.message || e).slice(0, 200) })); }
  if (existing?.customMetadata?.sha256 === sha && await bodyMatches(env, rkey, sha, ns, key)) {
    return json({ stored: false, unchanged: true, sha256: sha, storedAt: existing.customMetadata.storedAt });
  }
  const meta = {
    schema: STORE_SCHEMA, ns, key, sha256: sha, bytes: String(bytes), version: doc[NAMESPACES[ns].version],
    workerMethod: METHOD_VERSION, storedAt: new Date().toISOString(), ...provenance(request),
  };
  try {
    await env.TILES.put(rkey, text, { httpMetadata: { contentType: "application/json; charset=utf-8" }, customMetadata: meta });
  } catch (e) {
    console.error(JSON.stringify({ op: "store.put", ns, key, error: String(e?.message || e).slice(0, 200) }));
    return err(503, "store_unavailable", "The document could not be stored.", true);
  }
  console.log(JSON.stringify({ op: "store.put", ns, key, sha256: sha, bytes, replaced: !!existing, producer: meta.producer, engine: meta.engine }));
  return json({ stored: true, replaced: !!existing, sha256: sha, storedAt: meta.storedAt }, 201);
}

// An identical re-PUT is "unchanged" only if the stored BODY still hashes to its recorded sha: a damaged body with intact
// metadata is overwritten by the verified new body (repair), instead of being kept forever.
async function bodyMatches(env, rkey, sha, ns, key) {
  try {
    const obj = await env.TILES.get(rkey);
    if (obj && (await sha256Hex(await obj.text())) === sha) return true;
  } catch (e) {
    console.error(JSON.stringify({ op: "store.verify", ns, key, error: String(e?.message || e).slice(0, 200) }));
  }
  console.error(JSON.stringify({ op: "store.repair", ns, key }));
  return false;
}

async function get(env, ns, key, rkey) {
  let obj;
  try { obj = await env.TILES.get(rkey); } catch (e) {
    console.error(JSON.stringify({ op: "store.get", ns, key, error: String(e?.message || e).slice(0, 200) }));
    return err(503, "store_unavailable", "The document store is not available.", true);
  }
  if (!obj) return err(404, "not_found", "No stored document.");
  const m = obj.customMetadata || {};
  const corrupt = (why) => {
    console.error(JSON.stringify({ op: "store.corrupt", ns, key, why }));   // kept for inspection: never deleted here
    return err(409, "store_corrupt", "The stored document failed its integrity check.");
  };
  if (m.schema !== STORE_SCHEMA || m.ns !== ns || m.key !== key || !SHA.test(m.sha256 || "")) return corrupt("metadata");
  const text = await obj.text();
  if ((await sha256Hex(text)) !== m.sha256) return corrupt("sha256");
  let doc;
  try { doc = JSON.parse(text); } catch { return corrupt("json"); }
  const bad = invalidDoc(ns, key, doc);
  if (bad) return bad[0] === "method_mismatch" ? err(409, "method_mismatch", bad[1]) : corrupt(bad[0]);
  return new Response(text, { headers: { ...JSON_HEADERS, ...metaHeaders(m) } });
}
