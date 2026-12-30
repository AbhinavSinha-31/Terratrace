// Pipeline as Queue steps: every recorded Python case must give the identical result when the state is serialized
// between steps (as a Queue message / Durable Object storage would), and every request must be wire-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { root } from "./helpers.mjs";
import { runCase, roundTrip, deepDiff } from "../parity/run_parity.mjs";
import { begin, advance } from "../src/forest/pipeline.js";

const outRoot = join(root, "parity", "out");
const cases = existsSync(outRoot) ? readdirSync(outRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(outRoot, e.name, "calls.json"))).map((e) => join(outRoot, e.name)).sort() : [];

test("parity cases are recorded (run parity/py_replay.py first — see README)", () => {
  assert.ok(cases.length >= 15, `${cases.length} case directories`);
});

for (const dir of cases) {
  const name = dir.split(/[\\/]/).pop();
  test(`parity ${name}: every request wire-identical, result identical`, () => {
    const r = runCase(dir);
    assert.ok(r.requests.every((q) => q.identical && q.wireIdentical), JSON.stringify(r.requests.filter((q) => !q.wireIdentical)).slice(0, 500));
    assert.ok(r.ok && r.resultIdentical, JSON.stringify(r.resultDiffs || r.notes || r.actual).slice(0, 1500));
  });

  for (const k of [1, 3]) {
    test(`split build ${name} (${k} composite(s)/step, state as JSON): same wire bytes, same result`, () => {
      const r = runCase(dir, { split: k, serializeState: (x) => JSON.parse(JSON.stringify(x)) });
      assert.ok(r.requests.every((q) => q.identical && q.wireIdentical), JSON.stringify(r.requests.filter((q) => !q.wireIdentical)).slice(0, 500));
      assert.ok(r.ok && r.resultIdentical, JSON.stringify(r.resultDiffs || r.notes || r.actual).slice(0, 1500));
    });
  }

  for (const [how, ser] of [["JSON", (s) => JSON.parse(JSON.stringify(s))], ["structuredClone", (s) => structuredClone(s)]]) {
    test(`resumable ${name}: state through ${how} between every step gives the same result`, () => {
      const input = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
      const calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8"));
      const run = (serialize) => {
        let step;
        try { step = begin(input); } catch (e) { return { error: e.message }; }
        for (let i = 0; step.request; i++) {
          // A fresh worker invocation sees only the serialized state and the EE response (also JSON).
          try { step = advance(serialize(step.state), JSON.parse(JSON.stringify(calls[i].outcome))); } catch (e) { return { error: e.message }; }
        }
        return roundTrip(step.result);
      };
      const direct = run((s) => s);
      const resumed = run(ser);
      assert.deepEqual(deepDiff(resumed, direct), []);
    });
  }
}
