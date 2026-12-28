import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MAX_FOREST_CHANGE_AREA_KM2 } from '../../lib/limits';
import { fmtKm2 } from '../../lib/format';

// Size limits: forest change MAX_FOREST_CHANGE_AREA_KM2 (shared/limits.json), land cover 3,000 km² (/api/lulc-config).
const state = vi.hoisted(() => ({ area: 2335, subset: undefined as unknown, analysis: null as unknown, items: [] as { id: string; focus?: 'land' }[] }));
vi.mock('../../data/queries', () => ({
  useSelectedAoi: () => ({ id: 'aoi-0123456789ab', name: 'Large district', area_km2: state.area, analysis_area: state.subset }),
  useCurrentAnalysis: () => state.analysis,
  useSelectedEvent: () => null,
  useStudyAreas: () => ({ data: { items: state.items } }),
  useHealth: () => ({ data: { limits: { max_aoi_km2: 2500, min_aoi_km2: 0.5, interactive_max_km2: 1500 } } }),
  useLulcConfig: () => ({ data: { max_aoi_km2: 3000 } }),
}));
// The panels themselves are tested elsewhere; here only which of them the drawer shows.
vi.mock('../lulc/LulcPanel', () => ({ LulcPanel: () => <div data-testid="lulc-panel-stub" /> }));
vi.mock('../lulc/CarbonPanel', () => ({ CarbonPanel: () => <div data-testid="carbon-stub" /> }));
vi.mock('./AreaContext', () => ({ AreaContextPanel: () => <div data-testid="context-stub" /> }));
vi.mock('../chat/AreaChat', () => ({ AreaChat: () => <div data-testid="chat-stub" /> }));
vi.mock('./Overview', () => ({ Overview: () => <div data-testid="overview-stub" /> }));
vi.mock('./EventList', () => ({ EventList: () => <div data-testid="events-stub" /> }));
vi.mock('./EventInspector', () => ({ EventInspector: () => null }));
vi.mock('./TimeMachine', () => ({ TimeMachine: () => null }));
vi.mock('./MetricsStrip', () => ({ MetricsStrip: () => null, TimeMachineHud: () => null }));
vi.mock('./LayerPanel', () => ({ LayerPanel: () => null }));
vi.mock('./ReportModal', () => ({ ReportModal: () => null }));
vi.mock('../account/SaveScanButton', () => ({ SaveScanButton: () => null }));
vi.mock('../community/compose', () => ({ startDiscussion: vi.fn() }));

const { DrawerBody } = await import('./AnalysisView');
const { useUi } = await import('../../state/store');

// The forest-change analysis of an area above its limit, as the backend answers it.
const TOO_LARGE = { status: 'success', data: { status: 'UNAVAILABLE', bundle: null, reason: 'Analysis area exceeds TerraTrace’s 1,500 km² limit.',
  error: { code: 'analysis_too_large', user_message: '…', retryable: false }, aoi: { name: 'Large district' } }, refetch: vi.fn() };
const IDLE = { status: 'idle', data: undefined, refetch: vi.fn() };

afterEach(() => { cleanup(); useUi.setState({ tab: 'overview' }); state.items = []; state.subset = undefined; });

const tabs = () => screen.getAllByRole('tab').map((t) => t.getAttribute('data-tab'));

describe('analysis drawer tabs and area limits', () => {
  it('featured urban study: land cover first and opened, forest change a secondary tab, forest layers off', async () => {
    state.area = 2335; state.analysis = TOO_LARGE; state.items = [{ id: 'aoi-0123456789ab', focus: 'land' }];
    useUi.setState((s) => ({ layers: { ...s.layers, forest: true, change: true, intensity: true } }));
    render(<DrawerBody />);
    expect(tabs()).toEqual(['land', 'overview', 'ask']);
    expect(screen.getByRole('tab', { name: /Forest change/ })).toBeTruthy();
    expect(await screen.findByTestId('lulc-panel-stub')).toBeTruthy();
    const { forest, change, intensity, ndvi } = useUi.getState().layers;
    expect([forest, change, intensity, ndvi]).toEqual([false, false, false, false]);
  });

  it('featured urban study with a forest result (Gurugram size): same tabs, events inside the forest tab', async () => {
    state.area = 384; state.items = [{ id: 'aoi-0123456789ab', focus: 'land' }];
    state.analysis = { status: 'success', data: { status: 'READY', bundle: { events: { features: [{}] } }, aoi: { name: 'Gurugram' } }, refetch: vi.fn() };
    render(<DrawerBody />);
    expect(tabs()).toEqual(['land', 'overview', 'ask']);                     // no separate Events tab
    fireEvent.click(screen.getByRole('tab', { name: /Forest change/ }));
    expect(await screen.findByTestId('overview-stub')).toBeTruthy();
    expect(screen.getByTestId('events-stub')).toBeTruthy();
  });

  it('1,500–3,000 km²: Land tab visible and opened, forest change blocked with a short note', async () => {
    state.area = 2335; state.analysis = TOO_LARGE;
    render(<DrawerBody />);
    expect(tabs()).toEqual(['overview', 'land', 'ask']);
    expect(await screen.findByTestId('lulc-panel-stub')).toBeTruthy();          // opens on the Land tab
    expect(screen.getByTestId('carbon-stub')).toBeTruthy();                      // carbon beside it; no quick scan
    expect(screen.getByRole('tab', { name: /Land cover & carbon/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Forest change/ }));
    expect((await screen.findByTestId('forest-too-large')).textContent).toMatch(new RegExp(`Too large for forest change.*2,335 km².*${fmtKm2(MAX_FOREST_CHANGE_AREA_KM2)} km²`));
    expect(screen.queryByText(/Run analysis/)).toBeNull();                       // no forest run offered
    fireEvent.click(screen.getByRole('button', { name: /Open land cover/ }));
    expect(await screen.findByTestId('lulc-panel-stub')).toBeTruthy();
  });

  it('within the forest limit: forest change can run and the Land tab is there too', () => {
    state.area = 384; state.analysis = IDLE;
    render(<DrawerBody />);
    expect(tabs()).toEqual(['overview', 'land', 'ask']);
    expect(screen.getByTestId('ready-to-analyze')).toBeTruthy();
    expect(screen.queryByTestId('forest-too-large')).toBeNull();
  });

  it('above the land-cover limit: no Land tab', () => {
    state.area = 3500; state.analysis = TOO_LARGE;
    render(<DrawerBody />);
    expect(tabs()).toEqual(['overview', 'ask']);
    expect(screen.getByTestId('forest-too-large').textContent).not.toMatch(/Land cover works/);
  });
  // Regression (PR #1): featured regions above the limit whose declared analysis_area is within it (Rondônia 1,772.6 →
  // 999.1 km², Similipal 1,822.5 → 997.7 km²) were shown as "Too large" with no Run button whenever no result was stored.
  const SQUARE = { type: 'Polygon', coordinates: [[[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1], [0, 0]]] };
  it.each([['Rondônia', 1772.6, 999.1], ['Similipal', 1822.5, 997.7]])(
    '%s without a stored result: the analysis footprint is within the limit, so the run is offered', (_name, region, footprint) => {
      state.area = region; state.subset = { area_km2: footprint, geometry: SQUARE }; state.analysis = IDLE;
      render(<DrawerBody />);
      expect(tabs()).toEqual(['overview', 'land', 'ask']);
      expect(screen.getByTestId('ready-to-analyze')).toBeTruthy();
      expect(screen.queryByTestId('forest-too-large')).toBeNull();
    });

  it('a declared analysis footprint above the limit is still refused (the subset never bypasses the limit)', () => {
    state.area = 2400; state.subset = { area_km2: 1600.4, geometry: SQUARE }; state.analysis = IDLE;
    render(<DrawerBody />);
    expect(screen.getByTestId('forest-too-large').textContent).toMatch(/1,600 km²/);   // the analysed footprint is what is named
    expect(screen.queryByTestId('ready-to-analyze')).toBeNull();
  });

  it('broken analysis-area metadata falls back to the full region and its limit', () => {
    state.area = 1822.5; state.subset = { area_km2: '997.7' }; state.analysis = IDLE;
    render(<DrawerBody />);
    expect(screen.getByTestId('forest-too-large')).toBeTruthy();
    expect(screen.queryByTestId('ready-to-analyze')).toBeNull();
  });
});
