// Port of the Earth Engine graph builders in backend/app/providers/earth_engine/provider.py (forest change).
// Every function mirrors its Python counterpart line for line; the resulting Expressions are checked byte for byte
// against the Python client by parity/ (see README).
import { F } from "../ee/serializer.js";
import { Dictionary, EEDate, Filter, Geometry, Image, ImageCollection, Reducer } from "../ee/graph.js";
import * as sc from "./science.js";

export const S2 = "COPERNICUS/S2_SR_HARMONIZED";
export const CSPLUS = "GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED";
export const DW = "GOOGLE/DYNAMICWORLD/V1";
export const HANSEN = "UMD/hansen/global_forest_change_2025_v1_13";
export const HANSEN_LAST_YEAR = 2025;
export const TILE_SCALE = 16;
export const EVENT_TILE_SCALE = 4;
export const ANALYSIS_SCALE = 30;
export const EVENT_SCALE = 20;
const MAX_PIXELS = F(1e10);
export const LANDSAT = [
  ["LANDSAT/LT05/C02/T1_L2", ["SR_B1", "SR_B2", "SR_B3", "SR_B4", "SR_B5", "SR_B7"]],
  ["LANDSAT/LE07/C02/T1_L2", ["SR_B1", "SR_B2", "SR_B3", "SR_B4", "SR_B5", "SR_B7"]],
  ["LANDSAT/LC08/C02/T1_L2", ["SR_B2", "SR_B3", "SR_B4", "SR_B5", "SR_B6", "SR_B7"]],
  ["LANDSAT/LC09/C02/T1_L2", ["SR_B2", "SR_B3", "SR_B4", "SR_B5", "SR_B6", "SR_B7"]],
];
export const BANDS = ["blue", "green", "red", "nir", "swir1", "swir2"];
export const DW_LABELS = ["water", "trees", "grass", "flooded_vegetation", "crops", "shrub_and_scrub", "built", "bare", "snow_and_ice"];

/** ee.Geometry(aoi.geometry). validate_aoi stores every coordinate as a Python float, so they are floats here too. */
export function eeGeometry(geometry) {
  const floats = (c) => (Array.isArray(c) ? c.map(floats) : F(c));
  return Geometry.fromGeoJSON({ type: geometry.type, coordinates: floats(geometry.coordinates) });
}

const yearRange = (y) => [EEDate.fromYMD(y, 1, 1), EEDate.fromYMD(y + 1, 1, 1)];

export function s2Collection(geom, year) {
  const [start, end] = yearRange(year);
  return ImageCollection.load(S2).filterBounds(geom).filterDate(start, end)
    .linkCollection(ImageCollection.load(CSPLUS), ["cs_cdf"])
    .filter(Filter.listContains("system:band_names", "cs_cdf"));
}

export function dwCollection(geom, year) {
  const [start, end] = yearRange(year);
  return ImageCollection.load(DW).filterBounds(geom).filterDate(start, end);
}

export function landsatCollection(geom, year) {
  const [y0, y1] = sc.landsatWindow(year);
  const start = EEDate.fromYMD(y0, 1, 1);
  const end = EEDate.fromYMD(y1, 1, 1);
  const prep = (bands) => (img) => {
    const qa = img.select("QA_PIXEL");
    const clear = qa.bitwiseAnd(1 << 1).eq(0).And(qa.bitwiseAnd(1 << 3).eq(0)).And(qa.bitwiseAnd(1 << 4).eq(0));
    return img.select(bands, BANDS).multiply(0.0000275).add(-0.2).updateMask(clear);
  };
  let merged = null;
  for (const [cid, bands] of LANDSAT) {
    const c = ImageCollection.load(cid).filterBounds(geom).filterDate(start, end).map(prep(bands));
    merged = merged === null ? c : merged.merge(c);
  }
  return merged;
}

/** Request: {year: {source: scene count}} for every composite's inputs. `part` lets a staged build encode each year
 * separately (Context.part); the graph is the same either way. */
export function sourceSizes(geom, years, part = (_key, build) => build()) {
  const out = {};
  for (const y of years) out[String(y)] = part(`sizes:${y}`, () => sizesPart(geom, y));
  return new Dictionary(out);
}
/** The scene counts of one year's composite inputs. */
export const sizesPart = (geom, y) => (sc.eraOf(y) === "historical"
  ? { landsat: landsatCollection(geom, y).size() }
  : { sentinel2: s2Collection(geom, y).size(), dynamicWorld: dwCollection(geom, y).size() });

function quarterObs(geom, year) {
  const raw = s2Collection(geom, year);
  const none = ImageCollection.fromImages([Image.constant(1).toByte().rename("obs").updateMask(Image.constant(0))]);
  const out = [];
  for (let q = 0; q < 4; q++) {
    const seen = raw.filter(Filter.calendarRange(3 * q + 1, 3 * q + 3, "month")).map(
      (img) => img.select("B8").updateMask(img.select("cs_cdf").gte(0.6)).multiply(0).add(1).toByte().rename("obs"));
    out.push(none.merge(seen).count().unmask(0).gte(1).rename(`obs_q${q + 1}`));
  }
  return out;
}

function s2Composite(geom, year) {
  const col = s2Collection(geom, year).map(
    (img) => img.updateMask(img.select("cs_cdf").gte(0.6)).select(["B2", "B3", "B4", "B8", "B11", "B12"], BANDS).divide(10000));
  const comp = col.median();
  const ndvi = comp.normalizedDifference(["nir", "red"]).rename("ndvi");
  const nbr = comp.normalizedDifference(["nir", "swir2"]).rename("nbr");
  const ndviLeafon = col.map((img) => img.normalizedDifference(["nir", "red"]).rename("ndvi"))
    .reduce(Reducer.percentile([sc.FOREST_NDVI_PERCENTILE])).rename("ndvi_leafon");
  const dwc = dwCollection(geom, year);
  const trees = dwc.select("trees").mean().rename("trees");
  const treesLeafon = dwc.select("trees").reduce(Reducer.percentile([sc.FOREST_TREE_PERCENTILE])).rename("trees_leafon");
  const label = dwc.select("label").mode().rename("label");
  const clear = col.select("nir").count().unmask(0).rename("clear");
  const dwObs = dwc.select("trees").count().unmask(0).rename("dw_obs");
  const valid = clear.gte(sc.MIN_PIXEL_CLEAR_OBS).And(dwObs.gte(sc.MIN_PIXEL_DW_OBS)).rename("valid");
  const forest = treesLeafon.gte(sc.FOREST_TREE_PROB).And(ndviLeafon.gte(sc.FOREST_NDVI)).updateMask(valid).rename("forest");
  const treeC = treesLeafon.gte(sc.FOREST_TREE_PROB).updateMask(valid).rename("forest_c_tree");
  const ndviC = ndviLeafon.gte(sc.FOREST_NDVI).updateMask(valid).rename("forest_c_ndvi");
  return comp.addBands([ndvi, nbr, ndviLeafon, trees, treesLeafon, label, clear, dwObs, valid, forest, treeC, ndviC, ...quarterObs(geom, year)]);
}

function landsatComposite(geom, year) {
  const merged = landsatCollection(geom, year);
  const comp = merged.median();
  const ndvi = comp.normalizedDifference(["nir", "red"]).rename("ndvi");
  const nbr = comp.normalizedDifference(["nir", "swir2"]).rename("nbr");
  const clear = merged.select("nir").count().unmask(0).rename("clear");
  const valid = clear.gte(sc.MIN_PIXEL_CLEAR_OBS).rename("valid");
  const forest = ndvi.gte(sc.LANDSAT_FOREST_NDVI).updateMask(valid).rename("forest");
  return comp.addBands([ndvi, nbr, clear, valid, forest]);
}

export const composite = (geom, year) => (sc.eraOf(year) === "historical" ? landsatComposite(geom, year) : s2Composite(geom, year));

/** Loss / gain / compared-area / baseline-forest bands between two forest masks (masked unless observed in both). */
export function transitionBands(fa, fb, area, tag) {
  const both = fa.gte(0).And(fb.gte(0));
  return [
    fa.And(fb.Not()).multiply(area).rename(`loss_${tag}`),
    fa.Not().And(fb).multiply(area).rename(`gain_${tag}`),
    both.multiply(area).rename(`cmp_${tag}`),
    fa.updateMask(both).multiply(area).rename(`fb_${tag}`),
  ];
}

/** Change rule between baseline `b` and comparison `a`, with the minimum mapping unit applied. */
export function changeMask(b, a) {
  const dNdvi = a.select("ndvi").subtract(b.select("ndvi"));
  const dNbr = a.select("nbr").subtract(b.select("nbr"));
  const dTree = a.select("trees").subtract(b.select("trees"));
  const change = b.select("forest").And(a.select("forest").Not())
    .And(dNdvi.lte(sc.D_NDVI).Or(dNbr.lte(sc.D_NBR)))
    .And(dTree.lte(sc.D_TREE))
    .selfMask();
  const mmuPx = Math.ceil(sc.MMU_HA * 1e4 / EVENT_SCALE ** 2);
  return change.updateMask(change.connectedPixelCount(mmuPx, true).gte(mmuPx));
}

/**
 * The per-analysis graph context: geometry, composites (built lazily, once per year) and the pixel-area image.
 * Large reusable sub-graphs are PARTS (part(key, build)): built once per context, and — in a staged request build —
 * encoded in earlier steps and replaced here by references to their encoded values (partHook, pipeline.js).
 */
export class Context {
  constructor(geometry, partHook = null) {
    this.geom = eeGeometry(geometry);
    this.parts = new Map();
    this.partHook = partHook;
    this.area = Image.pixelArea().divide(F(1e4));
  }
  part(key, build) {
    if (!this.parts.has(key)) this.parts.set(key, this.partHook ? this.partHook(key, build) : build());
    return this.parts.get(key);
  }
  comp(y) { return this.part(`comp:${y}`, () => composite(this.geom, y)); }
  /**
   * Builds the part named `key` (the key grammar of the parts below): what a staged build encodes in a CPU-only step.
   * comp:Y · sizes:Y · g:cov:Y · g:cmp:Y · g:pair:A:B:TAG (band lists) · i:forest:Y · i:means:Y · i:clear:Y · i:dw:Y
   */
  buildPart(key) {
    const p = key.split(":");
    const n = (i) => Number(p[i]);
    if (p[0] === "comp") return this.comp(n(1));
    if (p[0] === "sizes") return sizesPart(this.geom, n(1));
    if (p[0] === "g" && p[1] === "cov") return this.covBands(n(2));
    if (p[0] === "g" && p[1] === "cmp") return this.componentBands(n(2));
    if (p[0] === "g" && p[1] === "pair") return this.pairBands(n(2), n(3), p.slice(4).join(":"));
    if (p[0] === "i" && p[1] === "forest") return this.forestBand(n(2));
    if (p[0] === "i" && p[1] === "means") return this.meansImage(n(2));
    if (p[0] === "i" && p[1] === "clear") return this.clearBand(n(2));
    if (p[0] === "i" && p[1] === "dw") return this.dwBand(n(2));
    throw new Error(`unknown graph part ${key}`);
  }
  sumRegion(img, reducer = Reducer.sum()) {
    return img.reduceRegion({ reducer, geometry: this.geom, scale: ANALYSIS_SCALE, maxPixels: MAX_PIXELS, tileScale: TILE_SCALE });
  }
  covBands(y) {
    return this.part(`g:cov:${y}`, () => {
      const out = [this.comp(y).select("valid").multiply(this.area).rename(`valid_${y}`)];
      if (sc.eraOf(y) === "modern") for (let q = 1; q <= 4; q++) out.push(this.comp(y).select(`obs_q${q}`).multiply(this.area).rename(`season${q}_${y}`));
      return out;
    });
  }
  componentBands(y) {
    return this.part(`g:cmp:${y}`, () => (sc.eraOf(y) !== "modern" ? [] : [
      this.comp(y).select("forest_c_tree").multiply(this.area).rename(`ctree_${y}`),
      this.comp(y).select("forest_c_ndvi").multiply(this.area).rename(`cndvi_${y}`)]));
  }
  pairBands(a, b, tag) {
    return this.part(`g:pair:${a}:${b}:${tag}`, () => transitionBands(this.comp(a).select("forest"), this.comp(b).select("forest"), this.area, tag));
  }
  forestBand(y) { return this.part(`i:forest:${y}`, () => this.comp(y).select("forest").multiply(this.area).rename(`forest_${y}`)); }
  meansImage(y) {
    return this.part(`i:means:${y}`, () => this.comp(y).select(["ndvi", "nbr"], [`ndvi_${y}`, `nbr_${y}`]).updateMask(this.comp(y).select("valid")));
  }
  clearBand(y) { return this.part(`i:clear:${y}`, () => this.comp(y).select("clear").rename(`clear_${y}`)); }
  dwBand(y) { return this.part(`i:dw:${y}`, () => this.comp(y).select("dw_obs").rename(`dw_${y}`)); }
  covImage(years) { return Image.cat([this.area.rename("aoi"), ...years.flatMap((y) => this.covBands(y))]); }
  medBands(years) {
    return [...years.map((y) => this.clearBand(y)), ...years.filter((y) => sc.eraOf(y) === "modern").map((y) => this.dwBand(y))];
  }
}

/** Request #2 (merged path): coverage + observation medians + forest statistics + transitions + means in one. */
export function mergedRequest(ctx, years, specBands, specMeans) {
  return new Dictionary({
    sums: ctx.sumRegion(Image.cat([ctx.covImage(years), ...specBands])),
    med: ctx.sumRegion(Image.cat(ctx.medBands(years)), Reducer.median()),
    means: ctx.sumRegion(Image.cat(specMeans), Reducer.mean()),
  });
}

/** Memory-limit fallback, coverage stage: one request per entry ("aoi", then each year). */
export function coverageGroups(ctx, years) {
  const groups = [["aoi", ctx.sumRegion(ctx.area.rename("aoi"))]];
  for (const y of years) {
    const medY = [ctx.comp(y).select("clear").rename(`clear_${y}`), ...(sc.eraOf(y) === "modern" ? [ctx.comp(y).select("dw_obs").rename(`dw_${y}`)] : [])];
    groups.push([String(y), new Dictionary({ cov: ctx.sumRegion(Image.cat(ctx.covBands(y))), med: ctx.sumRegion(Image.cat(medY), Reducer.median()) })]);
  }
  return groups;
}

/** Request #3 (merged path): transitions that skip an unusable year. */
export function missingTransitionsRequest(ctx, missing) {
  return ctx.sumRegion(Image.cat(missing.flatMap(([a, b, tag]) => ctx.pairBands(a, b, tag))));
}

/** Memory-limit fallback, statistics stage: one request per analysable year, then the window / history pairs. */
export function statisticsGroups(ctx, rows, window, histPair) {
  const groups = [];
  for (const r of rows) {
    if (!r.passes_quality) continue;
    const y = r.year;
    const sb = [ctx.forestBand(y), ...ctx.componentBands(y)];
    if (r.previous_year !== null) sb.push(...ctx.pairBands(r.previous_year, y, String(y)));
    groups.push([String(y), new Dictionary({ sums: ctx.sumRegion(Image.cat(sb)), means: ctx.sumRegion(ctx.meansImage(y), Reducer.mean()) })]);
  }
  for (const [tag, pr] of [["win", window], ["hist", histPair]]) {
    if (pr) groups.push([tag, new Dictionary({ sums: ctx.sumRegion(Image.cat(ctx.pairBands(pr[0], pr[1], tag))), means: new Dictionary({}) })]);
  }
  return groups;
}

/** Request #4: change mask → vectors → the MAX_EVENTS largest polygons → per-polygon statistics, + candidate count. */
export function eventsRequest(ctx, bYear, cYear, nextYear) {
  const b = ctx.comp(bYear);
  const a = ctx.comp(cYear);
  const change = changeMask(b, a);
  const vectors = change.reduceToVectors({ geometry: ctx.geom, scale: EVENT_SCALE, geometryType: "polygon", eightConnected: true, maxPixels: MAX_PIXELS, tileScale: EVENT_TILE_SCALE });
  const stack = [
    b.select(["ndvi", "nbr", "trees"], ["ndvi_b", "nbr_b", "tree_b"]),
    a.select(["ndvi", "nbr", "trees", "label", "clear"], ["ndvi_a", "nbr_a", "tree_a", "label_a", "clear_a"]),
  ];
  if (nextYear !== null) stack.push(ctx.comp(nextYear).select("forest").Not().rename("persist"));
  const loss = Image.load(HANSEN).select("lossyear");
  stack.push(loss.gt(bYear - 2000).And(loss.lte(Math.min(cYear, HANSEN_LAST_YEAR) - 2000)).rename("ref"));
  const reducer = Reducer.mean().combine(Reducer.mode(), { sharedInputs: true }).combine(Reducer.min(), { sharedInputs: true });
  const ranked = vectors.map((f) => f.set("area_ha", f.geometry().area(10).divide(F(1e4)))).sort("area_ha", false).limit(sc.MAX_EVENTS);
  const fc = Image.cat(stack).reduceRegions({ collection: ranked, reducer, scale: EVENT_SCALE, tileScale: EVENT_TILE_SCALE }).sort("area_ha", false);
  return fc.set("tt_candidates", vectors.size());
}
