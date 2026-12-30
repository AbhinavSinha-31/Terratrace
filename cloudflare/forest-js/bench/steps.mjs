// Per-step CPU of the forest pipeline as the Worker runs it, with warm AND true cold-start figures and percentiles.
//
// One step = the work of one Durable Object invocation between two Earth Engine calls:
//   begin:   JSON.parse(input) → begin() → JSON.stringify(state)
//   advance: JSON.parse(state) [+ JSON.parse(EE response)] → advance() → JSON.stringify(state | result)
// advance() itself writes the request text (one-pass: request.wire; staged: the step's wirePart).
// The Earth Engine fetch is I/O wait, not CPU.
//
// warm  : the step repeated in one process after JIT warm-up; CPU from process.cpuUsage() over ≥ 300 ms batches.
// cold  : the step run ONCE in a brand-new Node process (fresh V8 isolate: no compiled code, no inline caches, empty
//         heap) — `reps` processes per step. Measured as wall time of the synchronous step (single thread, no I/O),
//         because Windows process CPU counters tick at 15.6 ms. This is the worst case of a Worker isolate's first
//         request after startup (module top-level evaluation is startup time, measured separately as importMs).
// 2nd   : the same step run a second time in that fresh process (a just-started isolate's next invocation).
// warmed: a fresh process that first ran src/warmup.js (what the Worker does at module top level, i.e. at isolate
//         startup), then the step once — the first request of a Worker isolate as deployed.
//
// usage: node bench/steps.mjs [--split N] [--reps R] [--json out.json] [case …]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const outRoot = join(here, "..", "parity", "out");
const DEFAULT = ["01-sv-real-recorded", "09-syn-window-1984-2025", "11-syn-event-cap", "07-syn-memory-fallback", "08-syn-history-scope"];

async function modules() {
  const t0 = performance.now();
  const p = await import("../src/forest/pipeline.js");
  const j = await import("../src/ee/pyjson.js");
  return { begin: p.begin, advance: p.advance, pyDumps: j.pyDumps, importMs: performance.now() - t0 };
}

/** Step closure from its serialised inputs. */
function makeRun(m, st) {
  if (st.kind === "begin") {
    return () => { const s = m.begin(JSON.parse(st.input)); return [s.request?.wire, JSON.stringify(s.state)]; };
  }
  return () => {
    const state = JSON.parse(st.stateText);
    const outcome = st.local ? null : st.failure ? st.failure : { ok: true, value: JSON.parse(st.respText).result };
    const n = m.advance(state, outcome);
    return n.result ? [JSON.stringify(n.result)] : [n.request?.wire ?? n.wirePart, JSON.stringify(n.state)];
  };
}

/** All step inputs of a case, by driving the pipeline with the recorded Earth Engine outcomes. */
function stepsOf(m, name, split) {
  const dir = join(outRoot, name);
  if (!existsSync(join(dir, "calls.json"))) throw new Error(`${dir}: run parity/py_replay.py first`);
  const inputObj = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
  if (split) Object.assign(inputObj, { splitBuild: true, compsPerStep: split });
  const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8"));
  const input = JSON.stringify(inputObj);
  const steps = [{ kind: "begin", input, label: "begin", produces: null }];
  let cur = m.begin(JSON.parse(input));
  steps[0].produces = cur.request ? cur.request.label : `(local) ${cur.local}`;
  steps[0].wire = cur.request ? cur.request.wire.length : 0;
  steps[0].stateBytes = JSON.stringify(cur.state).length;
  let ci = 0;
  while (cur.request || cur.local) {
    const stateText = JSON.stringify(cur.state);
    const local = Boolean(cur.local);
    const call = local ? null : calls[ci++];
    const st = { kind: "advance", stateText, local, phase: cur.state.phase };
    if (!local) {
      if (call.outcome.ok) st.respText = JSON.stringify({ result: call.outcome.value });
      else st.failure = call.outcome;
    }
    const outcome = local ? null : call.outcome.ok ? { ok: true, value: JSON.parse(st.respText).result } : call.outcome;
    const next = m.advance(JSON.parse(stateText), outcome);
    st.produces = next.request ? next.request.label : next.local ? `(local) ${next.local}` : `result (${next.result.status})`;
    st.wire = next.wirePart !== undefined ? next.wirePart.length : next.request?.wire ? next.request.wire.length : 0;
    st.stateBytes = JSON.stringify(next.state).length;
    st.inBytes = stateText.length + (st.respText ? st.respText.length : 0);
    steps.push(st);
    cur = next;
  }
  return steps;
}

function warmCpu(fn) {
  for (let i = 0; i < 15; i++) fn();
  let iters = 0;
  const c0 = process.cpuUsage();
  const w0 = performance.now();
  while (performance.now() - w0 < 300) { fn(); iters++; }
  const c = process.cpuUsage(c0);
  return (c.user + c.system) / 1000 / iters;
}

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const stats = (xs) => ({ p50: pct(xs, 50), p95: pct(xs, 95), max: Math.max(...xs), n: xs.length });

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); if (i < 0) return dflt; const v = args[i + 1]; args.splice(i, 2); return v; };

if (args[0] === "--child") {
  // Fresh process: import, then run exactly one step once (cold) and once more (2nd).
  const [, file, idx, warm] = args;
  const m = await modules();
  let warmupMs = 0;
  if (warm === "warm") warmupMs = (await import("../src/warmup.js")).warmup();
  const st = JSON.parse(readFileSync(file, "utf8"))[Number(idx)];
  const run = makeRun(m, st);
  const t0 = performance.now(); run(); const cold = performance.now() - t0;
  const t1 = performance.now(); run(); const second = performance.now() - t1;
  process.stdout.write(JSON.stringify({ cold, second, importMs: m.importMs, warmupMs }));
  process.exit(0);
}

const split = Number(opt("--split", "0"));
const reps = Number(opt("--reps", "7"));
const jsonOut = opt("--json", null);
const cases = args.length ? args : DEFAULT;
const m = await modules();
const scratch = join(tmpdir(), "tt-forest-bench");
mkdirSync(scratch, { recursive: true });
const report = { split, reps, node: process.version, cases: [] };
const all = { warm: [], cold: [], second: [], warmed: [], imports: [], warmups: [] };
console.log(`split build: ${split || "off"}; cold = ${reps} fresh processes per step`);
for (const name of cases) {
  const steps = stepsOf(m, name, split);
  const file = join(scratch, `${name}-${split}.json`);
  writeFileSync(file, JSON.stringify(steps));
  console.log(`\n${name}: ${steps.length} steps`);
  console.log(`  ${"#".padEnd(4)}${"produces".padEnd(44)}${"warm".padStart(8)}${"cold p50".padStart(10)}${"cold max".padStart(10)}${"2nd p50".padStart(9)}${"wrmd p50".padStart(10)}${"wrmd max".padStart(10)}${"in".padStart(7)}${"state".padStart(7)}${"wire".padStart(7)}`);
  const rows = [];
  steps.forEach((st, i) => {
    const warm = warmCpu(makeRun(m, st));
    const cold = [], second = [], warmed = [];
    for (let r = 0; r < reps; r++) {
      for (const mode of ["cold", "warm"]) {
        const out = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", file, String(i), mode], { encoding: "utf8" });
        if (out.status !== 0) throw new Error(out.stderr);
        const o = JSON.parse(out.stdout);
        if (mode === "cold") { cold.push(o.cold); second.push(o.second); all.imports.push(o.importMs); }
        else { warmed.push(o.cold); all.warmups.push(o.warmupMs); }
      }
    }
    const c = stats(cold), s2 = stats(second), wd = stats(warmed);
    all.warm.push(warm); all.cold.push(...cold); all.second.push(...second); all.warmed.push(...warmed);
    rows.push({ step: i, produces: st.produces, warm, cold: c, second: s2, warmed: wd, inBytes: st.inBytes || 0, stateBytes: st.stateBytes, wireBytes: st.wire });
    const kb = (n) => `${((n || 0) / 1024).toFixed(0)}K`;
    console.log(`  ${String(i).padEnd(4)}${String(st.produces).slice(0, 42).padEnd(44)}${warm.toFixed(2).padStart(8)}${c.p50.toFixed(2).padStart(10)}${c.max.toFixed(2).padStart(10)}${s2.p50.toFixed(2).padStart(9)}${wd.p50.toFixed(2).padStart(10)}${wd.max.toFixed(2).padStart(10)}${kb(st.inBytes).padStart(7)}${kb(st.stateBytes).padStart(7)}${kb(st.wire).padStart(7)}`);
  });
  report.cases.push({ name, rows });
}
const perStepColdMax = report.cases.flatMap((c) => c.rows.map((r) => ({ case: c.name, step: r.step, produces: r.produces, max: r.cold.max, p50: r.cold.p50 })));
const worst = perStepColdMax.reduce((a, b) => (b.max > a.max ? b : a));
const worstWarmed = report.cases.flatMap((c) => c.rows.map((r) => ({ case: c.name, step: r.step, produces: r.produces, max: r.warmed.max, p50: r.warmed.p50 }))).reduce((a, b) => (b.max > a.max ? b : a));
report.overall = { warm: stats(all.warm), cold: stats(all.cold), second: stats(all.second), warmed: stats(all.warmed), moduleImportMs: stats(all.imports), warmupMs: stats(all.warmups), worstColdStep: worst, worstWarmedStep: worstWarmed };
console.log(`\nAll steps (ms)   p50     p95     max`);
for (const k of ["warm", "cold", "second", "warmed"]) console.log(`  ${k.padEnd(14)}${report.overall[k].p50.toFixed(2).padStart(6)}${report.overall[k].p95.toFixed(2).padStart(8)}${report.overall[k].max.toFixed(2).padStart(8)}`);
console.log(`  module import ${report.overall.moduleImportMs.p50.toFixed(1)} ms p50 (isolate startup, not request CPU)`);
console.log(`  startup warm-up ${report.overall.warmupMs.p50.toFixed(1)} ms p50, max ${report.overall.warmupMs.max.toFixed(1)} ms (isolate startup)`);
console.log(`Worst warmed step: ${worstWarmed.max.toFixed(2)} ms (${worstWarmed.case} #${worstWarmed.step} → ${worstWarmed.produces})`);
console.log(`Worst cold step: ${worst.max.toFixed(2)} ms (${worst.case} #${worst.step} → ${worst.produces})`);
const over8 = perStepColdMax.filter((r) => r.p50 > 8).length;
console.log(`Steps with cold p50 > 8 ms: ${over8}/${perStepColdMax.length}; with cold max > 10 ms: ${perStepColdMax.filter((r) => r.max > 10).length}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 1));
