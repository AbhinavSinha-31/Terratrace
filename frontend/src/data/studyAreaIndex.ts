import type { StudyArea } from './contracts';

/** The featured areas last loaded by useStudyAreas, for code outside React (globe marker clicks, search) that needs an
 *  area's focus to open it the way its card does. Filled by the study-areas query; empty until it has loaded. */
let known: StudyArea[] = [];

export const rememberStudyAreas = (items: StudyArea[]) => { known = items; };
export const featuredArea = (id: string): StudyArea | undefined => known.find((a) => a.id === id);
