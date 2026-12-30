// Port of earthengine-api (Python 1.7.45) ee/serializer.py — Cloud API Expression encoding, compound mode.
//
// Encoding: every node is encoded bottom-up into a scope of named values; structurally identical nodes share one
// name (Python dedups by md5(json.dumps(node)); here by an equivalent canonical key). The _ExpressionOptimizer then
// inlines values referenced once (depth limit 50), lifts non-string scalar constants everywhere, collapses constant
// arrays/dicts and renumbers values in traversal order. Reproducing both steps exactly gives the same Expression the
// Python client sends to Earth Engine.

export class PyFloat {
  // A Python float whose value is integral (1e4, 1e10, validated coordinates). Earth Engine receives the same JSON
  // number, but the Python serializer hashes 10000.0 and 10000 differently, which changes value sharing.
  constructor(v) { this.v = v; }
  toJSON() { return this.v; }
}
export const F = (v) => new PyFloat(v);
/** Marks a graph node that was already encoded into a resumed Serializer's scope (see Serializer.restore). */
export const REF = Symbol("encodedRef");
/** Symbol carrying Python dict insertion order for objects whose keys JS would reorder (see pyjson.js). */
export const PY_ORDER = Symbol("pyOrder");

/** Objects that know how to encode themselves (ComputedObject, CustomFunction, Dictionary, Geometry …). */
export class Encodable {
  encodeCloud(_ser) { throw new Error("abstract"); }
}

const isPlainObject = (o) => o !== null && typeof o === "object" && Object.getPrototypeOf(o) === Object.prototype;
const isIntKey = (k) => /^(0|[1-9]\d*)$/.test(k) && Number(k) <= 4294967294;

function sortedKeys(obj) {
  const keys = Object.keys(obj).sort();
  // JS objects enumerate integer-like keys numerically; Python keeps the sorted string order. They coincide only when
  // integer-like keys have equal length — enforce it so key order can never silently diverge.
  const ints = keys.filter(isIntKey);
  if (ints.length > 1 && new Set(ints.map((k) => k.length)).size > 1) throw new Error(`dict keys of mixed digit length: ${ints.join(",")}`);
  return keys;
}

/** Canonical identity key with Python json.dumps equality semantics (int ≠ float, insertion-ordered dicts). */
function hashKey(v) {
  if (v === null) return "null";
  switch (typeof v) {
    case "number": return Object.is(v, -0) ? "-0" : String(v);
    case "string": return JSON.stringify(v);
    case "boolean": return v ? "true" : "false";
    default:
      if (v instanceof PyFloat) return `${Object.is(v.v, -0) ? "-0" : String(v.v)}.f`;
      if (Array.isArray(v)) return `[${v.map(hashKey).join(",")}]`;
      return `{${Object.keys(v).map((k) => `${JSON.stringify(k)}:${hashKey(v[k])}`).join(",")}}`;
  }
}

/**
 * Fast identity key for the node shapes encode() produces (children are already names). Prefixed with \u0001 so it
 * can never equal a generic hashKey (those start with "{"); injective because names are digit strings and every
 * free-form string (function names, keys) is JSON-quoted.
 */
function nodeKey(r) {
  if (r.functionInvocationValue !== undefined) {
    const fi = r.functionInvocationValue;
    if (fi.functionName === undefined) return hashKey(r);
    let k = `\u0001f${JSON.stringify(fi.functionName)}(`;
    for (const a in fi.arguments) k += `${a}=${fi.arguments[a].valueReference},`;
    return `${k})`;
  }
  if (r.arrayValue !== undefined) {
    let k = "\u0001a[";
    for (const v of r.arrayValue.values) k += `${v.valueReference},`;
    return `${k}]`;
  }
  if (r.dictionaryValue !== undefined) {
    let k = "\u0001d{";
    const vs = r.dictionaryValue.values;
    for (const a in vs) k += `${JSON.stringify(a)}=${vs[a].valueReference},`;
    return `${k}}`;
  }
  return hashKey(r);
}

export class Serializer {
  constructor(unboundName = null) {
    this.unboundName = unboundName;
    this.scope = [];             // [name, value]
    this.encoded = new Map();    // node key -> name
    this.cache = new WeakMap();  // object identity -> name (Python's id()-keyed _hashcache)
    this.prims = new Map();      // primitive constant -> name (dedup by value, as Python's md5 of json.dumps does)
  }

  encode(obj) {
    const isObj = obj !== null && typeof obj === "object";
    if (isObj) {
      if (obj[REF] !== undefined) {
        // Only a serializer restored from the snapshot that produced the name may resolve it; anywhere else (e.g. the
        // fresh serializer that counts a closure body's functions) it would silently change the result.
        if (!this.allowRefs) throw new Error("pre-encoded graph reference used outside its resumed serializer");
        return obj[REF];
      }
      const hit = this.cache.get(obj);
      if (hit !== undefined) return hit;
    } else if ((typeof obj === "string" || typeof obj === "number") && !Object.is(obj, -0)) {
      const pk = typeof obj === "string" ? `s${obj}` : obj;   // Map keys: SameValueZero, so -0 is excluded above
      const hit = this.prims.get(pk);
      if (hit !== undefined) return hit;
      const name = this.encodeFresh(obj);
      this.prims.set(pk, name);
      return name;
    }
    return this.encodeFresh(obj, isObj);
  }

  encodeFresh(obj, isObj = false) {
    let result;
    if (obj === null || typeof obj === "boolean" || typeof obj === "string") {
      result = { constantValue: obj };
    } else if (typeof obj === "number" || obj instanceof PyFloat) {
      const n = obj instanceof PyFloat ? obj.v : obj;
      if (!Number.isFinite(n)) throw new Error(`cannot encode number ${n}`);
      if (Number.isInteger(n) && !(obj instanceof PyFloat) && !Number.isSafeInteger(n)) throw new Error(`integer beyond 2^53: ${n}`);
      result = { constantValue: obj };
    } else if (obj instanceof Encodable) {
      result = obj.encodeCloud(this);
    } else if (Array.isArray(obj)) {
      result = { arrayValue: { values: obj.map((i) => ({ valueReference: this.encode(i) })) } };
    } else if (isPlainObject(obj)) {
      const values = {};
      for (const k of sortedKeys(obj)) values[k] = { valueReference: this.encode(obj[k]) };
      result = { dictionaryValue: { values } };
    } else {
      throw new Error(`Cannot encode object: ${String(obj)}`);
    }
    const key = nodeKey(result);
    let name = this.encoded.get(key);
    if (name === undefined) {
      name = String(this.scope.length);
      this.scope.push([name, result]);
      this.encoded.set(key, name);
    }
    if (isObj) this.cache.set(obj, name);
    return name;
  }
}

const DEPTH_LIMIT = 50;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

class ExpressionOptimizer {
  constructor(result, scope, given = null) {
    this.result = result;
    this.values = given ? given.values : new Map(scope);
    this.singleUses = given?.singleUses ?? this.findSingleUses();
    this.optimized = new Map();
    this.referenceMap = new Map();
  }

  findSingleUses() {
    const counts = new Map();
    const inc = (r) => counts.set(r, (counts.get(r) || 0) + 1);
    inc(this.result);
    const contained = (v) => {
      if (has(v, "functionDefinitionValue")) return v.functionDefinitionValue.body;
      if (has(v, "functionInvocationValue")) return has(v.functionInvocationValue, "functionReference") ? v.functionInvocationValue.functionReference : null;
      if (has(v, "valueReference")) return v.valueReference;
      return null;
    };
    const visited = new Set();
    const visit = (ref, value) => {
      if (ref !== null) {
        if (visited.has(ref)) return;
        visited.add(ref);
      }
      const c = contained(value);
      if (c !== null) inc(c);
      if (has(value, "arrayValue")) for (const v of value.arrayValue.values) visit(null, v);
      else if (has(value, "dictionaryValue")) { const d = value.dictionaryValue.values; for (const k of Object.keys(d).sort()) visit(null, d[k]); }
      else if (has(value, "functionDefinitionValue")) { const b = value.functionDefinitionValue.body; visit(b, this.values.get(b)); }
      else if (has(value, "functionInvocationValue")) {
        const fi = value.functionInvocationValue;
        if (has(fi, "functionReference")) visit(fi.functionReference, this.values.get(fi.functionReference));
        for (const k of Object.keys(fi.arguments).sort()) visit(null, fi.arguments[k]);
      } else if (has(value, "valueReference")) visit(value.valueReference, this.values.get(value.valueReference));
    };
    visit(this.result, this.values.get(this.result));
    const single = new Set();
    for (const [r, n] of counts) if (n === 1) single.add(r);
    return single;
  }

  optimize() {
    const result = this.optimizeReferred(this.result);
    const values = {};
    for (const [k, v] of this.optimized) values[k] = v;
    // Python's dict keeps the optimizer's insertion order (post-order: children are stored before their parent);
    // JS enumerates integer-like keys numerically, so the true order travels alongside for pyDumps.
    Object.defineProperty(values, PY_ORDER, { value: [...this.optimized.keys()], enumerable: false });
    return { result, values };
  }

  optimizeReferred(ref) {
    const known = this.referenceMap.get(ref);
    if (known !== undefined) return known;
    const mapped = String(this.referenceMap.size);
    this.referenceMap.set(ref, mapped);
    this.optimized.set(mapped, this.optimizeValue(this.values.get(ref), 0));
    return mapped;
  }

  optimizeValue(value, depth) {
    if (has(value, "constantValue") || has(value, "integerValue") || has(value, "bytesValue") || has(value, "argumentReference")) return value;
    if (has(value, "arrayValue")) {
      const arr = value.arrayValue.values.map((v) => this.optimizeValue(v, depth + 3));
      return arr.every((v) => has(v, "constantValue")) ? { constantValue: arr.map((v) => v.constantValue) } : { arrayValue: { values: arr } };
    }
    if (has(value, "dictionaryValue")) {
      const src = value.dictionaryValue.values;
      const out = {};
      for (const k of Object.keys(src)) out[k] = this.optimizeValue(src[k], depth + 3);
      if (Object.values(out).every((v) => has(v, "constantValue"))) {
        const c = {};
        for (const k of Object.keys(out)) c[k] = out[k].constantValue;
        return { constantValue: c };
      }
      return { dictionaryValue: { values: out } };
    }
    if (has(value, "functionDefinitionValue")) {
      const fd = value.functionDefinitionValue;
      return { functionDefinitionValue: { argumentNames: fd.argumentNames, body: this.optimizeReferred(fd.body) } };
    }
    if (has(value, "functionInvocationValue")) {
      const fi = value.functionInvocationValue;
      const inv = {};
      if (has(fi, "functionName")) inv.functionName = fi.functionName;
      else inv.functionReference = this.optimizeReferred(fi.functionReference);
      const args = {};
      for (const k of Object.keys(fi.arguments)) args[k] = this.optimizeValue(fi.arguments[k], depth + 3);
      inv.arguments = args;
      return { functionInvocationValue: inv };
    }
    if (has(value, "valueReference")) {
      const ref = value.valueReference;
      const referenced = this.values.get(ref);
      if (this.singleUses.has(ref) && depth < DEPTH_LIMIT) return this.optimizeValue(referenced, depth);
      if (has(referenced, "constantValue")) {
        const c = referenced.constantValue;
        if (c === null || typeof c === "boolean" || typeof c === "number" || c instanceof PyFloat) return referenced;
      } else if (has(referenced, "argumentReference")) return referenced;
      return { valueReference: this.optimizeReferred(ref) };
    }
    throw new Error(`unknown value node: ${Object.keys(value)}`);
  }
}

// ------------------------------------------------------------------------------------- staged (resumable) assembly
//
// A Worker step has ~10 ms of CPU, so a large request is assembled over several steps; the request bytes are the same
// as a one-pass encodeExpression() + pyDumps(). Between steps only JSON travels:
//   1. encode — graph parts are encoded into a Serializer resumed from a COMPACT scope (resumeScope / packScope); the
//               dedup index is rebuilt from the packed form (packedKey) without unpacking old values;
//   2. single — which values are referenced once (singleUses: the optimizer's own count) → a bitmap string;
//   3. number — the optimizer's traversal without building output (numberExpression): the name of every value that
//               stays referenced (pre-order, as Python assigns it) and the order values are written in (post-order);
//   4. emit   — emitValues(): the optimized text of a bounded run of lifted values, appended to the request body.
// Names are positional (the scope index), so a packed scope is just an array of packed nodes; steps 2–4 unpack only
// the values they touch (LazyValues).

const P_INV = 0, P_ARR = 1, P_DICT = 2, P_FDEF = 3, P_VREF = 4, P_AREF = 5, P_CONST = 6, P_PYF = 7, P_NEG0 = 8, P_FREF = 9;

function packValue(v) {
  if (has(v, "functionInvocationValue")) {
    const fi = v.functionInvocationValue;
    const out = has(fi, "functionName") ? [P_INV, fi.functionName] : [P_FREF, Number(fi.functionReference)];
    for (const k in fi.arguments) out.push(k, Number(fi.arguments[k].valueReference));
    return out;
  }
  if (has(v, "arrayValue")) return [P_ARR, ...v.arrayValue.values.map((x) => Number(x.valueReference))];
  if (has(v, "dictionaryValue")) {
    const out = [P_DICT];
    const d = v.dictionaryValue.values;
    for (const k in d) out.push(k, Number(d[k].valueReference));
    return out;
  }
  if (has(v, "functionDefinitionValue")) return [P_FDEF, v.functionDefinitionValue.argumentNames, Number(v.functionDefinitionValue.body)];
  if (has(v, "valueReference")) return [P_VREF, Number(v.valueReference)];
  if (has(v, "argumentReference")) return [P_AREF, v.argumentReference];
  if (has(v, "constantValue")) {
    const c = v.constantValue;
    if (c instanceof PyFloat) return [P_PYF, Object.is(c.v, -0) ? "-0" : c.v];
    if (Object.is(c, -0)) return [P_NEG0];
    if (c === null || typeof c === "string" || typeof c === "boolean" || typeof c === "number") return [P_CONST, c];
  }
  throw new Error(`cannot pack scope value ${JSON.stringify(v)}`);
}

const vref = (n) => ({ valueReference: String(n) });
function unpackValue(p) {
  switch (p[0]) {
    case P_INV: case P_FREF: {
      const args = {};
      for (let i = 2; i < p.length; i += 2) args[p[i]] = vref(p[i + 1]);
      return { functionInvocationValue: p[0] === P_INV ? { functionName: p[1], arguments: args } : { functionReference: String(p[1]), arguments: args } };
    }
    case P_ARR: return { arrayValue: { values: p.slice(1).map(vref) } };
    case P_DICT: {
      const values = {};
      for (let i = 1; i < p.length; i += 2) values[p[i]] = vref(p[i + 1]);
      return { dictionaryValue: { values } };
    }
    case P_FDEF: return { functionDefinitionValue: { argumentNames: p[1], body: String(p[2]) } };
    case P_VREF: return vref(p[1]);
    case P_AREF: return { argumentReference: p[1] };
    case P_CONST: return { constantValue: p[1] };
    case P_PYF: return { constantValue: new PyFloat(p[1] === "-0" ? -0 : p[1]) };
    case P_NEG0: return { constantValue: -0 };
    default: throw new Error(`bad packed scope value ${JSON.stringify(p)}`);
  }
}

/** nodeKey(unpackValue(p)) computed from the packed form (the fast shapes directly; the rare others via unpacking). */
function packedKey(p) {
  switch (p[0]) {
    case P_INV: {
      let k = `\u0001f${JSON.stringify(p[1])}(`;
      for (let i = 2; i < p.length; i += 2) k += `${p[i]}=${p[i + 1]},`;
      return `${k})`;
    }
    case P_ARR: {
      let k = "\u0001a[";
      for (let i = 1; i < p.length; i++) k += `${p[i]},`;
      return `${k}]`;
    }
    case P_DICT: {
      let k = "\u0001d{";
      for (let i = 1; i < p.length; i += 2) k += `${JSON.stringify(p[i])}=${p[i + 1]},`;
      return `${k}}`;
    }
    default: return nodeKey(unpackValue(p));
  }
}

/** Compact snapshot of a Serializer's scope (index = name); values carried over from resumeScope stay packed. */
export function packScope(ser) {
  const base = ser.packedBase || [];
  const out = base.slice();
  for (let i = base.length; i < ser.scope.length; i++) out.push(packValue(ser.scope[i][1]));
  return out;
}

/** A Serializer resumed from packScope() that can encode more: same names, same structural dedup, may resolve REFs. */
export function resumeScope(packed) {
  const ser = new Serializer();
  ser.allowRefs = true;
  ser.packedBase = packed;
  for (let i = 0; i < packed.length; i++) {
    ser.scope.push(null);                          // occupied name; the value stays packed (packScope reuses it)
    ser.encoded.set(packedKey(packed[i]), String(i));
  }
  return ser;
}

/**
 * Reference counts kept while encoding (instead of the optimizer's separate traversal): every value of a staged
 * scope is reachable from the request root (only reachable parts are encoded), so counting the references made by each
 * NEW value as it is added gives exactly ExpressionOptimizer.findSingleUses' counts (+1 for the root, added by
 * singleFromUses). Returns a new array; packed[from …] are the values added since `uses` was last updated.
 */
export function addUses(uses, packed, from) {
  const out = uses.slice();
  while (out.length < packed.length) out.push(0);
  for (let i = from; i < packed.length; i++) {
    const p = packed[i];
    switch (p[0]) {
      case P_INV: for (let j = 3; j < p.length; j += 2) out[p[j]]++; break;
      case P_FREF: out[p[1]]++; for (let j = 3; j < p.length; j += 2) out[p[j]]++; break;
      case P_ARR: for (let j = 1; j < p.length; j++) out[p[j]]++; break;
      case P_DICT: for (let j = 2; j < p.length; j += 2) out[p[j]]++; break;
      case P_FDEF: out[p[2]]++; break;
      case P_VREF: out[p[1]]++; break;
      default: break;
    }
  }
  return out;
}

/** Single-use bitmap ("1" = referenced exactly once) from addUses counts; the root counts one extra reference. */
export function singleFromUses(uses, root) {
  const bits = new Uint8Array(uses.length);
  const r = Number(root);
  for (let i = 0; i < uses.length; i++) bits[i] = (uses[i] + (i === r ? 1 : 0)) === 1 ? 49 : 48;
  return new TextDecoder().decode(bits);
}

/** Read-only name → value view of a packed scope that unpacks a value the first time it is read. */
class LazyValues {
  constructor(packed) { this.packed = packed; this.cache = new Map(); }
  get(name) {
    let v = this.cache.get(name);
    if (v === undefined) {
      const p = this.packed[Number(name)];
      if (p === undefined) return undefined;
      v = unpackValue(p);
      this.cache.set(name, v);
    }
    return v;
  }
}

/** Step 2: the optimizer's single-use set over a packed scope, as a bitmap string ("1" at single-use names). */
export function singleUses(root, packed) {
  const single = new ExpressionOptimizer(root, null, { values: new LazyValues(packed) }).singleUses;
  const bits = new Uint8Array(packed.length).fill(48);
  for (const r of single) bits[Number(r)] = 49;
  return new TextDecoder().decode(bits);
}

const bitmapSet = (bitmap) => ({ has: (r) => bitmap.charCodeAt(Number(r)) === 49 });

/**
 * Step 3. Exactly ExpressionOptimizer's traversal (same single-use rule, depth limit, constant lifting), recording
 * only which values stay referenced: `mapped` = flat [scope name, output name, …] (output names assigned when first
 * reached, i.e. pre-order) and `order` = scope names in the order the optimizer stores them (post-order).
 */
export function numberExpression(root, packed, single) {
  const values = new LazyValues(packed);
  const isSingle = bitmapSet(single);
  const mapped = new Map();
  const order = [];
  const referred = (r) => {
    if (mapped.has(r)) return;
    mapped.set(r, mapped.size);
    walk(values.get(r), 0);
    order.push(Number(r));
  };
  const walk = (value, depth) => {
    if (has(value, "constantValue") || has(value, "integerValue") || has(value, "bytesValue") || has(value, "argumentReference")) return;
    if (has(value, "arrayValue")) { for (const v of value.arrayValue.values) walk(v, depth + 3); return; }
    if (has(value, "dictionaryValue")) { const d = value.dictionaryValue.values; for (const k of Object.keys(d)) walk(d[k], depth + 3); return; }
    if (has(value, "functionDefinitionValue")) { referred(value.functionDefinitionValue.body); return; }
    if (has(value, "functionInvocationValue")) {
      const fi = value.functionInvocationValue;
      if (!has(fi, "functionName")) referred(fi.functionReference);
      for (const k of Object.keys(fi.arguments)) walk(fi.arguments[k], depth + 3);
      return;
    }
    if (has(value, "valueReference")) {
      const r = value.valueReference;
      const referenced = values.get(r);
      if (isSingle.has(r) && depth < DEPTH_LIMIT) { walk(referenced, depth); return; }
      if (has(referenced, "constantValue")) {
        const c = referenced.constantValue;
        if (c === null || typeof c === "boolean" || typeof c === "number" || c instanceof PyFloat) return;
      } else if (has(referenced, "argumentReference")) return;
      referred(r);
      return;
    }
    throw new Error(`unknown value node: ${Object.keys(value)}`);
  };
  referred(root);
  const flat = [];
  for (const [k, v] of mapped) flat.push(Number(k), v);
  return { mapped: flat, order };
}

/** Optimizer whose lifted references are already numbered (numberExpression): optimizes one value without recursion. */
class NumberedOptimizer extends ExpressionOptimizer {
  constructor(packed, single, mapped) {
    super(null, null, { values: new LazyValues(packed), singleUses: bitmapSet(single) });
    this.names = new Map();
    for (let i = 0; i < mapped.length; i += 2) this.names.set(String(mapped[i]), String(mapped[i + 1]));
  }
  optimizeReferred(r) {
    const n = this.names.get(r);
    if (n === undefined) throw new Error(`value ${r} was not numbered`);
    return n;
  }
}

/** Opening and closing text of the Expression written by staged assembly: pyDumps({result, values}); result = "0". */
export const STAGED_PREFIX = '{"result": "0", "values": {';
export const STAGED_SUFFIX = "}}";

/**
 * Step 4: the text of lifted values order[from …] — `"name": value` entries joined by ", " — stopping once at least
 * `maxBytes` were written. Returns { text, next } (next === order.length when done).
 */
export function emitValues(packed, single, numbering, from, maxBytes, dumps) {
  const opt = new NumberedOptimizer(packed, single, numbering.mapped);
  let text = "";
  let i = from;
  for (; i < numbering.order.length && (i === from || text.length < maxBytes); i++) {
    const r = String(numbering.order[i]);
    text += `${i === from ? "" : ", "}${dumps(opt.names.get(r))}: ${dumps(opt.optimizeValue(opt.values.get(r), 0))}`;
  }
  return { text, next: i };
}

/** ee.serializer.encode(obj, for_cloud_api=True) — the Expression sent as `{"expression": …}`. */
export function encodeExpression(obj, unboundName = null, ser = new Serializer(unboundName)) {
  const root = ser.encode(obj);
  return new ExpressionOptimizer(root, ser.scope).optimize();
}

/**
 * Same number as countFunctions(encodeExpression(body)) without running the optimizer: CountFunctions stops at a
 * functionDefinitionValue (the body is a reference), and after optimization every distinct function value appears
 * exactly once — inlined into its single user or kept as its own value — so the count equals the number of distinct
 * functionDefinitionValue entries in the encoder's deduplicated scope. (Verified against Python by every parity case.)
 */
export function countFunctionsOf(body) {
  const ser = new Serializer("<unbound>");
  ser.encode(body);
  let n = 0;
  for (const [, v] of ser.scope) if (has(v, "functionDefinitionValue")) n++;
  return n;
}

/** customfunction.py CountFunctions: functionDefinitionValue nodes in a serialized expression's values. */
export function countFunctions(expression) {
  const node = (n) => {
    if (has(n, "functionDefinitionValue")) return 1;
    if (has(n, "arrayValue")) return n.arrayValue.values.reduce((s, x) => s + node(x), 0);
    if (has(n, "dictionaryValue")) return Object.values(n.dictionaryValue.values).reduce((s, x) => s + node(x), 0);
    if (has(n, "functionInvocationValue")) return Object.values(n.functionInvocationValue.arguments).reduce((s, x) => s + node(x), 0);
    return 0;
  };
  return Object.values(expression.values).reduce((s, x) => s + node(x), 0);
}
