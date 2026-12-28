import { useLulc, useLulcChange, useStudyAreas } from '../../data/queries';
import type { StudyArea } from '../../data/contracts';
import { useUi } from '../../state/store';

/** The open area if it is a featured URBAN study ("land" focus, e.g. Gurugram, Noida), else null. Urban studies
 *  share one layout: they open on the land-cover tab, the KPI bar shows land-cover figures, and the forest-change
 *  analysis is a secondary tab with its map layers off by default. */
export function useUrbanStudy(aoiId: string | null | undefined): StudyArea | null {
  const items = useStudyAreas().data?.items;
  const area = aoiId ? items?.find((a) => a.id === aoiId) : undefined;
  return area?.focus === 'land' ? area : null;
}

/** The any-city land-cover layer drawn for an area (the map, the Layers panel and its legend read the same thing):
 *  the view state, the year's map, and the layer (Classes, Confidence or the change between two years) when shown. */
export function useLulcMapLayer(aoiId: string | null | undefined) {
  const lv = useUi((s) => s.lulc);
  const view = aoiId && lv.aoi === aoiId ? lv : null;
  const map = useLulc(view ? aoiId! : null, view?.year ?? null).data;
  const change = useLulcChange(view?.layer === 'change' ? aoiId! : null, view?.from ?? null, view?.to ?? null).data;
  const layer = view?.layer === 'change'
    ? change?.layers?.find((l) => l.id === 'change')
    : view?.layer ? map?.layers?.find((l) => l.id === view.layer) : undefined;
  const label = view?.layer === 'change' ? `${view.from}→${view.to}` : view?.year != null ? String(view.year) : '';
  return { view, map, layer, label };
}
