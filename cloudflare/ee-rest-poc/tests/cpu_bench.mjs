// CPU (not wall) cost of the Worker's own code paths, measured with process.cpuUsage() in V8 (Node), network replaced by
// recorded Earth Engine responses. Usage: node tests/cpu_bench.mjs <dir with python_expr_N.json / python_res_N.json>
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { importPkcs8, signServiceAccountJwt } from "../src/auth.js";
import { compute } from "../src/ee.js";

const dir = process.argv[2];
// Windows reports process CPU in ~15.6 ms ticks, so each figure is the CPU of a BATCH divided by its size (warm-up first).
const cpuMs = async (fn, n = 400) => {
  for (let i = 0; i < 20; i++) await fn();
  const a = process.cpuUsage();
  for (let i = 0; i < n; i++) await fn();
  const d = process.cpuUsage(a);
  return { per_call_cpu_ms: +(((d.user + d.system) / 1000) / n).toFixed(3), batch: n };
};

// 1. Service-account path: import PKCS#8 key + RS256 sign (both happen on a token refresh, ~once per hour per isolate).
const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"]);
const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----`;
console.log("sa_jwt_import_and_sign", await cpuMs(async () => signServiceAccountJwt(await importPkcs8(pem), "poc@example.iam.gserviceaccount.com")));

// 2. Each captured TerraTrace request: build body (JSON.parse of the graph stands in for building it in JS) + stringify +
//    parse the recorded Earth Engine response, through the real eeRequest() with fetch mocked.
const env = { EE_PROJECT: "p", EE_REFRESH_TOKEN: "x", EE_OAUTH_CLIENT_ID: "x", EE_OAUTH_CLIENT_SECRET: "x" };
for (let i = 0; existsSync(join(dir, `python_expr_${i}.json`)); i++) {
  const exprText = readFileSync(join(dir, `python_expr_${i}.json`), "utf8");
  const resText = JSON.stringify({ result: JSON.parse(readFileSync(join(dir, `python_res_${i}.json`), "utf8")) });
  globalThis.fetch = async (url) => url.includes("oauth2")
    ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }))
    : new Response(resText, { headers: { "content-type": "application/json" } });
  const r = await cpuMs(async () => compute(env, JSON.parse(exprText)));
  console.log(`terratrace_request_${i}`, { expr_kb: +(exprText.length / 1024).toFixed(1), resp_kb: +(resText.length / 1024).toFixed(1), ...r });
}
