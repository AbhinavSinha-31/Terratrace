// Google OAuth access tokens for Earth Engine, using only Web Crypto + fetch (no Google SDK).
//
// Two credential modes (secrets only from the environment; nothing is ever logged or returned to a client):
//   service account : EE_SA_EMAIL + EE_SA_PRIVATE_KEY (PKCS#8 PEM)  → RS256 JWT → jwt-bearer grant   (production design)
//   user (local dev): EE_REFRESH_TOKEN + EE_OAUTH_CLIENT_ID/SECRET  → refresh_token grant           (this machine)
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SCOPES = ["https://www.googleapis.com/auth/earthengine", "https://www.googleapis.com/auth/cloud-platform"];
const EARLY_REFRESH_S = 120;

let cached = null; // { token, exp, mode } — per isolate; never serialised

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));

export async function importPkcs8(pem) {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

/** RS256-signed assertion for Google's jwt-bearer grant (RFC 7523). */
export async function signServiceAccountJwt(key, email, nowS = Math.floor(Date.now() / 1000)) {
  const header = { alg: "RS256", typ: "JWT" };
  const claims = { iss: email, scope: SCOPES.join(" "), aud: TOKEN_URL, iat: nowS, exp: nowS + 3600 };
  const input = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
  return `${input}.${b64url(sig)}`;
}

export class AuthError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

async function exchange(form, timeoutMs) {
  let r;
  try {
    r = await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams(form), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new AuthError(e?.name === "TimeoutError" ? "auth_timeout" : "auth_network", "Google OAuth could not be reached", 503);
  }
  const body = await r.json().catch(() => ({}));
  // Only Google's error CODE is kept (e.g. invalid_grant); the description can echo identifiers, so it is dropped.
  if (!r.ok || !body.access_token) throw new AuthError(`auth_${body.error || r.status}`, "Earth Engine credentials were rejected", r.status === 400 || r.status === 401 ? 401 : 502);
  return { token: body.access_token, exp: Date.now() / 1000 + (body.expires_in || 3600) };
}

export async function getAccessToken(env, { force = false, timeoutMs = 10_000 } = {}) {
  if (!force && cached && cached.exp - EARLY_REFRESH_S > Date.now() / 1000) return { ...cached, reused: true };
  let t, mode;
  if (env.EE_SA_EMAIL && env.EE_SA_PRIVATE_KEY) {
    mode = "service_account";
    const key = await importPkcs8(env.EE_SA_PRIVATE_KEY);
    t = await exchange({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await signServiceAccountJwt(key, env.EE_SA_EMAIL) }, timeoutMs);
  } else if (env.EE_REFRESH_TOKEN && env.EE_OAUTH_CLIENT_ID && env.EE_OAUTH_CLIENT_SECRET) {
    mode = "user_refresh_token";
    t = await exchange({ grant_type: "refresh_token", refresh_token: env.EE_REFRESH_TOKEN, client_id: env.EE_OAUTH_CLIENT_ID, client_secret: env.EE_OAUTH_CLIENT_SECRET }, timeoutMs);
  } else {
    throw new AuthError("auth_not_configured", "Earth Engine credentials are not configured", 503);
  }
  cached = { ...t, mode };
  return { ...cached, reused: false };
}

export function _expireCachedTokenForTest() { if (cached) cached.exp = 0; }
