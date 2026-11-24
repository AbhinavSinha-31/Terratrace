import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

// Size limits as the backend serves them: forest change 1,500 km² (/api/health), land cover 3,000 km² (/api/lulc-config).
const state = vi.hoisted(() => ({ area: 2335, analysis: null as unknown }));
vi.mock('../../data/queries', () => ({
  useSelectedAoi: () => ({ id: 'aoi-c465325affc4', name: 'Noida–Ghaziabad', area_km2: state.area }),
  useCurrentAnalysis: () => state.analysis,
  useSelectedEvent: () => null,
  useStudyAreas: () => ({ data: { items: [] } }),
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
  error: { code: 'analysis_too_large', user_message: '…', retryable: false }, aoi: { name: 'Noida–Ghaziabad' } }, refetch: vi.fn() };
const IDLE = { status: 'idle', data: undefined, refetch: vi.fn() };

afterEach(() => { cleanup(); useUi.setState({ tab: 'overview' }); });

const tabs = () => screen.getAllByRole('tab').map((t) => t.getAttribute('data-tab'));

describe('analysis drawer tabs and area limits', () => {
  it('1,500–3,000 km²: Land tab visible and opened, forest change blocked with a short note', async () => {
    state.area = 2335; state.analysis = TOO_LARGE;
    render(<DrawerBody />);
    expect(tabs()).toEqual(['overview', 'land', 'ask']);
    expect(await screen.findByTestId('lulc-panel-stub')).toBeTruthy();          // opens on the Land tab
    expect(screen.getByTestId('carbon-stub')).toBeTruthy();                      // carbon beside it; no quick scan
    expect(screen.getByRole('tab', { name: /Land cover & carbon/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Forest change/ }));
    expect((await screen.findByTestId('forest-too-large')).textContent).toMatch(/Too large for forest change.*2,335 km².*1,500 km²/);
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
});
