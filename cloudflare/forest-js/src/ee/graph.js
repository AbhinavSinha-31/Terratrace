// A minimal client-side Earth Engine object model: only the calls TerraTrace's forest-change pipeline makes, each
// producing exactly the invocation the Python client (earthengine-api 1.7.45) produces — same function names,
// argument names, argument promotion (numbers → Image.constant, numbers → ErrorMargin …) and band-list handling.
// Building a graph is pure and lazy (no network); serializer.js turns it into the REST Expression.
import { Encodable, PyFloat, countFunctionsOf, REF } from "./serializer.js";

const isNum = (x) => typeof x === "number" || x instanceof PyFloat;

export class Computed extends Encodable {
  /** func = Earth Engine function name; func === null → a variable (function argument) named varName. */
  constructor(func, args, varName = null) {
    super();
    this.func = func;
    this.args = args;
    this.varName = varName;
  }

  encodeCloud(ser) {
    if (this.func === null) {
      const ref = this.varName ?? ser.unboundName;
      if (ref === null) throw new Error("A mapped function's arguments cannot be used in client-side operations");
      return { argumentReference: ref };
    }
    const args = {};
    for (const k of Object.keys(this.args).sort()) {
      const v = this.args[k];
      if (v !== null && v !== undefined) args[k] = { valueReference: ser.encode(v) };
    }
    return { functionInvocationValue: { functionName: this.func, arguments: args } };
  }
}

/** CustomFunction: a JS callback turned into a server-side function with Python's deterministic argument name. */
export class Fn extends Encodable {
  constructor(argumentNames, body) { super(); this.argumentNames = argumentNames; this.body = body; }
  encodeCloud(ser) { return { functionDefinitionValue: { argumentNames: this.argumentNames, body: ser.encode(this.body) } }; }
}

function customFunction(callback, makeVar) {
  const v = makeVar();
  const body = callback(v);
  // customfunction.py _resolveNamelessArgs: name = _MAPPING_VAR_<functions in the serialized body>_<index>.
  const n = countFunctionsOf(body);
  v.varName = `_MAPPING_VAR_${n}_0`;
  return new Fn([v.varName], body);
}

/** ee.Dictionary(dict): encodes as a reference to the plain dictionary value (one extra hop, as in Python). */
export class Dictionary extends Encodable {
  constructor(dict) { super(); this.dict = dict; }
  encodeCloud(ser) { return { valueReference: ser.encode(this.dict) }; }
}

const str1 = (x) => (typeof x === "string" ? [x] : x);

// ----------------------------------------------------------------------------------------------------- Number
export class EENumber extends Computed {
  divide(right) { return new EENumber("Number.divide", { left: this, right }); }
}

// ----------------------------------------------------------------------------------------------------- Geometry
export class Geometry extends Computed {
  /** ee.Geometry(geojson) for a GeoJSON Polygon / MultiPolygon without crs, geodesic or evenOdd keys. */
  static fromGeoJSON(geo) {
    if (geo.type !== "Polygon" && geo.type !== "MultiPolygon") throw new Error(`unsupported geometry type ${geo.type}`);
    for (const k of ["crs", "geodesic", "evenOdd"]) if (k in geo) throw new Error(`GeoJSON key ${k} is not supported by this port`);
    return new Geometry(`GeometryConstructors.${geo.type}`, { coordinates: geo.coordinates });
  }
  area(maxError) { return new EENumber("Geometry.area", { geometry: this, maxError: new Computed("ErrorMargin", { value: maxError }) }); }
}

// ----------------------------------------------------------------------------------------------------- Feature
export class Feature extends Computed {
  static of(geometry) { return new Feature("Feature", { geometry }); }
  geometry() { return new Geometry("Feature.geometry", { feature: this }); }
  set(key, value) { return new Feature("Element.set", { object: this, key, value }); }
}

// ----------------------------------------------------------------------------------------------------- Date / Filter
export class EEDate extends Computed {
  static fromYMD(year, month, day) { return new EEDate("Date.fromYMD", { year, month, day }); }
}

export class Filter extends Computed {
  static bounds(geometry) { return new Filter("Filter.intersects", { leftField: ".all", rightValue: Feature.of(geometry) }); }
  static date(start, end) {
    return new Filter("Filter.dateRangeContains", { leftValue: new Computed("DateRange", { start, end }), rightField: "system:time_start" });
  }
  static listContains(leftField, rightValue) { return new Filter("Filter.listContains", { leftField, rightValue }); }
  static calendarRange(start, end, field) { return new Filter("Filter.calendarRange", { start, end, field }); }
}

// ----------------------------------------------------------------------------------------------------- Reducer
export class Reducer extends Computed {
  static sum() { return new Reducer("Reducer.sum", {}); }
  static mean() { return new Reducer("Reducer.mean", {}); }
  static median() { return new Reducer("Reducer.median", {}); }
  static mode() { return new Reducer("Reducer.mode", {}); }
  static min() { return new Reducer("Reducer.min", {}); }
  static percentile(percentiles) { return new Reducer("Reducer.percentile", { percentiles }); }
  combine(reducer2, { sharedInputs } = {}) { return new Reducer("Reducer.combine", { reducer1: this, reducer2, sharedInputs }); }
}

// ----------------------------------------------------------------------------------------------------- Image
const toImage = (x) => {
  if (x instanceof Image) return x;
  if (isNum(x)) return Image.constant(x);
  if (Array.isArray(x)) return Image.cat(x);
  throw new Error(`cannot promote ${String(x)} to Image`);
};

export class Image extends Computed {
  static load(id) { return new Image("Image.load", { id }); }
  static constant(value) { return new Image("Image.constant", { value }); }
  static pixelArea() { return new Image("Image.pixelArea", {}); }
  /** ee.Image.cat(list) / Image.combine_: left-nested Image.addBands chain. */
  static cat(images) {
    if (!images.length) throw new Error("Cannot combine 0 images.");
    let result = toImage(images[0]);
    for (const im of images.slice(1)) result = new Image("Image.addBands", { dstImg: result, srcImg: toImage(im) });
    return result;
  }

  select(selectors, newNames) {
    return new Image("Image.select", { input: this, bandSelectors: str1(selectors), newNames: newNames === undefined ? undefined : str1(newNames) });
  }
  rename(names) { return new Image("Image.rename", { input: this, names: str1(names) }); }
  addBands(srcImg) { return new Image("Image.addBands", { dstImg: this, srcImg: toImage(srcImg) }); }
  normalizedDifference(bandNames) { return new Image("Image.normalizedDifference", { input: this, bandNames }); }
  updateMask(mask) { return new Image("Image.updateMask", { image: this, mask: toImage(mask) }); }
  unmask(value) { return new Image("Image.unmask", { input: this, value: toImage(value) }); }
  selfMask() { return new Image("Image.selfMask", { image: this }); }
  /** ee.Image.visualize(**params): only the parameters given are sent (bands, gain, bias, min, max, gamma, opacity, palette, forceRgbOutput). */
  visualize(params = {}) { return new Image("Image.visualize", { image: this, ...params }); }
  Not() { return new Image("Image.not", { value: this }); }
  toByte() { return new Image("Image.toByte", { value: this }); }
  connectedPixelCount(maxSize, eightConnected) { return new Image("Image.connectedPixelCount", { input: this, maxSize, eightConnected }); }

  reduceRegion({ reducer, geometry, scale, maxPixels, tileScale }) {
    return new Dictionary_("Image.reduceRegion", { image: this, reducer, geometry, scale, maxPixels, tileScale });
  }
  reduceRegions({ collection, reducer, scale, tileScale }) {
    return new FeatureCollection("Image.reduceRegions", { image: this, collection, reducer, scale, tileScale });
  }
  reduceToVectors({ geometry, scale, geometryType, eightConnected, maxPixels, tileScale }) {
    return new FeatureCollection("Image.reduceToVectors", { image: this, geometry, scale, geometryType, eightConnected, maxPixels, tileScale });
  }
}
for (const [method, fn] of [["gte", "gte"], ["gt", "gt"], ["lte", "lte"], ["eq", "eq"], ["And", "and"], ["Or", "or"],
  ["multiply", "multiply"], ["divide", "divide"], ["add", "add"], ["subtract", "subtract"], ["bitwiseAnd", "bitwiseAnd"]]) {
  Image.prototype[method] = function (other) { return new Image(`Image.${fn}`, { image1: this, image2: toImage(other) }); };
}

/** An Image already encoded into a resumed serializer's scope under `name` (split request building). */
export class ImageRef extends Image {
  constructor(name) { super(null, null, null); this[REF] = name; }
}

/** A computed (server-side) dictionary, e.g. a reduceRegion result. */
export class Dictionary_ extends Computed {}

// ----------------------------------------------------------------------------------------------------- Collections
export class ImageCollection extends Computed {
  static load(id) { return new ImageCollection("ImageCollection.load", { id }); }
  static fromImages(images) { return new ImageCollection("ImageCollection.fromImages", { images }); }

  filter(filter) { return new ImageCollection("Collection.filter", { collection: this, filter }); }
  filterBounds(geometry) { return this.filter(Filter.bounds(geometry)); }
  filterDate(start, end) { return this.filter(Filter.date(start, end)); }
  map(callback) {
    return new ImageCollection("Collection.map", { collection: this, baseAlgorithm: customFunction(callback, () => new Image(null, null, null)) });
  }
  linkCollection(imageCollection, linkedBands) {
    return this.map((img) => new Image("Image.linkCollection", { input: img, imageCollection, linkedBands }));
  }
  select(selectors) { return this.map((img) => img.select(selectors)); }
  median() { return new Image("reduce.median", { collection: this }); }
  mean() { return new Image("reduce.mean", { collection: this }); }
  mode() { return new Image("reduce.mode", { collection: this }); }
  count() { return new Image("reduce.count", { collection: this }); }
  reduce(reducer) { return new Image("ImageCollection.reduce", { collection: this, reducer }); }
  merge(collection2) { return new ImageCollection("ImageCollection.merge", { collection1: this, collection2 }); }
  size() { return new EENumber("Collection.size", { collection: this }); }
}

export class FeatureCollection extends Computed {
  map(callback) {
    return new FeatureCollection("Collection.map", { collection: this, baseAlgorithm: customFunction(callback, () => new Feature(null, null, null)) });
  }
  sort(key, ascending) { return new FeatureCollection("Collection.limit", { collection: this, key, ascending }); }
  limit(limit) { return new FeatureCollection("Collection.limit", { collection: this, limit }); }
  size() { return new EENumber("Collection.size", { collection: this }); }
  set(key, value) { return new FeatureCollection("Element.set", { object: this, key, value }); }
}
