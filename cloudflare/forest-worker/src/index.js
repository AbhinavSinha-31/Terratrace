// TerraTrace Forest Change Worker — runtime for the forest-js pipeline on Cloudflare Workers Free:
// HTTP API (http.js) · Queue consumer (consumer.js) · ForestJob and AoiLayers Durable Objects (SQLite) · R2 tiles.
import { warmup } from "../../forest-js/src/warmup.js";
import { handleFetch } from "./http.js";
import { handleQueue } from "./consumer.js";

export { ForestJob } from "./job.js";
export { AoiLayers } from "./layers.js";

// Isolate start-up: compile and profile the pipeline once so the first real step runs at warm speed (forest-js
// src/warmup.js; its analysis result is discarded). Measured: ~50–100 ms, within the 1 s start-up limit.
// Build flag (scripts/build.mjs --no-warmup) so staging can measure the deployed CPU with and without it.
if (__TT_WARMUP__) try { warmup(); } catch { /* never block start-up: steps still run, only slower on this isolate's first use */ }

export default {
  fetch: (request, env) => handleFetch(request, env),
  queue: (batch, env) => handleQueue(batch, env),
};
