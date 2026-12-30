// Queue consumer: one message = one bounded unit of work (max_batch_size 1 → one CPU budget per step).
//   { type: "step",  jobId, version } — lease the job's version from its Durable Object, run ONE pipeline step
//                                        (a CPU-only assembly step, or the Earth Engine request + the step that
//                                        consumes its answer), commit against the lease.
//   { type: "layer", aid, key }        — build one map layer's projects.maps.create body and store it.
// All science is forest-js (begin/advance, layers.js); nothing here computes a value.
import { advance, AnalysisError } from "../../forest-js/src/forest/pipeline.js";
import { mapRequestWire } from "../../forest-js/src/forest/layers.js";
import { computeWire, isTransient } from "./ee.js";

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256Hex = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

/**
 * The map layers a result advertises (provider layers block): what to prepare for its tiles, in build order.
 * The window's NDVI-change layer is added: the frontend builds that tile URL itself (it is not in the result), and it
 * is one of the map's layers for this window. Order = what the map shows first: change, NDVI change, then forest and
 * imagery of the comparison year, the baseline year, and the other years newest first. Building only prepares the
 * layer's projects.maps.create body (Python-identical); no tile or value changes.
 */
export function layerSpecs(result) {
  const L = result?.layers;
  if (!L) return [];
  const out = [];
  for (const im of L.imagery || []) out.push({ kind: "imagery", year: im.year, baseline: null });
  for (const o of L.overlays || []) if (o.kind === "forest") for (const y of Object.keys(o.tiles_by_year || {})) out.push({ kind: "forest", year: Number(y), baseline: null });
  const b = L.change?.baseline_year, c = L.change?.comparison_year;
  if (L.change) out.push({ kind: "change", year: c, baseline: b }, { kind: "ndvi_change", year: c, baseline: b });
  const rank = (l) => (l.kind === "change" ? 0 : l.kind === "ndvi_change" ? 1 : l.year === c ? 2 : l.year === b ? 3 : 4);
  return out.map((l, i) => ({ l, i })).sort((p, q) => rank(p.l) - rank(q.l) || (rank(p.l) === 4 ? q.l.year - p.l.year : 0) || (p.l.kind === q.l.kind ? 0 : p.l.kind === "forest" ? -1 : 1) || p.i - q.i).map((p) => p.l);
}

async function runStep(env, msg) {
  const { jobId, version } = msg.body;
  const stub = env.FOREST_JOB.get(env.FOREST_JOB.idFromName(jobId));
  const lease = await stub.lease({ version });
  if (lease.skip) return { outcome: `skip:${lease.skip}` };
  if (lease.busy) { msg.retry({ delaySeconds: lease.retryAfterS }); return { outcome: "busy", retried: true }; }

  const state = JSON.parse(lease.stateText);
  let step;
  const metrics = {};
  try {
    if (lease.kind === "local") {
      step = advance(state, null, Date.now());
    } else {
      let outcome;
      const stats = { subrequests: 0, tokenRequests: 0, requestBytes: 0, responseBytes: 0 };
      const t0 = Date.now();
      try {
        if (__TT_TEST_HOOKS__ && lease.inject === "transient") throw Object.assign(new Error("synthetic transient fault (staging test hook; Earth Engine not called)"), { code: "ee_unavailable", status: 503 });
        outcome = { ok: true, value: await computeWire(env, lease.wire, stats) };
      } catch (e) {
        if (isTransient(e)) {
          await stub.fail({ version, token: lease.token, error: { code: e.code, message: e.message, retryAfterS: e.retryAfterS || 0 } });
          return { outcome: "transient", code: e.code };
        }
        // A definitive answer (memory limit, invalid request, permission): the pipeline decides, as Python's does.
        outcome = { ok: false, error: { code: e.code || "earth_engine_error", message: e.eeMessage || e.message } };
      }
      Object.assign(metrics, { eeMs: Date.now() - t0, requestBytes: stats.requestBytes, responseBytes: stats.responseBytes, eeSubrequests: stats.subrequests });
      step = advance(state, outcome, Date.now());
    }
  } catch (e) {
    // Any exception of the analysis itself ends the job, as in the Python backend (an AnalysisError carries its code;
    // e.g. an empty composite raises "Cannot combine 0 images." client-side, as ee.Image.cat does). It is
    // deterministic, so it is not retried. Failures OUTSIDE advance() (storage, RPC) propagate and the Queue retries.
    const code = e instanceof AnalysisError ? e.code : "analysis_failed";
    const r = await stub.commit({ version, token: lease.token, step: { label: lease.label, error: { code, message: e.message }, metrics } });
    return { outcome: `error:${e.code}`, commit: r };
  }

  const out = { label: lease.label, stages: step.state.stages, metrics };
  if (step.result) {
    out.resultText = JSON.stringify(step.result);
    out.resultStatus = step.result.status;
    out.layers = {
      aid: state.input.analysisId, geometry: state.aoi.geometry, layers: layerSpecs(step.result),
      window: step.result.status === "READY" ? step.result.summary?.analysis_window?.event_window ?? null : null,
    };
  } else {
    out.stateText = JSON.stringify(step.state);
    out.label = step.request ? step.request.label : step.local;
    if (step.wirePart) out.wirePart = step.wirePart;
    if (step.request) {
      out.request = { label: step.request.label };
      if (!step.request.wireParts) out.wirePart = step.request.wire;   // one-pass request: the whole body is one part
    }
  }
  const r = await stub.commit({ version, token: lease.token, step: out });
  return { outcome: r.ok ? `committed:${r.status}` : `rejected:${r.reason}` };
}

async function runLayer(env, msg) {
  const { aid, key } = msg.body;
  const stub = env.AOI_LAYERS.get(env.AOI_LAYERS.idFromName(aid));
  const spec = await stub.layerLease(key);
  if (!spec) return { outcome: "skip" };
  const wire = mapRequestWire(spec.geometry, spec.kind, spec.year, spec.baseline);
  await stub.layerCommit(key, wire, await sha256Hex(wire));
  return { outcome: "layer_built" };
}

export async function handleQueue(batch, env) {
  for (const msg of batch.messages) {
    const body = msg.body || {};
    const r = body.type === "layer" ? await runLayer(env, msg) : body.type === "step" ? await runStep(env, msg) : { outcome: "unknown_message" };
    if (!r.retried) msg.ack();
    if (env.LOG_STEPS === "1") console.log(JSON.stringify({ msg: body, ...r }));
  }
}
