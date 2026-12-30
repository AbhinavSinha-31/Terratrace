// Staged request assembly (the Worker mode): each CPU-only step does bounded work, the bytes sent stay identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { root } from "./helpers.mjs";
import { runCase } from "../parity/run_parity.mjs";
import { begin, advance, joinWire } from "../src/forest/pipeline.js";
import { Serializer, encodeExpression, packScope, resumeScope, addUses, singleFromUses, singleUses, numberExpression, emitValues, STAGED_PREFIX, STAGED_SUFFIX } from "../src/ee/serializer.js";
import { pyDumps } from "../src/ee/pyjson.js";
import { eeGeometry, sourceSizes, composite, changeMask, Context, mergedRequest } from "../src/forest/graphs.js";
import { warmup } from "../src/warmup.js";

const outRoot = join(root, "parity", "out");
const cases = existsSync(outRoot) ? readdirSync(outRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(outRoot, e.name, "calls.json"))).map((e) => join(outRoot, e.name)).sort() : [];
const GEOM = { type: "Polygon", coordinates: [[[76.38, 11.02], [76.56, 11.02], [76.56, 11.2], [76.38, 11.2], [76.38, 11.02]]] };

const graphs = {
  sizes: () => sourceSizes(eeGeometry(GEOM), [1984, 2005, 2016, 2025]),
  s2_comp: () => composite(eeGeometry(GEOM), 2019),
  change: () => { const g = eeGeometry(GEOM); return changeMask(composite(g, 2018), composite(g, 2024)); },
  merged_42y: () => {
    const ctx = new Context(GEOM);
    const years = [1984, 1990, 1995, 2000, 2005, 2010, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025];
    return mergedRequest(ctx, years, years.flatMap((y) => [ctx.forestBand(y), ...ctx.componentBands(y)]), years.map((y) => ctx.meansImage(y)));
  },
};

for (const [name, build] of Object.entries(graphs)) {
  test(`staged primitives '${name}': packed scope + counted uses + numbering + chunked emit = one-pass bytes`, () => {
    const oneShot = pyDumps(encodeExpression(build()));
    // encode in two resumptions, through JSON, as two Worker steps would
    const ser1 = new Serializer();
    const rootName = ser1.encode(build());
    const packed = JSON.parse(JSON.stringify(packScope(ser1)));
    const ser2 = resumeScope(packed);
    assert.equal(ser2.encode(build()), rootName, "resumed serializer dedups against the packed scope");
    assert.deepEqual(packScope(ser2), packed, "nothing new was added");
    const uses = addUses([], packed, 0);
    assert.equal(singleFromUses(uses, rootName), singleUses(rootName, packed), "incremental counts = optimizer traversal");
    const single = singleFromUses(uses, rootName);
    const numbering = JSON.parse(JSON.stringify(numberExpression(rootName, packed, single)));
    for (const chunk of [64, 4096, 1e9]) {
      const parts = [];
      for (let pos = 0; pos < numbering.order.length;) {
        const { text, next } = emitValues(packed, single, numbering, pos, chunk, pyDumps);
        assert.ok(next > pos);
        parts.push(text);
        pos = next;
      }
      assert.equal(STAGED_PREFIX + parts.join(", ") + STAGED_SUFFIX, oneShot, `chunk ${chunk}`);
    }
  });
}

test("parity cases are recorded", () => { assert.ok(cases.length >= 15); });

for (const dir of cases) {
  const name = dir.split(/[\\/]/).pop();
  for (const k of [2, 6]) {
    test(`staged ${name} (budget ${k}, state as JSON): wire-identical requests, identical result`, () => {
      const r = runCase(dir, { split: k, serializeState: (x) => JSON.parse(JSON.stringify(x)) });
      assert.ok(r.ok && r.resultIdentical && r.requests.every((q) => q.wireIdentical), JSON.stringify(r.requests.filter((q) => !q.wireIdentical).concat(r.resultDiffs || r.notes || [])).slice(0, 800));
    });
  }
}

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); for (const k of Object.keys(o)) deepFreeze(o[k]); }
  return o;
}

test("advance() never mutates the state it is given, in any staged step (frozen input)", () => {
  const dir = join(outRoot, "01-sv-real-recorded");
  const input = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
  const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8"));
  let step = begin({ ...input, splitBuild: true, compsPerStep: 3 });
  let i = 0;
  let n = 0;
  while (!step.result) {
    const frozen = deepFreeze(JSON.parse(JSON.stringify(step.state)));
    step = advance(frozen, step.request ? calls[i++].outcome : null);
    n++;
  }
  assert.ok(n > 10 && i === calls.length);
});

test("42-year window: the carried state stays bounded and the request text never enters it", () => {
  const dir = join(outRoot, "09-syn-window-1984-2025");
  const input = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
  const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8"));
  let step = begin({ ...input, splitBuild: true, compsPerStep: 3 });
  let i = 0;
  let maxState = 0;
  let parts = [];
  while (!step.result) {
    if (step.wirePart) parts.push(step.wirePart);
    const text = JSON.stringify(step.state);
    maxState = Math.max(maxState, text.length);
    if (step.request) {
      const wire = joinWire(parts);
      assert.ok(!text.includes(wire.slice(40, 200)), "request text is not carried in the state");
      parts = [];
    }
    step = advance(JSON.parse(text), step.request ? calls[i++].outcome : null);
  }
  assert.ok(maxState < 160 * 1024, `largest state ${maxState} B`);
});

test("warm-up runs a full staged analysis and returns only a duration", () => {
  const r = warmup();
  assert.equal(typeof r, "number");
});

// Step budget (the Worker's STEP_BUDGET; 2 since the staging CPU measurements of 2026-12-30): each CPU-only step's
// work is bounded by the budget — measured here by what a step emits, the one piece of work that is not a fixed-cost
// unit — and a smaller budget only ever adds steps (never fewer, never different bytes: see the parity tests above).
for (const dir of cases) {
  const name = dir.split(/[\\/]/).pop();
  test(`step budget ${name}: budget 2 never emits more per step than budget 3, never takes fewer steps, and stays under 64 KB per step`, () => {
    const input = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
    const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8"));
    const steps = (k) => {
      let step = begin({ ...input, splitBuild: true, compsPerStep: k });
      let i = 0, n = 1, maxEmit = 0;
      while (!step.result) {
        if (step.wirePart !== undefined) maxEmit = Math.max(maxEmit, step.wirePart.length);
        if (step.request && i >= calls.length) break;
        try { step = advance(JSON.parse(JSON.stringify(step.state)), step.request ? calls[i++].outcome : null); } catch { break; }   // a case that ends in an analysis error
        n++;
      }
      return { n, maxEmit };
    };
    const b2 = steps(2), b3 = steps(3);
    // a single value larger than a chunk is emitted whole (a step always makes progress): bounded, never larger at budget 2
    assert.ok(b2.maxEmit <= b3.maxEmit && b2.maxEmit <= 64 * 1024, `largest emitted part: budget 2 ${b2.maxEmit} B, budget 3 ${b3.maxEmit} B`);
    assert.ok(b2.n >= b3.n, `budget 2: ${b2.n} steps, budget 3: ${b3.n}`);
  });
}
