// Port of backend/app/services/science.py (method tt-ee-2.4) — the parts the forest-change analysis uses.
// The Python module is the scientific source of truth: constants, rules, messages and rounding are copied as-is.
import { pyFixed, pyRound, pyPercent, pySigned, pySum, get } from "../py.js";

export const METHOD_VERSION = "tt-ee-2.4";

export const FOREST_TREE_PROB = 0.50;
export const FOREST_NDVI = 0.60;
export const FOREST_NDVI_PERCENTILE = 90;
export const FOREST_TREE_PERCENTILE = 75;
export const LANDSAT_FOREST_NDVI = 0.60;
export const D_NDVI = -0.20;
export const D_NBR = -0.25;
export const D_TREE = -0.30;
export const MIN_CLEAR_OBS = 5;
export const MMU_HA = 2.0;
export const MAX_EVENTS = 60;
export const PERSISTENCE_OK = 0.70;
export const REFERENCE_OK = 0.30;
export const MIN_PIXEL_CLEAR_OBS = 3;
export const MIN_PIXEL_DW_OBS = 3;
export const MIN_YEAR_COVERAGE = 0.80;
export const QUARTERS = ["Jan–Mar", "Apr–Jun", "Jul–Sep", "Oct–Dec"];
export const MAX_ANNUAL_GAIN_FRACTION = 0.05;
export const AREA_TOLERANCE = 0.01;
export const HIST_YEARS = [1984, 1990, 1995, 2000, 2005, 2010, 2015];
export const MODERN_FIRST_YEAR = 2016;
export const PERIODS = [[1984, 1995], [1995, 2005], [2005, 2015]];

export const METHOD = {
  version: METHOD_VERSION,
  eras:
    "Historical (1984–2015): Landsat 5/7/8/9 Collection 2 surface reflectance, multi-year median composites at 30 m — imagery only: "
    + "forest and forest-change figures for these years are withheld, because the only forest measure available (NDVI ≥ 0.60) cannot "
    + "tell green crops or pasture from forest. "
    + "Modern: Sentinel-2 SR Harmonized (catalogue from 2017-03-28) calendar-year composites + Dynamic World V1 annual mean tree probability. "
    + "Forest figures and change are reported for the modern era only.",
  cloud_masking: "Sentinel-2: Cloud Score+ cs_cdf ≥ 0.60 (scenes without Cloud Score+ are excluded). Landsat: QA_PIXEL dilated cloud, cloud and cloud-shadow bits.",
  no_data:
    `A pixel is observed only with ≥ ${MIN_PIXEL_CLEAR_OBS} clear observations`
    + ` (and ≥ ${MIN_PIXEL_DW_OBS} Dynamic World observations in the modern era). Unobserved pixels stay no-data: they are never counted as non-forest, `
    + "and every statistic is computed over observed pixels only. Missing statistics are reported as null, never 0.",
  forest_rule: `Modern: Dynamic World tree probability ≥ ${pyFixed(FOREST_TREE_PROB, 2)} in at least a quarter of the year's observations (per-pixel ${FOREST_TREE_PERCENTILE}th percentile) AND leaf-on NDVI (per-pixel ${FOREST_NDVI_PERCENTILE}th percentile of clear observations) ≥ ${pyFixed(FOREST_NDVI, 2)}. Historical (1984–2015): none — imagery only (the NDVI ≥ ${pyFixed(LANDSAT_FOREST_NDVI, 2)} Landsat proxy cannot tell green crops from forest).`,
  coverage_rule: `A year is analysable only if ≥ ${pyPercent(MIN_YEAR_COVERAGE, 0)} of the AOI is observed; forest % is relative to the observed area.`,
  seasonal_rule:
    `Modern era: a year is analysable only if ≥ ${pyPercent(MIN_YEAR_COVERAGE, 0)} of the AOI has at least one clear Sentinel-2 observation in `
    + "EVERY calendar quarter, because the forest test uses leaf-on (90th-percentile) NDVI over the whole phenological year. "
    + "A year missing a season is reported as insufficient — never composited into a forest measurement.",
  change_rule:
    `forest(t−1) ∧ [ΔNDVI ≤ ${pyFixed(D_NDVI, 2)} ∨ ΔNBR ≤ ${pyFixed(D_NBR, 2)}] ∧ Δtree-probability ≤ ${pyFixed(D_TREE, 2)} ∧ ¬forest(t); `
    + "both composites must pass the coverage rule and each pixel must be observed in both.",
  transition_rule: "Loss and gain between two analysable years of the same era are measured only over pixels observed in both years (compared area).",
  validity_rules:
    "INVALID_ANALYSIS if any area is negative, loss or gain exceeds the compared area, forest % is outside 0–100, cumulative loss exceeds "
    + `initial forest plus gain, or forest gain exceeds ${pyPercent(MAX_ANNUAL_GAIN_FRACTION, 0)} of the compared area per year (unstable forest classification). `
    + "UNAVAILABLE if the baseline or comparison year lacks sufficient clear observations. Values are never clamped.",
  history_rule:
    "1984–2015 (Landsat era) is shown as imagery only: no forest figures, change periods or loss rates are reported for it. "
    + "Forest change and change events are measured only in the modern Sentinel-2 / Dynamic World era.",
  metrics: {
    gross_loss_ha:
      "Gross forest-loss transitions: the sum, over every consecutive pair of analysable years in the window, of the "
      + "area that was forest in the earlier year and non-forest in the later one (pixels observed in both years only). "
      + "A pixel that flips forest → non-forest → forest is counted every time it flips, so gross loss is NOT "
      + "permanent deforestation.",
    gross_gain_ha:
      "Gross forest-gain transitions: the same sum for non-forest → forest. Large gross gain together with large gross "
      + "loss usually means the forest classification is flickering between years, not real regrowth.",
    net_change_ha:
      "Net forest change: forest area in the comparison year minus forest area in the baseline year, measured directly "
      + "between those two composites over the pixels observed in BOTH years (the compared area). Unobserved pixels are "
      + "excluded, never counted as non-forest.",
    event_area_ha:
      "Event area: the total area of the detected change events (polygons ≥ the minimum mapping unit that passed the "
      + "change rule between the baseline and comparison composites). Only the largest events are kept (see event limit).",
  },
  event_limit: `Only the largest ${MAX_EVENTS} change polygons (by area) are measured and returned; events_meta reports whether more were found.`,
  mmu_ha: MMU_HA,
  thresholds: {
    d_ndvi: D_NDVI, d_nbr: D_NBR, d_tree_prob: D_TREE, min_clear_obs: MIN_CLEAR_OBS,
    min_pixel_clear_obs: MIN_PIXEL_CLEAR_OBS, min_pixel_dw_obs: MIN_PIXEL_DW_OBS,
    min_year_coverage: MIN_YEAR_COVERAGE, min_season_coverage: MIN_YEAR_COVERAGE, max_annual_gain_fraction: MAX_ANNUAL_GAIN_FRACTION, area_tolerance: AREA_TOLERANCE,
  },
  severity: "Clearing: 0.5·|ΔNDVI|/0.7 + 0.3·conversion + 0.2·log-area. Fire: USGS dNBR classes (Key & Benson).",
  confidence:
    "Evidence score (not a calibrated probability): NDVI 0.20, NBR 0.20, tree-probability 0.20, "
    + "persistence 0.15, clear observations 0.10, reference agreement 0.15.",
};

export const clamp = (v, lo = 0.0, hi = 1.0) => Math.max(lo, Math.min(hi, v));
export const eraOf = (year) => (year < MODERN_FIRST_YEAR ? "historical" : "modern");
/** [start, end) calendar years of the multi-year Landsat composite for `year`. */
export const landsatWindow = (year) => [year > 1984 ? Math.max(1984, year - 1) : 1984, year + 2];

export function sensorFor(year) {
  const landsat = year < 1999 ? "Landsat 5 TM" : year < 2013 ? "Landsat 5 TM / 7 ETM+" : year < 2021 ? "Landsat 8 OLI" : "Landsat 8 OLI / 9 OLI-2";
  if (eraOf(year) === "historical") {
    const [y0, y1] = landsatWindow(year);
    return { source: "landsat", label: landsat, resolution_m: 30, dw_available: false, forest_method: "landsat_ndvi_proxy", composite: `${y0}–${y1 - 1} Landsat composite` };
  }
  return { source: "sentinel-2", label: `Sentinel-2 MSI (+ ${landsat})`, resolution_m: 10, dw_available: true, forest_method: "dynamic_world", composite: null };
}

export function imageryStatus(clearObs, passes) {
  if (!passes || clearObs === null) return "insufficient";
  return clearObs < 8 ? "cloud_limited" : "good";
}

export function assessYear(year, clearMedian, dwMedian, coverage, seasonal = null, forestAnalysis = false) {
  if (coverage === null) return [false, "Observation coverage could not be measured."];
  if (coverage < MIN_YEAR_COVERAGE) {
    const what = eraOf(year) === "modern" ? "clear Sentinel-2 + Dynamic World" : "clear Landsat";
    return [false, `Insufficient clear observations: only ${pyPercent(coverage, 0)} of the area has ≥ ${MIN_PIXEL_CLEAR_OBS} ${what} observations `
      + `(≥ ${pyPercent(MIN_YEAR_COVERAGE, 0)} required).`];
  }
  if (forestAnalysis && eraOf(year) === "modern") {
    if (seasonal === null || seasonal.length !== 4 || seasonal.some((q) => q === null)) return [false, "Seasonal observation coverage could not be measured."];
    const missing = seasonal.map((q, i) => [QUARTERS[i], q]).filter(([, q]) => q < MIN_YEAR_COVERAGE);
    if (missing.length) {
      const gaps = missing.map(([name, q]) => `${name}: ${pyFixed(q * 100, 1)}% of the area observed`).join(", ");
      return [false, `Incomplete seasonal coverage (${gaps}; ≥ ${pyPercent(MIN_YEAR_COVERAGE, 0)} required in every quarter). `
        + "The leaf-on forest test needs observations from the whole year, so this year cannot be compared."];
    }
  }
  return [true, null];
}

export function severityOf(changeType, dNdvi, dNbr, conversion, areaHa) {
  if (changeType === "fire") {
    const dnbr = -dNbr;
    const score = clamp((dnbr - 0.1) / 0.75);
    const cls = dnbr >= 0.66 ? "critical" : dnbr >= 0.44 ? "high" : dnbr >= 0.27 ? "moderate" : "low";
    const usgs = dnbr >= 0.66 ? "high" : dnbr >= 0.44 ? "moderate-high" : dnbr >= 0.27 ? "moderate-low" : "low";
    return { class: cls, score: pyRound(score, 2), basis: `USGS burn-severity class “${usgs}” (dNBR ${pyFixed(dnbr, 2)})` };
  }
  const score = clamp(
    0.5 * clamp(Math.abs(dNdvi) / 0.7)
    + 0.3 * clamp((conversion - 0.5) / 0.5)
    + 0.2 * clamp(Math.log10(Math.max(areaHa, 1)) / Math.log10(500)),
  );
  const cls = score >= 0.75 ? "critical" : score >= 0.6 ? "high" : score >= 0.45 ? "moderate" : "low";
  return { class: cls, score: pyRound(score, 2), basis: "Composite of NDVI decline, share of forest converted and patch size" };
}

export function evidenceOf(dNdvi, dNbr, dTree, persistence, clearObs, reference) {
  const strength = (v, thr) => clamp(Math.abs(Math.min(v, 0.0)) / (2 * Math.abs(thr)));
  const items = [
    { key: "ndvi", label: "NDVI decline", value: pyRound(dNdvi, 3), threshold: D_NDVI, unit: "Δ index", weight: 0.2, score: strength(dNdvi, D_NDVI), passed: dNdvi <= D_NDVI },
    { key: "nbr", label: "NBR decline", value: pyRound(dNbr, 3), threshold: D_NBR, unit: "Δ index", weight: 0.2, score: strength(dNbr, D_NBR), passed: dNbr <= D_NBR },
    { key: "tree_prob", label: "Tree-probability drop (Dynamic World)", value: pyRound(dTree, 3), threshold: D_TREE, unit: "Δ probability", weight: 0.2, score: strength(dTree, D_TREE), passed: dTree <= D_TREE },
    { key: "persistence", label: "Persists into the following year", value: persistence, threshold: PERSISTENCE_OK, unit: "fraction", weight: 0.15,
      score: persistence === null ? 0.5 : clamp((persistence - 0.4) / 0.5), passed: persistence === null ? null : persistence >= PERSISTENCE_OK },
    { key: "clear_obs", label: "Clear observations (min. per pixel)", value: clearObs, threshold: MIN_CLEAR_OBS, unit: "scenes", weight: 0.1,
      score: clearObs === null ? 0.5 : clamp(clearObs / 12), passed: clearObs === null ? null : clearObs >= MIN_CLEAR_OBS },
    { key: "reference", label: "Overlap with Hansen GFC loss", value: reference, threshold: REFERENCE_OK, unit: "fraction", weight: 0.15,
      score: reference === null ? 0.5 : clamp(reference / 0.6), passed: reference === null ? null : reference >= REFERENCE_OK },
  ];
  const total = pySum(items.map((i) => i.weight * i.score)); // Python sum(): compensated
  const score = Math.min(0.97, total);
  for (const i of items) i.score = pyRound(i.score, 2);
  return { score: pyRound(score, 2), class: score >= 0.8 ? "high" : score >= 0.6 ? "medium" : "low", evidence: items };
}

const sum = pySum; // Python builtin sum() semantics

export function classifyPeriods(years, lastYear) {
  const out = [];
  const byYear = new Map(years.filter((y) => y.passes_quality).map((y) => [y.year, y]));
  for (const [start, end0] of PERIODS) {
    const end = Math.min(end0, lastYear);
    if (!byYear.has(start) || !byYear.has(end) || end <= start || eraOf(start) !== eraOf(end)) continue;
    const inside = years.filter((y) => start < y.year && y.year <= end && y.passes_quality);
    const chainOk = inside.every((y) => y.previous_year !== null && y.loss_ha !== null);
    const linked = inside.length > 0 && inside[0].previous_year === start;
    if (!chainOk || !linked) continue;
    const loss = sum(inside.map((y) => y.loss_ha));
    const gain = sum(inside.map((y) => y.gain_ha));
    const base = byYear.get(start).forest_ha;
    if (!base) continue;
    const rate = loss / (end - start) / base * 100;
    out.push({
      from_year: start, to_year: end,
      loss_ha: pyRound(loss, 1), gain_ha: pyRound(gain, 1), net_change_ha: pyRound(gain - loss, 1),
      rate_pct_per_year: pyRound(rate, 3),
      level: rate >= 0.4 ? "high" : rate >= 0.1 ? "moderate" : "low",
      sensors: "Landsat", label: "Historical Landsat analysis",
    });
  }
  return out;
}

export function kpisFor(years, features, baselineYear, latestYear, pair) {
  const first = years.find((y) => y.year === baselineYear);
  const last = years.find((y) => y.year === latestYear);
  const window = years.filter((y) => baselineYear < y.year && y.year <= latestYear && y.passes_quality && y.loss_ha !== null);
  const confs = features.map((f) => f.properties.confidence.score);
  const net = get(pair, "loss") === null || get(pair, "gain") === null ? null : pair.gain - pair.loss;
  const grossLoss = pyRound(sum(window.map((y) => y.loss_ha)), 1);
  const grossGain = pyRound(sum(window.map((y) => y.gain_ha)), 1);
  return {
    baseline_year: first.year,
    latest_year: last.year,
    forest_baseline_ha: first.forest_ha,
    forest_latest_ha: last.forest_ha,
    compared_ha: get(pair, "compared") === null ? null : pyRound(pair.compared, 1),
    gross_loss_ha: grossLoss,
    gross_gain_ha: grossGain,
    gross_transition_count: window.length,
    net_change_ha: net === null ? null : pyRound(net, 1),
    net_change_pct: net === null || !get(pair, "forest_b") ? null : pyRound(net / pair.forest_b * 100, 2),
    event_area_ha: pyRound(sum(features.map((f) => f.properties.area_ha)), 1),
    total_loss_ha: grossLoss,
    total_gain_ha: grossGain,
    event_count: features.length,
    high_severity_count: features.filter((f) => ["high", "critical"].includes(f.properties.severity.class)).length,
    mean_confidence: confs.length ? pyRound(sum(confs) / confs.length, 2) : null,
  };
}

export function eventsMeta(returned, candidates) {
  const truncated = candidates === null ? null : candidates > MAX_EVENTS;
  return {
    event_limit: MAX_EVENTS,
    events_returned: returned,
    candidate_polygons: candidates,
    events_truncated: truncated,
    note: truncated
      ? `Only the largest ${MAX_EVENTS} detected events are returned; ${candidates} change polygons were found.`
      : truncated === false
        ? `All ${candidates} detected change polygons are returned.`
        : `At most ${MAX_EVENTS} events are kept; whether more were found was not recorded for this stored result.`,
  };
}

export function historyFor(years, pair) {
  const hist = years.filter((y) => y.era === "historical" && y.passes_quality);
  if (hist.length < 2 || !pair || get(pair, "loss") === null) return null;
  const net = pair.gain - pair.loss;
  return {
    first_year: hist[0].year,
    last_year: hist[hist.length - 1].year,
    forest_first_ha: hist[0].forest_ha,
    net_change_ha: pyRound(net, 1),
    net_change_pct: get(pair, "forest_b") ? pyRound(net / pair.forest_b * 100, 2) : null,
    note: "Historical Landsat era only (30 m NDVI forest proxy), measured over pixels observed in both years. "
      + "Not comparable to the modern Dynamic World forest mask, so the two eras are never subtracted.",
  };
}

function issue(rule, years, message, evidence = null) {
  const out = { rule, years, message };
  if (evidence) out.evidence = evidence;
  return out;
}

const COMPONENT_LABELS = { tree_prob: "Dynamic World tree probability ≥ 0.50", leafon_ndvi: "leaf-on NDVI ≥ 0.60" };

export function componentDriver(change) {
  if (!change || get(change, "tree_prob") === null || get(change, "leafon_ndvi") === null) return [null, null];
  const t = change.tree_prob;
  const n = change.leafon_ndvi;
  const facts = `${COMPONENT_LABELS.tree_prob}: ${pySigned(t, 1)} pts; ${COMPONENT_LABELS.leafon_ndvi}: ${pySigned(n, 1)} pts of the observed area`;
  if (Math.abs(t) >= 2 * Math.abs(n)) return ["tree_prob", `The change comes from the Dynamic World tree-probability classification, not from canopy greenness (${facts}).`];
  if (Math.abs(n) >= 2 * Math.abs(t)) return ["leafon_ndvi", `The change comes from leaf-on canopy greenness (NDVI), not from the Dynamic World classification (${facts}).`];
  return ["both", `Both forest-mask components moved (${facts}).`];
}

export function rowIssues(y, aoiHa, firstYear = null) {
  const tol = 1 + AREA_TOLERANCE;
  const issues = [];
  if (!y.passes_quality) return issues;
  const yr = y.year;
  for (const k of ["forest_ha", "loss_ha", "gain_ha", "valid_ha", "compared_ha"]) {
    if (get(y, k) !== null && y[k] < 0) issues.push(issue("negative_area", [yr], `${yr}: a measured area (${k}) is negative.`));
  }
  if (get(y, "forest_pct") !== null && !(0 <= y.forest_pct && y.forest_pct <= 100 * tol)) issues.push(issue("forest_pct_out_of_range", [yr], `${yr}: forest share is outside 0–100 %.`));
  if (get(y, "forest_ha") !== null && y.forest_ha > aoiHa * tol) issues.push(issue("forest_exceeds_area", [yr], `${yr}: forest area exceeds the area of interest.`));
  const prev = get(y, "previous_year");
  if (prev === null || get(y, "loss_ha") === null || (firstYear !== null && prev < firstYear)) return issues;
  const cmpHa = get(y, "compared_ha");
  const limit = cmpHa !== null ? Math.min(aoiHa, cmpHa) * tol : aoiHa * tol;
  if (y.loss_ha > limit) issues.push(issue("loss_exceeds_area", [prev, yr], `${prev}→${yr}: forest loss exceeds the compared area.`));
  if (y.gain_ha > limit) issues.push(issue("gain_exceeds_area", [prev, yr], `${prev}→${yr}: forest gain exceeds the compared area.`));
  if (cmpHa && y.gain_ha / cmpHa / (yr - prev) > MAX_ANNUAL_GAIN_FRACTION) {
    const [driver, detail] = componentDriver(get(y, "forest_components_change_pts"));
    const evidence = {
      measured_pct_per_year: pyRound(100 * y.gain_ha / cmpHa / (yr - prev), 2),
      threshold_pct_per_year: pyRound(100 * MAX_ANNUAL_GAIN_FRACTION, 2),
      gain_ha: pyRound(y.gain_ha, 1), compared_ha: pyRound(cmpHa, 1),
    };
    if (driver) Object.assign(evidence, { driver, component_change_pts: y.forest_components_change_pts });
    issues.push(issue("unstable_forest_mask", [prev, yr],
      `${prev}→${yr}: forest gain of ${pyFixed(evidence.measured_pct_per_year, 1)}% of the compared area per year exceeds the ecologically `
      + `plausible ${pyPercent(MAX_ANNUAL_GAIN_FRACTION, 0)} — the forest classification is unstable here, so loss figures cannot be trusted either.`
      + (detail ? ` ${detail}` : ""),
      evidence));
  }
  return issues;
}

export const inWindow = (iss, window) => window !== null && window[0] <= Math.min(...iss.years) && Math.max(...iss.years) <= window[1];

export const NO_WINDOW_REASON =
  "Insufficient clear observations: fewer than two modern years in the requested window meet the analysis-quality requirements, "
  + "so no change detection is possible.";

export const invalidReason = (issues) =>
  "The computation finished, but its results fail TERRATRACE's scientific validity checks, so they are not shown as findings. "
  + issues.slice(0, 3).map((i) => i.message).join(" ");

export function contextIssues(years, aoiHa, eventWindow) {
  const found = years.flatMap((y) => rowIssues(y, aoiHa));
  return found.filter((i) => !inWindow(i, eventWindow));
}

/** → [status, reasonCode, reason, issues] */
export function evaluate(years, aoiHa, eventWindow, kpis = null) {
  let issues = [];
  if (eventWindow !== null) {
    for (const y of years) if (eventWindow[0] <= y.year && y.year <= eventWindow[1]) issues = issues.concat(rowIssues(y, aoiHa, eventWindow[0]));
  }
  if (kpis && get(kpis, "forest_baseline_ha") !== null) {
    if (kpis.total_loss_ha > (kpis.forest_baseline_ha + kpis.total_gain_ha) + aoiHa * AREA_TOLERANCE) {
      issues.push(issue("cumulative_loss_exceeds_forest", [kpis.baseline_year, kpis.latest_year], "Cumulative forest loss exceeds the initial forest plus all measured gain."));
    }
  }
  if (issues.length) return ["INVALID_ANALYSIS", issues[0].rule, invalidReason(issues), issues];
  if (eventWindow === null) return ["UNAVAILABLE", "insufficient_clear_observations", NO_WINDOW_REASON, issues];
  return ["READY", null, null, issues];
}
