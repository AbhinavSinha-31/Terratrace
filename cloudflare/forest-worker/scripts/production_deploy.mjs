// PRODUCTION deployment of the Forest Change Worker (wrangler.jsonc top level: Worker terratrace-forest-worker).
//
//   node scripts/production_deploy.mjs            PLAN (read-only): login, existing resources, secrets, what --apply does
//   node scripts/production_deploy.mjs --apply    create missing Queues / R2 bucket, build (no test hooks), deploy,
//                                                 set missing secrets
//        [--redeploy-only]                        build + deploy only (code change; secrets and resources untouched)
//        [--rotate-token]                         generate a NEW API token and put it (Render must then be updated)
//
// Separate from staging in everything: Worker, Queues (tt-forest-steps, -dlq), R2 bucket (tt-forest-tiles, private),
// Durable Object namespaces, API token. Nothing is routed to a custom domain: the Worker is reachable only on its
// workers.dev URL, and every route except /api/health requires "Authorization: Bearer <TT_API_TOKEN>".
//
// Secrets: EE_SA_EMAIL and EE_SA_PRIVATE_KEY come from the key file named by EE_SA_KEY_PATH and are piped to
// `wrangler secret put` on stdin — never printed, never written to disk. TT_API_TOKEN is generated once and kept OUTSIDE
// the repository in %LOCALAPPDATA%\TerraTrace\forest-prod\api-token (the value Render's TT_FOREST_WORKER_TOKEN must hold);
// production.json beside it records the URL and the deployed version (not secret).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { wrangler } from "./staging_deploy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const WORKER = "terratrace-forest-worker";
const QUEUES = ["tt-forest-steps", "tt-forest-steps-dlq"];
const BUCKET = "tt-forest-tiles";   // must equal the top-level r2_buckets[TILES].bucket_name (tests/config.test.mjs)
const SECRETS = ["EE_SA_EMAIL", "EE_SA_PRIVATE_KEY", "TT_API_TOKEN"];
const argv = new Set(process.argv.slice(2));
const APPLY = argv.has("--apply") || argv.has("--redeploy-only");
const PROD_DIR = join(process.env.LOCALAPPDATA, "TerraTrace", "forest-prod");
const TOKEN_FILE = join(PROD_DIR, "api-token");
const INFO_FILE = join(PROD_DIR, "production.json");
const step = (s) => console.log(`\n── ${s}`);
// Wrangler's top-level environment = no --env flag.
const TOP = [];

step("Cloudflare login");
const who = wrangler(["whoami"], { quiet: true });
if (!who.ok || /not authenticated/i.test(who.out)) { console.log("NOT LOGGED IN. Run `wrangler login` once. Stopping."); process.exit(3); }
console.log(`account id: ${[...new Set(who.out.match(/\b[0-9a-f]{32}\b/g) || [])].join(", ") || "(not found)"}`);

let have = [];
if (!argv.has("--redeploy-only")) {
  step("Resources");
  const ql = wrangler(["queues", "list"], { quiet: true });
  const rl = wrangler(["r2", "bucket", "list"], { quiet: true });
  if (!ql.ok || !rl.ok) { console.log(`cannot list resources: ${(ql.ok ? rl : ql).out.trim().split("\n").pop()}`); process.exit(4); }
  const missingQueues = QUEUES.filter((q) => !new RegExp(`\\b${q}\\b(?!-)`).test(ql.out));
  const missingBucket = !new RegExp(`^name:\\s+${BUCKET}\\s*$`, "m").test(rl.out);
  let publicAccess = null;
  if (!missingBucket) {
    const dev = wrangler(["r2", "bucket", "dev-url", "get", BUCKET], { quiet: true });
    const dom = wrangler(["r2", "bucket", "domain", "list", BUCKET], { quiet: true });
    publicAccess = { devUrl: /is disabled/i.test(dev.out) ? "disabled" : dev.ok ? "ENABLED" : "unknown", customDomains: /no custom domains/i.test(dom.out) ? "none" : dom.ok ? "PRESENT" : "unknown" };
  }
  const bucketPrivate = !publicAccess || (publicAccess.devUrl === "disabled" && publicAccess.customDomains === "none");
  console.log(`queues   : ${QUEUES.map((q) => `${q} ${missingQueues.includes(q) ? "MISSING" : "exists"}`).join(", ")}`);
  console.log(`R2       : ${BUCKET} ${missingBucket ? "MISSING" : "exists"}${publicAccess ? ` (r2.dev URL ${publicAccess.devUrl}, custom domains ${publicAccess.customDomains})` : ""}`);
  const sl = wrangler(["secret", "list", ...TOP, "--name", WORKER, "--format", "json"], { quiet: true });
  try { have = JSON.parse(sl.out.slice(sl.out.indexOf("["))).map((s) => s.name); } catch { /* not deployed yet */ }
  console.log(`secrets  : ${SECRETS.map((s) => `${s} ${have.includes(s) ? "set" : "missing"}`).join(", ")}`);
  console.log(`api token: ${existsSync(TOKEN_FILE) ? "local copy exists" : "will be generated"} (${TOKEN_FILE})`);
  if (!APPLY) {
    step("PLAN (nothing changed). --apply would:");
    for (const q of missingQueues) console.log(`  wrangler queues create ${q}`);
    if (missingBucket) console.log(`  wrangler r2 bucket create ${BUCKET}   (private: no r2.dev URL, no custom domain)`);
    if (!bucketPrivate) console.log("  (blocked: the tile bucket has public access)");
    console.log(`  node scripts/build.mjs && wrangler deploy   → https://${WORKER}.<subdomain>.workers.dev`);
    for (const s of SECRETS) if (!have.includes(s) || (s === "TT_API_TOKEN" && argv.has("--rotate-token"))) console.log(`  wrangler secret put ${s}   (value piped on stdin, not printed)`);
    process.exit(0);
  }
  if (!bucketPrivate) { console.log("Stopping: the tile bucket must not be publicly accessible."); process.exit(8); }
  step("Create missing resources");
  for (const q of missingQueues) if (!wrangler(["queues", "create", q]).ok) process.exit(5);
  if (missingBucket && !wrangler(["r2", "bucket", "create", BUCKET]).ok) process.exit(5);
}

step("Build (production: test hooks compiled out) + deploy");
const b = spawnSync(process.execPath, [join(here, "build.mjs")], { cwd: ROOT, stdio: "inherit", env: process.env });
if (b.status !== 0) process.exit(6);
const bundle = readFileSync(join(ROOT, "dist", "worker.js"), "utf8");
if (bundle.includes("TT_ENABLE_TEST_HOOKS") || bundle.includes("synthetic transient fault")) { console.log("Stopping: the bundle contains staging test hooks."); process.exit(6); }
const d = wrangler(["deploy", ...TOP]);
if (!d.ok) process.exit(7);
const url = (d.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/) || [])[0] || null;
const version = (d.out.match(/Current Version ID:\s*([0-9a-f-]{36})/) || [])[1] || null;
mkdirSync(PROD_DIR, { recursive: true });
const prev = existsSync(INFO_FILE) ? JSON.parse(readFileSync(INFO_FILE, "utf8")) : {};
writeFileSync(INFO_FILE, JSON.stringify({ ...prev, url: url || prev.url, worker: WORKER, bucket: BUCKET, queues: QUEUES, lastVersion: version, deployedAt: new Date().toISOString() }, null, 1));
console.log(`url: ${url || prev.url || "(not found in wrangler output)"}  version: ${version}`);
if (argv.has("--redeploy-only")) process.exit(0);

step("Secrets (values piped on stdin; never printed)");
const want = (s) => !have.includes(s) || (s === "TT_API_TOKEN" && argv.has("--rotate-token"));
let sa = null;
if (want("EE_SA_EMAIL") || want("EE_SA_PRIVATE_KEY")) {
  const kp = process.env.EE_SA_KEY_PATH;
  if (!kp) { console.log("EE_SA_KEY_PATH is not set — Earth Engine secrets NOT set. Stopping."); process.exit(8); }
  sa = JSON.parse(readFileSync(kp, "utf8"));
  if (sa.type !== "service_account" || !sa.client_email || !sa.private_key) { console.log("Not a service-account key — stopping."); process.exit(8); }
}
const put = (name, value) => {
  const r = wrangler(["secret", "put", name, ...TOP, "--name", WORKER], { input: value, quiet: true });
  console.log(`${name}: ${r.ok ? "set" : "FAILED — " + r.out.replace(/[\s\S]*?(✘|ERROR)/, "$1").split("\n")[0]}`);
  if (!r.ok) process.exit(9);
};
if (want("EE_SA_EMAIL")) put("EE_SA_EMAIL", sa.client_email);
if (want("EE_SA_PRIVATE_KEY")) put("EE_SA_PRIVATE_KEY", sa.private_key);
if (want("TT_API_TOKEN")) {
  if (!existsSync(TOKEN_FILE) || argv.has("--rotate-token")) writeFileSync(TOKEN_FILE, randomBytes(32).toString("base64url"), { mode: 0o600 });
  put("TT_API_TOKEN", readFileSync(TOKEN_FILE, "utf8").trim());
}
console.log(`\nDone. Production URL: ${url || prev.url}. Render needs TT_FOREST_WORKER_URL = that URL and TT_FOREST_WORKER_TOKEN = the contents of ${TOKEN_FILE}.`);
