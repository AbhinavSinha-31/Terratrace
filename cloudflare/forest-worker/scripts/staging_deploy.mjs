// Staging deployment of the Forest Change Worker (wrangler env "staging").
//
//   node scripts/staging_deploy.mjs            PLAN (read-only): login, account, existing resources, secrets, what --apply does
//   node scripts/staging_deploy.mjs --apply    create missing Queues / R2 bucket, build, deploy, set missing secrets
//        [--rotate-secrets]                    also re-put secrets that already exist
//        [--no-warmup]                         deploy a build without the start-up warm-up (CPU comparison)
//        [--redeploy-only]                     build + deploy only (used mid-run to force fresh isolates)
//        [--no-r2]                             env staging-no-r2: same Worker without the R2 bucket (R2 not enabled)
//
// Secrets: EE_SA_EMAIL and EE_SA_PRIVATE_KEY are read from the key file named by EE_SA_KEY_PATH and piped to
// `wrangler secret put` on stdin — never printed, never written to disk. TT_API_TOKEN (the staging access token) is
// generated once and kept OUTSIDE the repository in %LOCALAPPDATA%\TerraTrace\forest-staging\api-token, which is
// also where the staging URL is recorded (staging.json, not secret).
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const NO_R2 = process.argv.includes("--no-r2");
const ENV = NO_R2 ? "staging-no-r2" : "staging";   // same Worker; staging-no-r2 has no R2 binding (tiles uncached)
const WORKER = "terratrace-forest-staging";
const QUEUES = ["tt-forest-steps-staging", "tt-forest-steps-staging-dlq"];
const BUCKET = "terratrace-forest-staging";   // must equal env.staging r2_buckets[TILES].bucket_name (tests/config.test.mjs)
const SECRETS = ["EE_SA_EMAIL", "EE_SA_PRIVATE_KEY", "TT_API_TOKEN"];
const argv = new Set(process.argv.slice(2));
const APPLY = argv.has("--apply") || argv.has("--redeploy-only");

if (!process.env.LOCALAPPDATA) { console.error("LOCALAPPDATA is not set — stopping."); process.exit(2); }
export const STAGING_DIR = join(process.env.LOCALAPPDATA, "TerraTrace", "forest-staging");
export const TOKEN_FILE = join(STAGING_DIR, "api-token");
export const INFO_FILE = join(STAGING_DIR, "staging.json");

function wranglerJs() {
  for (const base of [join(ROOT, "node_modules") + "/", process.env.TT_TOOLS_DIR && process.env.TT_TOOLS_DIR + "/"].filter(Boolean)) {
    try { return join(dirname(createRequire(base).resolve("wrangler/package.json")), "bin", "wrangler.js"); } catch { /* next */ }
  }
  throw new Error("wrangler not found: npm install, or set TT_TOOLS_DIR");
}
const WR = wranglerJs();
/** Run wrangler; `input` goes to stdin (secrets). Output is returned, never echoed when `quiet`. */
export function wrangler(args, { input, quiet = false } = {}) {
  const r = spawnSync(process.execPath, [WR, ...args], { cwd: ROOT, input, encoding: "utf8", env: { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" }, maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  if (!quiet) process.stdout.write(out.replace(/\n{2,}/g, "\n"));
  return { ok: r.status === 0, out };
}
const step = (s) => console.log(`\n── ${s}`);

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  step("Cloudflare login");
  const who = wrangler(["whoami"], { quiet: true });
  if (!who.ok || /not authenticated/i.test(who.out)) {
    console.log("NOT LOGGED IN. Run `wrangler login` (browser) once, or set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID. Stopping.");
    process.exit(3);
  }
  // account name / id only (the e-mail address is not printed)
  for (const line of who.out.split("\n")) if (/│.*│/.test(line) && !/@/.test(line)) console.log(line.trim());
  console.log(`account id: ${[...new Set(who.out.match(/\b[0-9a-f]{32}\b/g) || [])].join(", ") || "(not found)"}`);

  if (!argv.has("--redeploy-only")) {
    step("Resources");
    const ql = wrangler(["queues", "list"], { quiet: true });
    const rl = wrangler(["r2", "bucket", "list"], { quiet: true });
    const missingQueues = QUEUES.filter((q) => !ql.out.includes(q));
    const r2Enabled = rl.ok;
    const r2Needed = !NO_R2;
    const missingBucket = r2Enabled && !new RegExp(`^name:\\s+${BUCKET}\\s*$`, "m").test(rl.out);
    // the tile bucket must stay private: no r2.dev URL, no custom domain (read-only checks)
    let publicAccess = null;
    if (r2Needed && r2Enabled && !missingBucket) {
      const dev = wrangler(["r2", "bucket", "dev-url", "get", BUCKET], { quiet: true });
      const dom = wrangler(["r2", "bucket", "domain", "list", BUCKET], { quiet: true });
      publicAccess = { devUrl: /is disabled/i.test(dev.out) ? "disabled" : dev.ok ? "ENABLED" : "unknown", customDomains: /no custom domains/i.test(dom.out) ? "none" : dom.ok ? "PRESENT" : "unknown" };
    }
    const bucketPrivate = !publicAccess || (publicAccess.devUrl === "disabled" && publicAccess.customDomains === "none");
    console.log(`queues   : ${QUEUES.map((q) => `${q} ${missingQueues.includes(q) ? "MISSING" : "exists"}`).join(", ")}${ql.ok ? "" : "  (list failed: " + ql.out.trim().split("\n").pop() + ")"}`);
    if (publicAccess) console.log(`R2 access: r2.dev URL ${publicAccess.devUrl}, custom domains ${publicAccess.customDomains}`);
    console.log(`R2       : ${!r2Needed ? "not used (--no-r2: tiles served uncached)" : r2Enabled ? `${BUCKET} ${missingBucket ? "MISSING" : "exists"}` : "R2 NOT AVAILABLE on this account — enable R2 in the dashboard (it may ask for a payment method). Detail: " + rl.out.trim().split("\n").pop()}`);
    const sl = wrangler(["secret", "list", "--env", ENV, "--format", "json"], { quiet: true });
    let have = [];
    try { have = JSON.parse(sl.out.slice(sl.out.indexOf("["))).map((s) => s.name); } catch { /* worker not deployed yet */ }
    console.log(`secrets  : ${SECRETS.map((s) => `${s} ${have.includes(s) ? "set" : "missing"}`).join(", ")}`);
    console.log(`api token: ${existsSync(TOKEN_FILE) ? "local copy exists" : "will be generated"} (${TOKEN_FILE})`);

    if (!APPLY) {
      step("PLAN (nothing changed). --apply would:");
      for (const q of missingQueues) console.log(`  wrangler queues create ${q}`);
      if (r2Needed && missingBucket) console.log(`  wrangler r2 bucket create ${BUCKET}`);
      if (r2Needed && !r2Enabled) console.log("  (blocked: R2 is not enabled on the account — use --no-r2 or enable R2)");
      if (!bucketPrivate) console.log("  (blocked: the tile bucket has public access — disable the r2.dev URL / remove custom domains first)");
      console.log(`  node scripts/build.mjs --staging${argv.has("--no-warmup") ? " --no-warmup" : ""} && wrangler deploy --env ${ENV}   → https://${WORKER}.<subdomain>.workers.dev`);
      for (const s of SECRETS) if (!have.includes(s) || argv.has("--rotate-secrets")) console.log(`  wrangler secret put ${s} --env ${ENV}   (value piped on stdin, not printed)`);
      process.exit(0);
    }
    if (r2Needed && !r2Enabled) { console.log("Stopping: R2 must be enabled first (or deploy with --no-r2)."); process.exit(4); }
    if (!bucketPrivate) { console.log("Stopping: the tile bucket must not be publicly accessible."); process.exit(8); }

    step("Create missing resources");
    for (const q of missingQueues) if (!wrangler(["queues", "create", q]).ok) process.exit(5);
    if (r2Needed && missingBucket && !wrangler(["r2", "bucket", "create", BUCKET]).ok) process.exit(5);
    globalThis.__have = have;
  }

  step("Build + deploy");
  const b = spawnSync(process.execPath, [join(here, "build.mjs"), "--staging", ...(argv.has("--no-warmup") ? ["--no-warmup"] : [])], { cwd: ROOT, stdio: "inherit", env: process.env });
  if (b.status !== 0) process.exit(6);
  const d = wrangler(["deploy", "--env", ENV]);
  if (!d.ok) process.exit(7);
  const url = (d.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/) || [])[0] || null;
  const version = (d.out.match(/Current Version ID:\s*([0-9a-f-]{36})/) || [])[1] || null;
  mkdirSync(STAGING_DIR, { recursive: true });
  const prev = existsSync(INFO_FILE) ? JSON.parse(readFileSync(INFO_FILE, "utf8")) : {};
  writeFileSync(INFO_FILE, JSON.stringify({ ...prev, url: url || prev.url, worker: WORKER, env: ENV, r2: !NO_R2, bucket: NO_R2 ? null : BUCKET, lastVersion: version, deployedAt: new Date().toISOString(), warmup: !argv.has("--no-warmup") }, null, 1));
  console.log(`url: ${url || prev.url || "(not found in wrangler output)"}  version: ${version}`);
  if (argv.has("--redeploy-only")) process.exit(0);

  step("Secrets (values piped on stdin; never printed)");
  const have = globalThis.__have || [];
  const want = (s) => !have.includes(s) || argv.has("--rotate-secrets");
  let sa = null;
  if (want("EE_SA_EMAIL") || want("EE_SA_PRIVATE_KEY")) {
    const kp = process.env.EE_SA_KEY_PATH;
    if (!kp) { console.log("EE_SA_KEY_PATH is not set — Earth Engine secrets NOT set. Stopping."); process.exit(8); }
    sa = JSON.parse(readFileSync(kp, "utf8"));
    if (sa.type !== "service_account" || !sa.client_email || !sa.private_key) { console.log("Not a service-account key — stopping."); process.exit(8); }
  }
  const put = (name, value) => {
    const r = wrangler(["secret", "put", name, "--env", ENV], { input: value, quiet: true });
    console.log(`${name}: ${r.ok ? "set" : "FAILED — " + r.out.replace(/[\s\S]*?(✘|ERROR)/, "$1").split("\n")[0]}`);
    if (!r.ok) process.exit(9);
  };
  if (want("EE_SA_EMAIL")) put("EE_SA_EMAIL", sa.client_email);
  if (want("EE_SA_PRIVATE_KEY")) put("EE_SA_PRIVATE_KEY", sa.private_key);
  if (want("TT_API_TOKEN")) {
    if (!existsSync(TOKEN_FILE) || argv.has("--rotate-secrets")) writeFileSync(TOKEN_FILE, randomBytes(32).toString("base64url"), { mode: 0o600 });
    put("TT_API_TOKEN", readFileSync(TOKEN_FILE, "utf8").trim());
  }
  sa = null;
  console.log("\nDone. Next: node scripts/staging_e2e.mjs");
}
