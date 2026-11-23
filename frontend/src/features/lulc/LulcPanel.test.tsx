import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { LulcConfig, LulcMap } from '../../data/contracts';

// SYNTHETIC test documents in the backend's shape (never measurements, never served).
const CFG: LulcConfig = {
  classes: [{ code: 0, key: 'water', name: 'Water', color: '#1f5fbf' }, { code: 1, key: 'built', name: 'Built-up', color: '#d6336c' }],
  first_year: 2014, last_year: 2025, reference_year: 2021, max_aoi_km2: 3000, min_aoi_km2: 1, scale_m: 30,
  confidence: { low: 0.5, palette: ['#000', '#fff'] }, agreement_label: 'Agreement with reference maps',
  disclaimer: 'Agreement, not accuracy: …', method_version: 'lulc-1-test',
};
const READY: LulcMap = {
  aoi_id: 'aoi-000000000001', status: 'READY', year: 2025, first_year: 2014, last_year: 2025, agreement_label: CFG.agreement_label,
  disclaimer: CFG.disclaimer, method_version: 'lulc-1-test', classified_km2: 100, mean_confidence: 0.8, low_confidence_share: 0.1,
  classes: [{ ...CFG.classes[0], area_km2: 10, share: 0.1, training_points: 500, low_confidence_share: 0.1, mean_confidence: 0.9 },
            { ...CFG.classes[1], area_km2: 90, share: 0.9, training_points: 500, low_confidence_share: 0.1, mean_confidence: 0.8 }],
  agreement: { status: 'READY', label: 'Agreement with reference maps', overall: 0.82, reference: 'ESA WorldCover v200 (2021)', per_class: [] },
  training: { mode: 'label_transfer', points: 1000, points_per_class: { water: 500, built: 500 } },
  inputs: { landsat_scenes: 30, spacecraft: {}, dynamic_world_images: 50, reference_label_km2: {} },
  layers: [],
};
const state = vi.hoisted(() => ({ map: null as unknown }));
vi.mock('../../data/queries', () => ({
  useLulcConfig: () => ({ data: CFG }),
  useLulc: () => ({ data: state.map }),
  useLulcChange: () => ({ data: undefined, refetch: vi.fn() }),
  useRunLulc: () => vi.fn(),
  useRunLulcChange: () => vi.fn(),
}));
vi.mock('../../components/charts/LulcCharts', () => ({ LulcAreaChart: () => null, LulcChangeChart: () => null }));

const { LulcPanel } = await import('./LulcPanel');
const { useUi } = await import('../../state/store');

afterEach(() => { cleanup(); state.map = null; });

function open(map: LulcMap) {
  state.map = map;
  useUi.setState((s) => ({ investigation: { ...s.investigation, study: { id: map.aoi_id } as never } }));
  return render(<LulcPanel />);
}

describe('LulcPanel', () => {
  it('reports agreement with reference maps and never claims accuracy without independent points', () => {
    open(READY);
    expect(screen.getByTestId('lulc-agreement').textContent).toMatch(/Agreement with reference maps.*82\.0 %/);
    expect(screen.getByTestId('lulc-reliability').textContent).toMatch(/not.*right on the ground/);
    expect(screen.getByTestId('lulc-reliability').textContent).toMatch(/no accuracy is claimed/);
    expect(screen.queryByTestId('lulc-accuracy')).toBeNull();
  });

  it('shows true accuracy only in benchmark mode', () => {
    open({ ...READY, training: { ...READY.training!, mode: 'benchmark' },
      accuracy: { status: 'READY', label: 'Accuracy on independent validation points', points: 200, overall_accuracy: 0.875, kappa: 0.83, per_class: [] } });
    expect(screen.getByTestId('lulc-accuracy').textContent).toMatch(/87\.5 %/);
  });

  it('shows real progress while the map is made, and the reason when it is refused', () => {
    open({ ...READY, status: 'PROCESSING', classes: undefined, progress: { stage: 2, stages: 2, label: 'Training the Random Forest and mapping land cover' } });
    expect(screen.getByTestId('lulc-processing').textContent).toMatch(/Step 2 of 2: Training/);
    cleanup();
    open({ ...READY, status: 'NOT_RUN', classes: undefined, blocked: { reason_code: 'area_too_large', reason: 'This area is 3,500 km²; …', retryable: false } });
    expect(screen.getByTestId('lulc-blocked').textContent).toMatch(/3,500 km²/);
    expect((screen.getByTestId('lulc-run') as HTMLButtonElement).disabled).toBe(true);
  });
});
