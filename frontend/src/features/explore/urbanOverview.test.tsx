import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LulcMap, StudyArea } from '../../data/contracts';
import type { CaseStudyMeta } from '../casestudy/data';

/**
 * The "Featured investigations" count and the Global Land Overview → Urban panel come from ONE list of published urban
 * entries, so they cannot contradict each other; figures are shown only from stored READY land-cover maps.
 */

const state = vi.hoisted(() => ({
  items: [] as unknown[],
  areasLoading: false,
  cfg: { years: [2014, 2016, 2025], last_year: 2025, sensors: ['LC08'] } as unknown,
  maps: {} as Record<string, unknown>,
  lulcCalls: [] as unknown[][],
}));

vi.mock('../../data/queries', () => ({
  useStudyAreas: () => ({ data: state.areasLoading ? undefined : { items: state.items }, isLoading: state.areasLoading, isError: false }),
  useLulcConfig: () => ({ data: state.cfg, isLoading: false, isError: false }),
  lulcKey: (aoi: string | null, year: number | null) => ['lulc', aoi, year] as const,
}));
vi.mock('../../data/client', () => ({
  client: {
    lulc: (...args: unknown[]) => {
      state.lulcCalls.push(args);
      const [id, year] = args as [string, number];
      return Promise.resolve(state.maps[`${id}:${year}`] ?? { aoi_id: id, year, status: 'NOT_RUN' });
    },
  },
}));

const area = (id: string, over: Partial<StudyArea> = {}) =>
  ({ id, short_name: id, name: id, region: 'R', country: 'IN', biome: null, description: '', tags: [], ...over }) as StudyArea;

/** The production registry on 2027-01-02: four forest sites, two urban areas (Noida with its research case study). */
const PRODUCTION = () => [
  area('silent-valley'), area('hasdeo-arand'), area('similipal'), area('rondonia'),
  area('gurugram-urban', { short_name: 'Gurugram', focus: 'land' }),
  area('noida-urban', { short_name: 'Noida', focus: 'land', case_study: 'noida' }),
];

const ready = (id: string, year: number, builtKm2: number) =>
  ({ aoi_id: id, year, status: 'READY', classes: [{ key: 'built', area_km2: builtKm2 }] }) as unknown as LulcMap;

const mod = await import('./urbanOverview');
const { useUi } = await import('../../state/store');

const wrap = (ui: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

const renderBoth = async () => {
  wrap(<><mod.FeaturedCount /><mod.UrbanOverview /></>);
  await waitFor(() => expect(screen.queryByTestId('overview-urban-loading')).toBeNull());
};
const countText = () => screen.queryByTestId('overview-featured-count')?.textContent ?? '';
const urbanCount = () => Number(/(\d+) urban/.exec(countText())?.[1] ?? 0);

beforeEach(() => {
  state.items = PRODUCTION();
  state.areasLoading = false;
  state.maps = {};
  state.lulcCalls = [];
});
afterEach(() => { cleanup(); useUi.setState({ caseStudy: null }); });

describe('one list for the count and the overview', () => {
  it('production registry: 6 published · 4 forest · 2 urban, and the overview lists those two urban entries', async () => {
    await renderBoth();
    expect(countText()).toBe('6 published · 4 forest · 2 urban');
    expect(screen.queryByTestId('overview-urban-empty')).toBeNull();
    const rows = screen.getAllByTestId('overview-urban-row');
    expect(rows).toHaveLength(urbanCount());
    expect(rows.map((r) => within(r).getAllByRole('button')[0].textContent)).toEqual([
      expect.stringContaining('Gurugram'), expect.stringContaining('Noida'),
    ]);
  });

  it.each([
    ['forest only', [area('f1'), area('f2')], [] as string[]],
    ['urban areas only', [area('u1', { focus: 'land' }), area('u2', { focus: 'land' })], []],
    ['mixed, case study on its area', PRODUCTION(), []],
    ['a published case study without its own area', [area('f1')], ['noida']],
    ['both kinds of urban entry', [area('f1'), area('u1', { focus: 'land' })], ['noida']],
  ])('%s: the urban count always equals the number of overview entries', (_label, items, standalone) => {
    const shown = standalone.map((id) => ({ id, name: id, country: '', region: '', subtitle: '' }) as CaseStudyMeta);
    const counts = mod.featuredCounts(items, shown);
    expect(counts.urban).toBe(mod.publishedUrbanEntries(items, shown).length);
    expect(counts.total).toBe(counts.forest + counts.urban);
  });
});

describe('no fabricated figures', () => {
  it('stored maps NOT_RUN: entries are listed without any figure and say they are not mapped', async () => {
    await renderBoth();
    const panel = screen.getByTestId('overview-urban');
    expect(screen.queryAllByTestId('overview-urban-built')).toHaveLength(0);
    expect(panel.textContent).not.toMatch(/km²|%/);
    expect(screen.getAllByTestId('overview-urban-row').map((r) => r.getAttribute('data-state'))).toEqual(['not-mapped', 'not-mapped']);
    expect(panel.textContent).toContain('Not mapped yet');
    expect(panel.textContent).toContain('Nothing is estimated');
  });

  it('only read-only GETs of the stored maps are made (never a POST that would compute one)', async () => {
    await renderBoth();
    await waitFor(() => expect(state.lulcCalls).toHaveLength(4));
    for (const call of state.lulcCalls) expect(call).toHaveLength(2);   // client.lulc(id, year) — run defaults to false (GET)
    expect(state.lulcCalls.map(([id, y]) => `${id}:${y}`).sort()).toEqual(['gurugram-urban:2014', 'gurugram-urban:2025', 'noida-urban:2014', 'noida-urban:2025']);
  });

  it('both stored maps READY: the built-up change is computed from them', async () => {
    state.maps = { 'gurugram-urban:2014': ready('gurugram-urban', 2014, 100), 'gurugram-urban:2025': ready('gurugram-urban', 2025, 125) };
    await renderBoth();
    await waitFor(() => expect(screen.getAllByTestId('overview-urban-built')).toHaveLength(1));
    expect(screen.getByTestId('overview-urban-built').textContent).toBe('+25.0 km² (+25.0 %)');
    expect(screen.getAllByTestId('overview-urban-row').map((r) => r.getAttribute('data-state'))).toEqual(['mapped', 'not-mapped']);
    expect(screen.getAllByTestId('overview-urban-row')).toHaveLength(urbanCount());
  });

  it('only one of the two years stored: no figure', async () => {
    state.maps = { 'gurugram-urban:2025': ready('gurugram-urban', 2025, 125) };
    await renderBoth();
    expect(screen.queryAllByTestId('overview-urban-built')).toHaveLength(0);
  });

  it('the strip card shows a count without a figure when nothing is mapped, and the figure when it is', () => {
    const row = (over: Partial<import('./urbanOverview').UrbanRow>): import('./urbanOverview').UrbanRow =>
      ({ id: 'x', name: 'X', state: 'not-mapped', mapped: false, source: '', period: null, built: null, heat: null, caseStudy: null, area: null, open() {}, ...over });
    expect(mod.urbanStripSummary([])).toEqual({ value: null, sub: 'No published urban analyses yet' });
    expect(mod.urbanStripSummary([row({}), row({ id: 'y' })])).toEqual({ value: null, sub: '2 published · land-cover figures not mapped yet' });
    expect(mod.urbanStripSummary([row({ state: 'mapped', mapped: true, built: '+25.0 km² (+25.0 %)', period: '2014→2025' }), row({ id: 'y' })]))
      .toEqual({ value: '+25.0 km²', sub: 'X (+25.0 %) · 2014→2025 · +1 more' });
  });
});

describe('case studies and the empty state', () => {
  it("Noida's row links to its published case study; Gurugram (no case study) has no link", async () => {
    await renderBoth();
    const [gurugram, noida] = screen.getAllByTestId('overview-urban-row');
    expect(within(gurugram).queryByTestId('overview-urban-case-study')).toBeNull();
    fireEvent.click(within(noida).getByTestId('overview-urban-case-study'));
    expect(useUi.getState().caseStudy).toBe('noida');
  });

  it('a published case study without a featured area is an entry that opens the case study', async () => {
    state.items = [area('silent-valley')];
    await renderBoth();
    expect(countText()).toBe('2 published · 1 forest · 1 urban');
    const rows = screen.getAllByTestId('overview-urban-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute('data-state')).toBe('case-study');
    fireEvent.click(within(rows[0]).getAllByRole('button')[0]);
    expect(useUi.getState().caseStudy).toBe('noida');
  });

  it('while the registry loads, neither an empty state nor a count is shown', () => {
    state.areasLoading = true;
    wrap(<><mod.FeaturedCount /><mod.UrbanOverview /></>);
    expect(screen.getByTestId('overview-urban-loading')).toBeTruthy();
    expect(screen.queryByTestId('overview-urban-empty')).toBeNull();
  });
});

describe('genuinely no published urban records', () => {
  it('keeps the honest empty state, and the count says 0 urban', async () => {
    vi.resetModules();
    vi.doMock('../../lib/published', () => ({ isCaseStudyPublished: () => false, isPublished: () => true }));
    const fresh = await import('./urbanOverview');
    state.items = [area('silent-valley'), area('similipal')];
    wrap(<><fresh.FeaturedCount /><fresh.UrbanOverview /></>);
    expect(screen.getByTestId('overview-featured-count').textContent).toBe('2 published · 2 forest · 0 urban');
    expect(screen.getByTestId('overview-urban-empty').textContent).toContain('No published urban analyses yet');
    expect(screen.queryAllByTestId('overview-urban-row')).toHaveLength(0);
    vi.doUnmock('../../lib/published');
  });
});
