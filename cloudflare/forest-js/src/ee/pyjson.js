// Python `json.dumps(obj)` (default arguments) — byte for byte. This is how the Python Earth Engine client puts an
// Expression on the wire (googleapiclient JsonModel.serialize → json.dumps(body)), so emitting the JS Expression with
// it makes the request body byte-identical to Python's, not merely equivalent.
//
//   separators ", " and ": "; ensure_ascii (every char outside U+0020..U+007E as \uXXXX, lowercase hex, UTF-16 units);
//   floats as repr(float) ("10000.0", "1e-05", "1e+16", "-0.0"); ints as str(int); NaN/Infinity as Python writes them.
//
// Numbers: a PyFloat is always a float. A plain JS number is a float when it is not an integer or is -0, otherwise an
// int — the same convention the serializer uses. Objects are written in Python's insertion order: PY_ORDER (set by the
// optimizer on `values`, whose integer-like keys JS would otherwise enumerate numerically), else Object.keys order.
import { PyFloat, PY_ORDER } from "./serializer.js";

const ESC = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };

const PLAIN = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/;   // printable ASCII except " and \\ — emitted as is

export function pyStr(s) {
  if (PLAIN.test(s)) return `"${s}"`;
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const c = s.charCodeAt(i);
    if (ESC[ch]) out += ESC[ch];
    else if (c < 0x20 || c > 0x7e) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** repr(float): shortest round-trip digits; exponent form when decpt <= -4 or decpt > 16 (CPython 'r' format). */
export function pyFloatRepr(x) {
  if (Number.isNaN(x)) return "NaN";
  if (x === Infinity) return "Infinity";
  if (x === -Infinity) return "-Infinity";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const sign = x < 0 ? "-" : "";
  const [mant, exp] = Math.abs(x).toExponential().split("e");   // shortest round-trip digits (ECMA-262 Number::toString)
  const digits = mant.replace(".", "");
  const decpt = Number(exp) + 1;                                 // value = 0.DIGITS × 10^decpt
  if (decpt <= -4 || decpt > 16) {
    const e = decpt - 1;
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${m}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
  }
  if (decpt <= 0) return `${sign}0.${"0".repeat(-decpt)}${digits}`;
  if (decpt >= digits.length) return `${sign}${digits}${"0".repeat(decpt - digits.length)}.0`;
  return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
}

function num(x) {
  if (Number.isInteger(x) && !Object.is(x, -0)) return String(x).includes("e") ? BigInt(x).toString() : String(x);
  return pyFloatRepr(x);
}

export function pyDumps(v) {
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "number") return num(v);
  if (typeof v === "string") return pyStr(v);
  if (v instanceof PyFloat) return pyFloatRepr(v.v);
  if (Array.isArray(v)) {
    let out = "[";
    for (let i = 0; i < v.length; i++) out += (i ? ", " : "") + pyDumps(v[i]);
    return `${out}]`;
  }
  if (typeof v === "object") {
    const keys = v[PY_ORDER] || Object.keys(v);
    let out = "{";
    let first = true;
    for (const k of keys) {
      const x = v[k];
      if (x === undefined) continue;
      out += `${first ? "" : ", "}${pyStr(k)}: ${pyDumps(x)}`;
      first = false;
    }
    return `${out}}`;
  }
  throw new TypeError(`not JSON serializable: ${typeof v}`);
}
