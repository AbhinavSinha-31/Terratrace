// Python-exact numeric helpers. The Python implementation is the scientific source of truth, so rounding and
// number formatting must reproduce CPython bit for bit:
//   round(x, n)        -> correctly rounded, ties to EVEN on the exact binary value (not JS Math.round)
//   format(x, ".nf")   -> same rule (JS toFixed rounds exact ties away from zero)
// Both are computed with exact BigInt arithmetic on the IEEE-754 value, so there is no floating-point shortcut.

function decompose(abs) {
  // abs = mant * 2^e exactly (abs finite, >= 0)
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, abs);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const expBits = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e;
  if (expBits === 0) e = -1074;
  else { mant |= 1n << 52n; e = expBits - 1075; }
  return { mant, e };
}

/** Python `format(x, f".{p}f")` (also f-strings `{x:.pf}`). */
export function pyFixed(x, p) {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const neg = x < 0 || Object.is(x, -0);
  const { mant, e } = decompose(Math.abs(x));
  let num = mant * 10n ** BigInt(p);
  let den = 1n;
  if (e >= 0) num <<= BigInt(e);
  else den <<= BigInt(-e);
  let q = num / den;
  const twice = 2n * (num % den);
  if (twice > den || (twice === den && (q & 1n) === 1n)) q += 1n;
  let s = q.toString();
  if (p > 0) {
    s = s.padStart(p + 1, "0");
    s = `${s.slice(0, -p)}.${s.slice(-p)}`;
  }
  return (neg ? "-" : "") + s;
}

/** Python `round(x, n)` for a float x and n >= 0 (returns a float; -0.0 preserved). */
export function pyRound(x, n) {
  if (x === null || x === undefined) return x;
  if (!Number.isFinite(x)) return x;
  return parseFloat(pyFixed(x, n));
}

/** Python `round(x)` (no ndigits): nearest integer, ties to even. */
export function pyRoundInt(x) {
  return Number(pyFixed(x, 0));
}

/** Python `f"{x:+.pf}"`. */
export function pySigned(x, p) {
  const s = pyFixed(x, p);
  return s.startsWith("-") ? s : `+${s}`;
}

/** Python `f"{x:.p%}"`: x*100 in float arithmetic, then fixed formatting, then "%". */
export function pyPercent(x, p) {
  return `${pyFixed(x * 100, p)}%`;
}

/** Python `f"{x:,.pf}"` (comma thousands separators). */
export function pyFixedComma(x, p) {
  const s = pyFixed(x, p);
  const neg = s.startsWith("-");
  const [int, frac] = (neg ? s.slice(1) : s).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + grouped + (frac !== undefined ? `.${frac}` : "");
}

/** Python `f"{x:02d}"` for a non-negative int. */
export const pad2 = (n) => String(n).padStart(2, "0");

/** Python `int(x)` for a float: truncation toward zero. */
export const pyInt = (x) => Math.trunc(x);

/** Python `a % n` (result has the sign of n). */
export const pyMod = (a, n) => ((a % n) + n) % n;

/** Python `s[:n]` by code points (JS slice counts UTF-16 units). */
export const pySlice = (s, n) => Array.from(s).slice(0, n).join("");

/** Python `dict.get(k)` on a parsed JSON object: missing -> null (JSON drops undefined, Python emits null). */
export const get = (o, k) => (o == null || o[k] === undefined ? null : o[k]);

/** Python `float(v)` / science `_num`: a measured value or null — never a default zero. */
export const num = (v) => (v === null || v === undefined ? null : Number(v));

/**
 * Python 3.14 builtin sum() over floats: Neumaier compensated summation (CPython bltinmodule.c cs_add /
 * cs_to_double), not naive left-to-right addition. Valid when the items are Python floats (every call site here:
 * round(..., n) results, coordinates, weight*score); a leading run of Python ints would be summed exactly first.
 */
export function pySum(xs) {
  let hi = 0.0;
  let lo = 0.0;
  for (const x of xs) {
    const t = hi + x;
    if (Math.abs(hi) >= Math.abs(x)) lo += (hi - t) + x;
    else lo += (x - t) + hi;
    hi = t;
  }
  return lo && Number.isFinite(lo) ? hi + lo : hi;
}
