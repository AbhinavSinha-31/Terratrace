import shared from '../../../shared/limits.json';

/**
 * Largest area (km²) of one forest-change analysis (and quick scan). The ONE value lives in the repository's
 * shared/limits.json, which the backend reads too (backend/app/config.py, served as /api/health limits.interactive_max_km2),
 * so the frontend's checks and the backend's refusal can never disagree. Never type the number anywhere else.
 */
export const MAX_FOREST_CHANGE_AREA_KM2: number = shared.MAX_FOREST_CHANGE_AREA_KM2;
