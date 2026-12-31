import type { StudyArea } from '../../data/contracts';
import { featuredArea, featuredWindow } from '../../data/studyAreaIndex';
import { useUi } from '../../state/store';

/** Open a featured area the same way from every entry point (card, Try chip, overview row, globe marker, search):
 *  a forest site opens its stored analysis; an urban one ("land" focus) opens its "Land, heat & carbon" tab, where a
 *  stored land-cover map is drawn with its Classes layer. */
export function openFeatured(area: StudyArea) {
  const land = area.focus === 'land';
  const [start, end] = featuredWindow(area);   // exactly the window the card shows
  useUi.getState().openAnalysis(area.id, { name: area.name, geometry: area.geometry, window: { start, end }, run: !land });
  if (land) useUi.getState().setTab('land');
}

/** By id (globe markers, search results): a known featured area opens as its card does; anything else as before. */
export function openStudyAreaById(id: string, name?: string) {
  const area = featuredArea(id);
  if (area) openFeatured(area);
  else useUi.getState().openAnalysis(id, name ? { name } : undefined);
}
