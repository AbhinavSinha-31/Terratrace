import { useLulcConfig, useSelectedAoi } from '../../data/queries';
import { MAX_FOREST_CHANGE_AREA_KM2 } from '../../lib/limits';

/**
 * Which analyses the open area's SIZE allows. The forest-change analysis has its own limit (MAX_FOREST_CHANGE_AREA_KM2,
 * shared/limits.json — the same value the backend enforces); the land-cover map has a separate, larger one (backend/config.toml [lulc]
 * max_aoi_km2, 3,000 km²). The forest limit must never hide the land-cover map of an area within its own limit.
 */
export function useAreaLimits() {
  const aoi = useSelectedAoi();
  const cfg = useLulcConfig().data;
  const area = aoi?.area_km2 ?? null;
  const forestMax = MAX_FOREST_CHANGE_AREA_KM2;
  const landCoverMax = cfg?.max_aoi_km2 ?? 3000;
  return {
    area, forestMax, landCoverMax,
    /** Larger than the forest-change limit: no forest-change run is possible. */
    forestTooLarge: area !== null && area > forestMax,
    /** Within the land-cover limit (unknown size → shown; the backend still checks and explains). */
    landCover: area === null || area <= landCoverMax,
  };
}
