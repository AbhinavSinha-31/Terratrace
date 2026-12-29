import type { StudyArea } from '../../data/contracts';
import { useLulcConfig, useSelectedAoi } from '../../data/queries';
import { MAX_FOREST_CHANGE_AREA_KM2 } from '../../lib/limits';

type AreaFields = Pick<StudyArea, 'area_km2' | 'analysis_area'>;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Is the area's declared `analysis_area` usable? The same rule as the backend's valid_analysis_subset
 * (backend/app/services/analysis.py): a polygon geometry and a finite, positive area no larger than the region.
 * Anything else is ignored, so the FULL region is limit-checked — broken metadata never lets an oversized area through.
 */
export function validAnalysisSubset(aoi: AreaFields | null | undefined): boolean {
  const sub = aoi?.analysis_area as unknown;
  if (!sub || typeof sub !== 'object') return false;
  const { geometry, area_km2 } = sub as { geometry?: unknown; area_km2?: unknown };
  const g = geometry as { type?: unknown; coordinates?: unknown } | null | undefined;
  if (!g || typeof g !== 'object' || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return false;
  if (!Array.isArray(g.coordinates) || g.coordinates.length === 0) return false;
  if (!isNum(area_km2) || area_km2 <= 0) return false;
  return !(isNum(aoi?.area_km2) && area_km2 > aoi.area_km2);
}

/**
 * The area (km²) that is actually analysed, as the backend's analysis_target() decides it: a featured region's valid
 * `analysis_area`, otherwise the area itself. null = unknown (the backend then decides and explains).
 */
export function analysedAreaKm2(aoi: AreaFields | null | undefined): number | null {
  if (!aoi) return null;
  if (validAnalysisSubset(aoi)) return aoi.analysis_area!.area_km2;
  return isNum(aoi.area_km2) ? aoi.area_km2 : null;
}

/** Larger than the forest-change limit — the backend's _area_limit() refuses exactly these. */
export const forestTooLarge = (aoi: AreaFields | null | undefined, max: number = MAX_FOREST_CHANGE_AREA_KM2): boolean => {
  const a = analysedAreaKm2(aoi);
  return a !== null && a > max;
};

/**
 * Which analyses the open area's SIZE allows. The forest-change analysis has its own limit (MAX_FOREST_CHANGE_AREA_KM2,
 * shared/limits.json — the same value the backend enforces); the land-cover map has a separate, larger one (backend/config.toml [lulc]
 * max_aoi_km2, 3,000 km²). The forest limit must never hide the land-cover map of an area within its own limit.
 *
 * Both limits apply to the ANALYSED footprint (a featured region's declared analysis_area, else the area itself), as the
 * backend checks them — never to the full administrative region around a subset.
 */
export function useAreaLimits() {
  const aoi = useSelectedAoi();
  const cfg = useLulcConfig().data;
  const area = analysedAreaKm2(aoi);
  const forestMax = MAX_FOREST_CHANGE_AREA_KM2;
  const landCoverMax = cfg?.max_aoi_km2 ?? 3000;
  return {
    /** The analysed footprint (km²); `regionArea` is the full region shown for context. */
    area, regionArea: aoi?.area_km2 ?? null, forestMax, landCoverMax,
    /** Larger than the forest-change limit: no forest-change run is possible. */
    forestTooLarge: forestTooLarge(aoi, forestMax),
    /** Within the land-cover limit (unknown size → shown; the backend still checks and explains). */
    landCover: area === null || area <= landCoverMax,
  };
}
