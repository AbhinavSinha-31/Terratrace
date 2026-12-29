import shared from '../../../shared/published.json';
import { caseStudyMeta } from '../features/casestudy/data';

/**
 * Whether a featured area is shown on the site: one flag per area in the repository's shared/published.json, the
 * file the backend (app/providers/registry.py) and the production build (vite.config.ts) read too. A hidden area has
 * no card, no search result and no live map; its routes show "Analysis under review". An area not listed is published.
 */
const flags: Record<string, boolean> = shared.areas;

export const isPublished = (areaId: string | null | undefined): boolean => !areaId || flags[areaId] !== false;

/** A case study is shown only when its featured area is published. */
export const isCaseStudyPublished = (id: string | null | undefined): boolean => isPublished(caseStudyMeta(id ?? '')?.areaId);
