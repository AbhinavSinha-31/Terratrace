// CPU cost of every pipeline step as a Worker / Queue consumer would run it, against the 10 ms Workers Free budget.
//
// One step = what one invocation does between two Earth Engine calls:
//   begin:   JSON.parse(input) → begin() → pyDumps(request) [wire body] → JSON.stringify(state) [queue message]
//   advance: JSON.parse(EE response text) + JSON.parse(state) → advance() → pyDumps(next request) → JSON.stringify(state)
// (The EE fetch itself is I/O wait, not CPU. The RS256 token signature was measured separately: ~0.3–0.5 ms, cached ~1 h.)
//
// warm: many iterations in one process, CPU from process.cpuUsage() over ≥ 400 ms batches (Windows tick ≈ 15.6 ms).
// cold: each case in a FRESH process, every step run once (no JIT warm-up) — a new isolate's first request.
// usage: node bench/cpu.mjs [case …]        (cases from parity/out; default: the five below)
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const here = dirname(fileURLToPath(import.meta.url));
const outRoot = join(here, "..", "parity", "out");
const DEFAULT = ["01-sv-real-recorded", "09-syn-window-1984-2025", "11-syn-event-cap", "07-syn-memory-fallback", "08-syn-history-scope"];
const BUDGET_MS = 10;

let SPLIT = 0;
function load(name) {
  const dir = join(outRoot, name);
  if (!existsSync(join(dir, "calls.json"))) throw new Error(`${dir}: run parity/py_replay.py first`);
  const inputObj = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
  if (SPLIT) Object.assign(inputObj, { splitBuild: true, compsPerStep: SPLIT });
  const input = JSON.stringify(inputObj);
  const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8"));
  // What the Worker receives from EE REST value:compute: {"result": <value>}.
  const responses = calls.map((c) => (c.outcome.ok ? JSON.stringify({ result: c.outcome.value }) : null));
  return { input, calls, responses };
}

async function modules() {
  const t0 = performance.now();
  const p = await import("../src/forest/pipeline.js");
  const j = await import("../src/ee/pyjson.js");
  return { begin: p.begin, advance: p.advance, pyDumps: j.pyDumps, importMs: performance.now() - t0 };
}

/** The work of step k as a closure returning the next {stateText, …}; step 0 = begin. */
function stepFns(m, c) {
  const fns = [];
  const stateTexts = [];
  let step = m.begin(JSON.parse(c.input));
  stateTexts.push(JSON.stringify(step.state));
  fns.push({
    label: step.request.label, phase: "begin",
    run: () => { const s = m.begin(JSON.parse(c.input)); return [m.pyDumps(s.request.expression), JSON.stringify(s.state)]; },
    wire: m.pyDumps(step.request.expression).length, state: stateTexts[0].length, response: 0,
  });
  for (let i = 0, ci = 0; step.request || step.local; i++) {
    const stateText = stateTexts[i];
    const isLocal = Boolean(step.local);
    const call = isLocal ? null : c.calls[ci];
    const respText = isLocal ? null : c.responses[ci];
    if (!isLocal) ci++;
    const outcomeOf = () => (isLocal ? null : call.outcome.ok ? { ok: true, value: JSON.parse(respText).result } : call.outcome);
    const next = m.advance(JSON.parse(stateText), outcomeOf());
    stateTexts.push(JSON.stringify(next.state));
    fns.push({
      label: next.request ? next.request.label : next.local ? `(local) ${next.local}` : `result (${next.result.status})`, phase: JSON.parse(stateText).phase,
      run: () => {
        const n = m.advance(JSON.parse(stateText), outcomeOf());
        return n.request ? [m.pyDumps(n.request.expression), JSON.stringify(n.state)] : n.local ? [JSON.stringify(n.state)] : [JSON.stringify(n.result)];
      },
      wire: next.request ? m.pyDumps(next.request.expression).length : next.local ? 0 : JSON.stringify(next.result).length,
      state: stateTexts[i + 1].length, response: respText ? respText.length : 0,
    });
    step = next;
  }
  return fns;
}

function cpuPerIter(fn) {
  for (let i = 0; i < 20; i++) fn();          // warm-up (JIT)
  let iters = 0;
  const c0 = process.cpuUsage();
  const w0 = performance.now();
  while (performance.now() - w0 < 400) { fn(); iters++; }
  const c = process.cpuUsage(c0);
  return { cpuMs: (c.user + c.system) / 1000 / iters, wallMs: (performance.now() - w0) / iters, iters };
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

const args = process.argv.slice(2);
const si = args.indexOf("--split");
if (si >= 0) SPLIT = Number(args.splice(si, 2)[1]);

if (args[0] === "--cold") {
  // Child: fresh process, everything once.
  const m = await modules();
  const c = load(args[1]);
  const t0 = performance.now();
  const fns = stepFns(m, c);                   // first execution of every step happens here, untimed per step…
  const firstPassMs = performance.now() - t0;
  // …so time the very first run per step separately in another fresh process ordering: re-run each once (still mostly
  // unoptimised after a single prior call) and report the first-pass total too.
  const per = fns.map((f) => { const t = performance.now(); f.run(); return performance.now() - t; });
  console.log(JSON.stringify({ importMs: m.importMs, firstPassMs, perStepSecondRunMs: per }));
  process.exit(0);
}

const cases = args.length ? args : DEFAULT;
if (SPLIT) console.log(`split build: ${SPLIT} composite(s) per CPU-only step`);
const m = await modules();
const summary = [];
for (const name of cases) {
  const c = load(name);
  const fns = stepFns(m, c);
  const cold = JSON.parse(spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--cold", name, ...(SPLIT ? ["--split", String(SPLIT)] : [])], { encoding: "utf8" }).stdout);
  console.log(`\n${name}: ${fns.length} steps (${c.calls.length} Earth Engine requests); cold first pass of ALL steps ${cold.firstPassMs.toFixed(1)} ms, module import ${cold.importMs.toFixed(1)} ms`);
  console.log(`  ${"#".padEnd(3)}${"phase in".padEnd(18)}${"produces".padEnd(40)}${"warm CPU".padStart(10)}${"2nd run".padStart(9)}${"EE resp".padStart(10)}${"wire req".padStart(10)}${"state".padStart(10)}`);
  fns.forEach((f, i) => {
    const w = cpuPerIter(f.run);
    summary.push({ case: name, step: i, cpuMs: w.cpuMs, cold2: cold.perStepSecondRunMs[i] });
    console.log(`  ${String(i).padEnd(3)}${f.phase.padEnd(18)}${f.label.slice(0, 38).padEnd(40)}${(w.cpuMs.toFixed(2) + " ms").padStart(10)}${(cold.perStepSecondRunMs[i].toFixed(1) + " ms").padStart(9)}${kb(f.response).padStart(10)}${kb(f.wire).padStart(10)}${kb(f.state).padStart(10)}`);
  });
}
const worst = summary.reduce((a, b) => (b.cpuMs > a.cpuMs ? b : a));
const worstCold = summary.reduce((a, b) => (b.cold2 > a.cold2 ? b : a));
console.log(`\nWorst warm step: ${worst.cpuMs.toFixed(2)} ms (${worst.case} #${worst.step}) — budget ${BUDGET_MS} ms; worst 2nd-run step ${worstCold.cold2.toFixed(1)} ms (${worstCold.case} #${worstCold.step})`);
console.log(`Steps over budget (warm): ${summary.filter((s) => s.cpuMs > BUDGET_MS).length}/${summary.length}`);
