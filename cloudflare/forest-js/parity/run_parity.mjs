// JS side of the parity harness. For every case recorded by py_replay.py:
//   1. run the JS pipeline step by step, answering each request with the outcome Python received for the SAME call;
//   2. require each JS Expression to equal Python's: canonical JSON (same structure, value names, numbers, strings)
//      AND the exact wire bytes (pyDumps(js) vs Python json.dumps(expression): key order, int/float spelling, escapes);
//   3. compare the final result with Python's analyze() result (every key, every value, exact numbers).
// usage: node parity/run_parity.mjs [case-dir …]   (default: every dir in parity/out)
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { advance, begin, joinWire } from "../src/forest/pipeline.js";
import { pyDumps } from "../src/ee/pyjson.js";

const here = dirname(fileURLToPath(import.meta.url));
const outRoot = join(here, "out");

export const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : v !== null && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`
    : JSON.stringify(v));
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
// JSON round trip that keeps -0 (Python writes -0.0; JSON.stringify would silently turn it into 0).
const NEG0 = "\u0000-0";
export const roundTrip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (Object.is(x, -0) ? NEG0 : x)), (k, x) => (x === NEG0 ? -0 : x));

export function deepDiff(a, b, path = "$", out = [], limit = 25) {
  if (out.length >= limit) return out;
  if (a === b && !(a === 0 && !Object.is(a, b))) return out;   // -0 and 0 differ, as in Python output
  const ta = Array.isArray(a) ? "array" : a === null ? "null" : typeof a;
  const tb = Array.isArray(b) ? "array" : b === null ? "null" : typeof b;
  if (ta !== tb) { out.push(`${path}: type ${ta} (js) vs ${tb} (py): ${JSON.stringify(a)?.slice(0, 80)} | ${JSON.stringify(b)?.slice(0, 80)}`); return out; }
  if (ta === "array") {
    if (a.length !== b.length) out.push(`${path}: length ${a.length} (js) vs ${b.length} (py)`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) deepDiff(a[i], b[i], `${path}[${i}]`, out, limit);
    return out;
  }
  if (ta === "object") {
    const ka = Object.keys(a), kb = Object.keys(b);
    for (const k of ka) if (!(k in b)) out.push(`${path}.${k}: only in js`);
    for (const k of kb) if (!(k in a)) out.push(`${path}.${k}: only in py`);
    for (const k of ka) if (k in b) deepDiff(a[k], b[k], `${path}.${k}`, out, limit);
    return out;
  }
  out.push(`${path}: ${JSON.stringify(a)} (js) vs ${JSON.stringify(b)} (py)`);
  return out;
}

export function runCase(dir, { split = 0, serializeState = (x) => x } = {}) {
  const input = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
  if (split) Object.assign(input, { splitBuild: true, compsPerStep: split });
  const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8"));
  const pyResult = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  const rep = { case: dir.split(/[\\/]/).pop(), requests: [], ok: true, notes: [], localSteps: 0 };
  let step = null;
  let error = null;
  try { step = begin(input); } catch (e) { error = e; }
  let i = 0;
  // CPU-only steps (split build) consume no Earth Engine call; the state goes through `serializeState` as in a Queue.
  // A staged request's body arrives as wireParts over those steps (the Worker stores them outside the state).
  let parts = [];
  const take = () => { if (step && step.wirePart !== undefined) parts.push(step.wirePart); };
  const runLocal = () => { take(); while (!error && step.local) { rep.localSteps++; try { step = advance(serializeState(step.state), null); take(); } catch (e) { error = e; } } };
  runLocal();
  while (!error && step.request) {
    const py = calls[i];
    if (!py) { rep.ok = false; rep.notes.push(`JS sent request #${i} that Python never sent (${step.request.label})`); break; }
    const wire = step.request.wireParts ? joinWire(parts) : step.request.wire;
    parts = [];
    if (!step.request.wireParts && wire !== pyDumps(step.request.expression)) throw new Error("request.wire is not pyDumps(expression)");
    const js = JSON.parse(wire);   // the expression exactly as sent
    const cj = canon(js), cp = canon(py.expression);
    const wireSha = createHash("sha256").update(wire, "ascii").digest("hex");
    const r = {
      i, label: step.request.label, kind: py.kind, identical: cj === cp, sha_js: sha(cj), sha_py: sha(cp),
      wireIdentical: wireSha === py.wire_sha256, wire_sha256: wireSha.slice(0, 16), wire_bytes: wire.length, wire_bytes_py: py.wire_bytes,
      values: Object.keys(js.values).length,
    };
    if (!r.identical) { rep.ok = false; r.firstDiffs = deepDiff(js, py.expression, "$", [], 8); }
    else if (!r.wireIdentical) { rep.ok = false; r.firstDiffs = [`canonically identical but wire bytes differ (${wire.length} vs ${py.wire_bytes})`]; }
    rep.requests.push(r);
    try { step = advance(serializeState(step.state), py.outcome); } catch (e) { error = e; }
    i += 1;
    runLocal();
  }
  if (i < calls.length && !error) { rep.ok = false; rep.notes.push(`Python sent ${calls.length} requests, JS ${i}`); }
  if (pyResult.__exception__) {
    rep.expected = `exception ${pyResult.__exception__}: ${pyResult.message}`;
    rep.actual = error ? `exception: ${error.message}` : `no exception (status ${step?.result?.status})`;
    rep.resultIdentical = Boolean(error) && error.message === pyResult.message && i === calls.length;
  } else if (error) {
    rep.resultIdentical = false;
    rep.actual = `exception: ${error.stack}`;
  } else {
    const jsResult = roundTrip(step.result);
    const diffs = deepDiff(jsResult, pyResult);
    rep.status = jsResult.status;
    rep.resultIdentical = diffs.length === 0;
    rep.resultCanonicalSha = { js: sha(canon(jsResult)), py: sha(canon(pyResult)) };
    if (diffs.length) rep.resultDiffs = diffs;
  }
  if (!rep.resultIdentical) rep.ok = false;
  return rep;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const si = argv.indexOf("--split");
  const split = si >= 0 ? Number(argv.splice(si, 2)[1]) : 0;
  const dirs = argv.length ? argv
    : existsSync(outRoot) ? readdirSync(outRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(outRoot, d.name, "calls.json"))).map((d) => join(outRoot, d.name)).sort() : [];
  const reports = dirs.map((d) => runCase(d, { split, serializeState: split ? (x) => JSON.parse(JSON.stringify(x)) : (x) => x }));
  let fails = 0;
  for (const r of reports) {
    const reqs = r.requests.map((q) => `${q.identical && q.wireIdentical ? "≡" : q.identical ? "=" : "≠"}${q.kind}`).join(" ");
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.case.padEnd(44)}${split ? ` local ${r.localSteps}` : ""} requests ${r.requests.length} [${reqs}]  result ${r.resultIdentical ? "identical" : "DIFFERENT"}${r.status ? ` (${r.status})` : r.expected ? ` (${r.expected})` : ""}`);
    if (!r.ok) {
      fails += 1;
      for (const q of r.requests.filter((x) => !x.identical || !x.wireIdentical)) console.log(`      request #${q.i}: ${q.firstDiffs.join("\n        ")}`);
      for (const n of r.notes) console.log(`      ${n}`);
      if (r.resultDiffs) console.log(`      ${r.resultDiffs.join("\n      ")}`);
      if (r.actual && !r.resultIdentical) console.log(`      actual: ${r.actual.slice(0, 600)}`);
    }
  }
  writeFileSync(join(outRoot, split ? `parity_report_split${split}.json` : "parity_report.json"), JSON.stringify(reports, null, 1));
  console.log(`\n${reports.length - fails}/${reports.length} cases identical`);
  process.exitCode = fails ? 1 : 0;
}
