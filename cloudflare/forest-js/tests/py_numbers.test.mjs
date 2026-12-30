// Python round() / format-spec parity on 8,215 values (ties, negatives, -0, near-ties, 1e-6 … 1e7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, d, bits } from "./helpers.mjs";
import { pyRound, pyRoundInt, pyFixed, pySigned, pyPercent, pyFixedComma, pyMod, pySlice, pyInt } from "../src/py.js";

const rows = fixture("py_numbers.json");

test("round(x, n) is bit-identical to CPython", () => {
  const bad = [];
  for (const r of rows) {
    const x = d(r.x);
    for (const n of [1, 2, 3, 5]) if (bits(pyRound(x, n)) !== r[`r${n}`]) bad.push([x, n, pyRound(x, n), d(r[`r${n}`])]);
    if (pyRoundInt(x) !== r.r0) bad.push([x, 0, pyRoundInt(x), r.r0]);
  }
  assert.deepEqual(bad.slice(0, 10), []);
});

test("format specs .nf, +.1f, .0%, ,.nf are string-identical to CPython", () => {
  const bad = [];
  for (const r of rows) {
    const x = d(r.x);
    const got = { f0: pyFixed(x, 0), f1: pyFixed(x, 1), f2: pyFixed(x, 2), f3: pyFixed(x, 3), s1: pySigned(x, 1), p0: pyPercent(x, 0),
      c0: pyFixedComma(x, 0), c1: pyFixedComma(x, 1) };
    for (const k of Object.keys(got)) if (got[k] !== r[k]) bad.push([x, k, got[k], r[k]]);
  }
  assert.deepEqual(bad.slice(0, 10), []);
});

test("integer helpers follow Python semantics", () => {
  assert.equal(pyMod(-1, 4), 3);
  assert.equal(pyMod(5, 4), 1);
  assert.equal(pyInt(-2.7), -2);
  assert.equal(pyInt(2.7), 2);
  assert.equal(pySlice("Šumava 🌲 forest", 8), "Šumava 🌲");   // code points, not UTF-16 units
});

test("sum() — CPython 3.14 compensated float summation, 3,002 lists incl. ill-conditioned", async () => {
  const { pySum } = await import("../src/py.js");
  const sums = fixture("py_sums.json");
  const bad = [];
  let naiveDiffers = 0;
  for (const c of sums) {
    const xs = c.xs.map(d);
    if (bits(pySum(xs)) !== c.out) bad.push([xs, pySum(xs), d(c.out)]);
    if (bits(xs.reduce((a, b) => a + b, 0)) !== c.out) naiveDiffers++;
  }
  console.log(`# naive left-to-right addition would differ on ${naiveDiffers}/${sums.length} lists`);
  assert.deepEqual(bad.slice(0, 5), []);
});
