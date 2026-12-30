// Earth Engine REST client (https://earthengine.googleapis.com/v1) — fetch only, honest error classes.
import { getAccessToken, AuthError } from "./auth.js";

const BASE = "https://earthengine.googleapis.com/v1";

export class EeError extends Error {
  constructor(code, message, status, extra = {}) { super(message); this.code = code; this.status = status; Object.assign(this, extra); }
}

/** Classify an Earth Engine HTTP failure. Pure: unit-tested with synthetic responses (tests/unit.mjs). */
export function classify(status, body, headers = new Headers()) {
  const msg = String(body?.error?.message || "");
  if (status === 401) return new EeError("ee_unauthenticated", "Earth Engine rejected the access token", 401);
  if (status === 403) return new EeError("ee_permission_denied", "Earth Engine permission denied for this project", 403);
  if (status === 429 || /quota|rate limit|too many/i.test(msg)) {
    const ra = Number(headers.get("retry-after")) || null;
    return new EeError("ee_rate_limited", "Earth Engine is rate-limiting requests; retry later", 429, { retryAfterS: ra });
  }
  if (/memory limit exceeded/i.test(msg)) return new EeError("earth_engine_memory_limit", "Earth Engine ran out of memory for this computation", 400);
  if (/computation timed out/i.test(msg)) return new EeError("ee_computation_timeout", "Earth Engine computation timed out", 504);
  if (status === 400) return new EeError("ee_invalid_request", `Earth Engine rejected the request: ${msg.slice(0, 200)}`, 400);
  if (status >= 500) return new EeError("ee_unavailable", "Earth Engine is temporarily unavailable", 503);
  return new EeError("ee_error", `Earth Engine error ${status}`, 502);
}

/** One authenticated REST call. A 401 refreshes the token ONCE and retries; nothing else is retried here. */
export async function eeRequest(env, path, { method = "GET", json, timeoutMs = 180_000, raw = false } = {}) {
  const stats = { subrequests: 0, tokenRefreshed: false, requestBytes: 0, responseBytes: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const tok = await getAccessToken(env, { force: attempt > 0 });
    if (!tok.reused) { stats.subrequests++; stats.tokenRefreshed = true; }
    const body = json === undefined ? undefined : JSON.stringify(json);
    stats.requestBytes = body ? body.length : 0;
    let r;
    try {
      stats.subrequests++;
      r = await fetch(`${BASE}/${path}`, {
        method, body, signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${tok.token}`, "Content-Type": "application/json", "x-goog-user-project": env.EE_PROJECT },
      });
    } catch (e) {
      throw new EeError(e?.name === "TimeoutError" ? "ee_request_timeout" : "ee_network", e?.name === "TimeoutError" ? `No Earth Engine answer within ${timeoutMs} ms` : "Earth Engine could not be reached", 504, { stats });
    }
    if (r.status === 401 && attempt === 0) continue; // expired/revoked token: refresh once
    if (!r.ok) { const b = await r.json().catch(() => ({})); throw Object.assign(classify(r.status, b, r.headers), { stats }); }
    if (raw) { const buf = await r.arrayBuffer(); stats.responseBytes = buf.byteLength; return { buf, contentType: r.headers.get("content-type"), stats }; }
    const text = await r.text(); stats.responseBytes = text.length;
    return { data: JSON.parse(text), stats };
  }
}

export const compute = (env, expression, opts) => eeRequest(env, `projects/${env.EE_PROJECT}/value:compute`, { method: "POST", json: { expression }, ...opts });
