// Deployment configuration (wrangler.jsonc): the staging R2 binding is the one the Worker reads (env.TILES) and the
// bucket the deploy script checks; production (top level) is unchanged; staging-no-r2 differs from staging ONLY in R2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// JSONC: drop whole-line // comments (the file has no trailing or block comments, and no "//" inside strings)
const cfg = JSON.parse(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8").split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n"));
const src = readFileSync(join(ROOT, "src", "http.js"), "utf8");
const deploy = readFileSync(join(ROOT, "scripts", "staging_deploy.mjs"), "utf8");

test("staging R2 binding: TILES → terratrace-forest-staging, the binding the tile handler uses and the bucket the deploy script checks", () => {
  assert.deepEqual(cfg.env.staging.r2_buckets, [{ binding: "TILES", bucket_name: "terratrace-forest-staging" }]);
  assert.match(src, /env\.TILES\.get\(key\)/);
  assert.match(src, /env\.TILES\.put\(key,/);
  assert.equal(/const BUCKET = "([^"]+)"/.exec(deploy)[1], cfg.env.staging.r2_buckets[0].bucket_name);
  assert.equal(cfg.env.staging.name, "terratrace-forest-staging");
});

test("production (top level): its own Worker, bucket and Queues; token required; no test hooks; no preview URLs", () => {
  assert.equal(cfg.name, "terratrace-forest-worker");
  assert.equal(cfg.workers_dev, true);
  assert.equal(cfg.preview_urls, false);
  assert.equal(cfg.routes, undefined, "no custom domain / route (no DNS change)");
  assert.deepEqual(cfg.r2_buckets, [{ binding: "TILES", bucket_name: "tt-forest-tiles" }]);
  assert.deepEqual(cfg.vars, { EE_PROJECT: "terratrace-509821", STEP_BUDGET: "2", TT_REQUIRE_API_TOKEN: "1", TT_EXPOSE_METRICS: "1", LOG_STEPS: "1" });
  assert.equal(cfg.vars.TT_ENABLE_TEST_HOOKS, undefined);
  assert.deepEqual(cfg.queues.producers, [{ binding: "FOREST_STEPS", queue: "tt-forest-steps" }]);
  assert.deepEqual(cfg.queues.consumers.map((q) => [q.queue, q.max_batch_size, q.dead_letter_queue]), [["tt-forest-steps", 1, "tt-forest-steps-dlq"]]);
  assert.notEqual(cfg.r2_buckets[0].bucket_name, cfg.env.staging.r2_buckets[0].bucket_name);
  assert.notEqual(cfg.queues.producers[0].queue, cfg.env.staging.queues.producers[0].queue);
  const prod = readFileSync(join(ROOT, "scripts", "production_deploy.mjs"), "utf8");
  assert.equal(/const BUCKET = "([^"]+)"/.exec(prod)[1], cfg.r2_buckets[0].bucket_name);
  assert.doesNotMatch(prod, /"--staging"/, "the production build never includes the test hooks");
});

test("staging and staging-no-r2: same Worker, Queues, Durable Objects, migrations and vars — only R2 differs", () => {
  const { r2_buckets, ...staging } = cfg.env.staging;
  assert.ok(r2_buckets);
  assert.equal(cfg.env["staging-no-r2"].r2_buckets, undefined);
  assert.deepEqual(cfg.env["staging-no-r2"], staging);
  assert.equal(staging.vars.TT_REQUIRE_API_TOKEN, "1");
  // smaller CPU-only steps on staging (Queue CPU measurements 2026-12-30); production follows once staging confirms it
  assert.equal(staging.vars.STEP_BUDGET, "2");
});
