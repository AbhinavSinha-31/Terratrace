// Shared helpers for the unit tests: fixture loading and exact float decoding.
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const root = join(here, "..");

/** Python-generated golden fixture (tests/gen_py_fixtures.py). */
export function fixture(name) {
  const p = join(here, "fixtures", name);
  if (!existsSync(p)) throw new Error(`missing ${p}: run tests/gen_py_fixtures.py first (see README)`);
  return JSON.parse(readFileSync(p, "utf-8"));
}

/** IEEE-754 big-endian hex (Python struct.pack('>d')) → Number, preserving -0. */
export const d = (hex) => Buffer.from(hex, "hex").readDoubleBE(0);
/** Number → big-endian hex. */
export const bits = (x) => { const b = Buffer.alloc(8); b.writeDoubleBE(x); return b.toString("hex"); };
/** Distance in units in the last place between two finite doubles of the same sign. */
export function ulps(a, b) {
  if (Object.is(a, b)) return 0;
  const ia = Buffer.alloc(8); ia.writeDoubleBE(a);
  const ib = Buffer.alloc(8); ib.writeDoubleBE(b);
  const diff = ia.readBigInt64BE(0) - ib.readBigInt64BE(0);
  return Number(diff < 0n ? -diff : diff);
}
/** JSON round-trip that keeps -0 (Python output distinguishes -0.0). */
export { roundTrip as rt } from "../parity/run_parity.mjs";
