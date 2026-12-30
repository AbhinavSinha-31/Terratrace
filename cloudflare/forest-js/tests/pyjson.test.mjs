// pyDumps ≡ Python json.dumps (default arguments): string escapes, float repr, separators, insertion order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, d } from "./helpers.mjs";
import { pyDumps, pyFloatRepr } from "../src/ee/pyjson.js";
import { F } from "../src/ee/serializer.js";

const fx = fixture("py_json.json");
const nums = fixture("py_numbers.json");

test("strings: ensure_ascii escapes, quotes, control characters, astral planes", () => {
  for (const [s, want] of fx.strings) assert.equal(pyDumps(s), want, JSON.stringify(s));
});

test("float repr on 8,215 + edge values (exponent thresholds, subnormal, max, -0.0)", () => {
  for (const [b, want] of fx.floats) assert.equal(pyFloatRepr(d(b)), want, want);
  const bad = nums.filter((r) => pyFloatRepr(d(r.x)) !== r.repr).map((r) => [r.repr, pyFloatRepr(d(r.x))]);
  assert.deepEqual(bad.slice(0, 5), []);
});

test("nested containers: separators, None/True, int vs float, -0.0, insertion order", () => {
  assert.equal(pyDumps({ b: [1, F(2), null, true, "x"], a: { 9: -0, 10: 1e-7 } }), fx.nested);
});
