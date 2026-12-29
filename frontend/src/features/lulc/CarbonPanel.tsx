import { useLulcConfig } from '../../data/queries';
import { CarbonOverTime } from '../quickscan/QuickScanPanel';
import { useAreaLimits } from './limits';

/** Estimated above-ground tree carbon (ESA CCI) of the open area: its own small section beside land cover, with the
 *  same area limit as the land-cover map (one Earth Engine request at 100 m). */
export function CarbonPanel() {
  const limits = useAreaLimits();
  const max = useLulcConfig().data?.max_aoi_km2 ?? limits.landCoverMax;
  return (
    <div className="space-y-1.5" data-testid="carbon-panel">
      <CarbonOverTime />
      <p className="px-1 text-[10.5px] leading-snug text-ink-4" data-testid="carbon-limit">
        Carbon estimates work for areas up to {max.toLocaleString()} km² (ESA CCI biomass, 100 m).
      </p>
    </div>
  );
}
