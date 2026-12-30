// Earth Engine REST calls of the Forest Change Worker. Authentication and error classification are the proven ones of
// ../ee-rest-poc (service-account JWT → OAuth token, cached per isolate); this file only adds what the forest pipeline
// needs: POSTing request bodies whose bytes are exactly the Python client's (pyDumps wire text — never re-serialised),
// map creation, and unauthenticated tile fetches (as the Python backend does).
import { getAccessToken } from "../../ee-rest-poc/src/auth.js";
import { classify, EeError } from "../../ee-rest-poc/src/ee.js";

export { EeError };
export const EE_BASE = "https://earthengine.googleapis.com";
const API = `${EE_BASE}/v1`;

/** Transient = worth retrying later with the same request (Python's client retries 429 / 5xx the same way). */
export const isTransient = (e) => ["ee_rate_limited", "ee_unavailable", "ee_network", "ee_request_timeout", "auth_timeout", "auth_network"].includes(e?.code)
  || (e?.status >= 500 && e?.code !== "ee_computation_timeout");

/**
 * POST a pre-serialised JSON body. A 401 refreshes the token once. On failure throws EeError with `eeMessage` = Earth
 * Engine's own error text (the pipeline's memory-limit rule reads it, exactly as Python reads the EEException text).
 */
async function postText(env, path, bodyText, timeoutMs, stats) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const tok = await getAccessToken(env, { force: attempt > 0 });
    if (!tok.reused) stats.tokenRequests++;
    let r;
    try {
      stats.subrequests++;
      r = await fetch(`${API}/${path}`, {
        method: "POST", body: bodyText, signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${tok.token}`, "Content-Type": "application/json", "x-goog-user-project": env.EE_PROJECT },
      });
    } catch (e) {
      const timeout = e?.name === "TimeoutError";
      throw new EeError(timeout ? "ee_request_timeout" : "ee_network", timeout ? `No Earth Engine answer within ${timeoutMs} ms` : "Earth Engine could not be reached", 504);
    }
    if (r.status === 401 && attempt === 0) continue;
    const text = await r.text();
    stats.requestBytes += bodyText.length;
    stats.responseBytes += text.length;
    if (!r.ok) {
      let body = {};
      try { body = JSON.parse(text); } catch { /* non-JSON error page */ }
      const err = classify(r.status, body, r.headers);
      err.eeMessage = String(body?.error?.message || `HTTP ${r.status}`);
      throw err;
    }
    return text;
  }
  throw new EeError("ee_unauthenticated", "Earth Engine rejected the access token", 401);
}

/** value:compute with the exact wire text of an Expression: body = json.dumps({"expression": expr}). */
export async function computeWire(env, wire, stats, timeoutMs = Number(env.EE_TIMEOUT_MS || 180_000)) {
  const text = await postText(env, `projects/${env.EE_PROJECT}/value:compute`, `{"expression": ${wire}}`, timeoutMs, stats);
  return JSON.parse(text).result;
}

/** projects.maps.create(fields=name) with the exact getMapId body; returns the map name. */
export async function createMap(env, body, stats, timeoutMs = 60_000) {
  const text = await postText(env, `projects/${env.EE_PROJECT}/maps?fields=name`, body, timeoutMs, stats);
  const name = JSON.parse(text).name;
  if (typeof name !== "string" || !name.startsWith("projects/")) throw new EeError("ee_error", "Earth Engine returned no map name", 502);
  return name;
}

/** tile_fetcher.url_format of ee.data.getMapId: {tile_base_url}/v1/{map name}/tiles/{z}/{x}/{y} (no credentials). */
export const tileUrl = (mapName, z, x, y) => `${EE_BASE}/v1/${mapName}/tiles/${z}/${x}/${y}`;
