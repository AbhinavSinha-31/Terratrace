import type { AoiKpis } from '../../data/contracts';
import { fmtHa, fmtKm2 } from '../../lib/format';

type Kpis = Pick<AoiKpis, 'total_loss_ha' | 'total_gain_ha'>;

/** Caption of the "Forest loss" card: the loss's OWN figures — gross loss in km² and the gross gain beside it.
 *  It used to append the window's NET forest-cover change percentage (shown, signed, on the "Forest cover" card), which
 *  made the loss card repeat the cover card's "+110.46 %" without its sign. Where gains exceed losses (e.g. an urban
 *  fringe whose orchards and irrigated crops are counted as forest) the two gross flows explain the net change. */
export function forestLossCaption(k: Kpis): string {
  const loss = k.total_loss_ha;
  if (loss === null) return 'No measured transitions in this window';
  if (loss <= 0) return 'No forest loss measured';
  const gain = k.total_gain_ha;
  return `${fmtKm2(loss / 100)} km² lost (gross)${gain !== null && gain > 0 ? ` · ${fmtHa(gain)} ha gained` : ''}`;
}

/** Net change of a land-cover class between two years: "+17.9 km² (+10.4 %)". */
export function classChange(from: number | null | undefined, to: number | null | undefined): { km2: number; pct: number | null } | null {
  if (from == null || to == null) return null;
  return { km2: to - from, pct: from > 0 ? (to / from - 1) * 100 : null };
}
