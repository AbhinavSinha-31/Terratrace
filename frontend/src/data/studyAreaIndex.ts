import type { StudyArea } from './contracts';
import { DEFAULT_ANALYSIS_WINDOW } from '../lib/time';

/** The featured areas last loaded by useStudyAreas, for code outside React (globe marker clicks, search) that needs an
 *  area's focus to open it the way its card does. Filled by the study-areas query; empty until it has loaded. */
let known: StudyArea[] = [];

export const rememberStudyAreas = (items: StudyArea[]) => { known = items; };
export const featuredArea = (id: string): StudyArea | undefined => known.find((a) => a.id === id);

/**
 * The window a featured area's card SHOWS and the analysis it OPENS — one value for both: the backend's default window
 * (live measurement), else the recorded measurement in the registry (offline copy), else the standard window.
 */
export function featuredWindow(area: Pick<StudyArea, 'default_window' | 'measured_default_window'> | undefined): [number, number] {
  return area?.default_window ?? area?.measured_default_window?.window ?? [DEFAULT_ANALYSIS_WINDOW.start, DEFAULT_ANALYSIS_WINDOW.end];
}
