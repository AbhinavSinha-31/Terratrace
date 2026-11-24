import { useHealth, useLulcConfig, useSelectedAoi } from '../../data/queries';

/**
 * Which analyses the open area's SIZE allows. The forest-change analysis has its own interactive limit (backend
 * TT_INTERACTIVE_MAX_KM2, 1,500 km²); the land-cover map has a separate, larger one (backend/config.toml [lulc]
 * max_aoi_km2, 3,000 km²). The forest limit must never hide the land-cover map of an area within its own limit.
 */
export function useAreaLimits() {
  const aoi = useSelectedAoi();
  const health = useHealth().data;
  const cfg = useLulcConfig().data;
  const area = aoi?.area_km2 ?? null;
  const forestMax = health?.limits.interactive_max_km2 ?? 1500;
  const landCoverMax = cfg?.max_aoi_km2 ?? 3000;
  return {
    area, forestMax, landCoverMax,
    /** Larger than the forest-change limit: no forest-change run is possible. */
    forestTooLarge: area !== null && area > forestMax,
    /** Within the land-cover limit (unknown size → shown; the backend still checks and explains). */
    landCover: area === null || area <= landCoverMax,
  };
}
