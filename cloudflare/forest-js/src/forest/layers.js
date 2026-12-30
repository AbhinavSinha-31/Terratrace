// Forest Change map layers — a port of the Python backend's layer rendering (providers/earth_engine/provider.py:
// _render, _build_tile_url, layer_key, ndvi_change; api/routes.py tile route rules). The rendered image is built from the
// SAME composite and change-mask graphs as the analysis (graphs.js), so a layer shows exactly what was measured.
// Verified byte for byte against the Python client's projects.maps.create request body (parity/run_tiles.mjs).
import * as sc from "./science.js";
import { Context, changeMask } from "./graphs.js";
import { encodeExpression } from "../ee/serializer.js";
import { pyDumps } from "../ee/pyjson.js";

export const IMAGERY_VIS_PARAMS = { min: 0, max: 0.3, gamma: 1.2 };
export const FOREST_PALETTE = ["16a36d"];
export const CHANGE_PALETTE = ["d4452f"];
export const NDVI_CHANGE_RANGE = 0.4;
export const NDVI_CHANGE_PALETTE = ["8c510a", "d8b365", "f6e8c3", "f5f5f5", "c7eae5", "5ab4ac", "01665e"];
export const LAYER_KINDS = ["imagery", "forest", "change", "ndvi_change"];
export const TWO_YEAR_KINDS = ["change", "ndvi_change"];
/** Bumped whenever a layer's styling changes, so cached tiles of an older style are never served (tile_cache.py). */
export const TILE_STYLE_VERSION = "s1";
/** Earth Engine map IDs expire; a template older than this is rebuilt from the same inputs (provider.MAPID_TTL_S). */
export const MAPID_TTL_MS = 3 * 3600 * 1000;

/** Comparison − baseline NDVI of two composites; masked wherever either year is unobserved (never filled). */
export const ndviChange = (b, a) => a.select("ndvi").subtract(b.select("ndvi")).rename("d_ndvi");

/** Styled image of one layer kind (`img` = a composite, or the change mask for kind "change"). */
export function render(kind, img) {
  if (kind === "imagery") return img.select(["red", "green", "blue"]).visualize(IMAGERY_VIS_PARAMS);
  if (kind === "forest") return img.select("forest").selfMask().visualize({ palette: FOREST_PALETTE, opacity: 0.85 });
  if (kind === "change") return img.visualize({ palette: CHANGE_PALETTE });
  if (kind === "ndvi_change") return img.visualize({ min: -NDVI_CHANGE_RANGE, max: NDVI_CHANGE_RANGE, palette: NDVI_CHANGE_PALETTE });
  throw new LayerError("unknown_layer", `Unknown layer kind ${JSON.stringify(kind)}.`);
}

export class LayerError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** provider.layer_key: a change layer depends on BOTH years, so its key carries the baseline. */
export const layerName = (kind, baseline) => (TWO_YEAR_KINDS.includes(kind) ? `${kind}:${baseline}` : kind);

/** The rendered layer image for the analysed geometry, rebuilt as _build_tile_url does. */
export function layerImage(geometry, kind, year, baseline = null) {
  if (!LAYER_KINDS.includes(kind)) throw new LayerError("unknown_layer", `Unknown layer kind ${JSON.stringify(kind)}.`);
  const two = TWO_YEAR_KINDS.includes(kind);
  if (two && (baseline === null || baseline === undefined || !(baseline < year))) {
    throw new LayerError("unknown_layer", "A change layer needs a baseline year before its comparison year.");
  }
  const ctx = new Context(geometry);
  if (kind === "change") return render("change", changeMask(ctx.comp(baseline), ctx.comp(year)));
  if (kind === "ndvi_change") return render("ndvi_change", ndviChange(ctx.comp(baseline), ctx.comp(year)));
  return render(kind, ctx.comp(year));
}

/**
 * The exact request body ee.data.getMapId({"image": img}) POSTs to projects.maps.create (fields=name): format and
 * bands unset → fileFormat AUTO_JPEG_PNG, bandIds [], and no visualizationOptions (the image is already visualized).
 */
export function mapRequestWire(geometry, kind, year, baseline = null) {
  return `{"expression": ${pyDumps(encodeExpression(layerImage(geometry, kind, year, baseline)))}, "fileFormat": "AUTO_JPEG_PNG", "bandIds": []}`;
}

/**
 * The tile route's rules (api/routes.py forest tiles): the year (and baseline) must be a candidate year, and before
 * 2016 only imagery is served — the Landsat-era forest measure cannot tell green crops from forest.
 * Returns null when the layer may be served, else {status, code, message}.
 */
export function tileRouteError(kind, year, baseline, today) {
  const latest = Math.min(Number(today.slice(0, 4)) - 1, 2030);
  const years = [...sc.HIST_YEARS];
  for (let y = sc.MODERN_FIRST_YEAR; y <= latest; y++) years.push(y);
  const notFound = { status: 404, code: "not_found", message: "This map layer does not exist for this analysis." };
  if (!LAYER_KINDS.includes(kind)) return notFound;
  if (!years.includes(year) || (baseline !== null && !years.includes(baseline))) return notFound;
  if (kind !== "imagery" && (sc.eraOf(year) === "historical" || (baseline !== null && sc.eraOf(baseline) === "historical"))) {
    return { status: 404, code: "not_found", message: "Forest layers before 2016 are withheld: the Landsat-era forest measure cannot tell green crops from forest." };
  }
  return null;
}

/** tile_cache.cache_key: METHOD_VERSION / style / aid / layer (":" → "-") / year / z / x / y. */
export const tileCacheKey = (layer, aid, year, z, x, y) => `${sc.METHOD_VERSION}/${TILE_STYLE_VERSION}/${aid}/${layer.replace(/:/g, "-")}/${year}/${z}/${x}/${y}`;
