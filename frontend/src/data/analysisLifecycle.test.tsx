/**
 * Analysis job lifecycle as the user sees it: the featured card and the open investigation follow the REAL backend
 * job to a terminal state, polling stops there, and an abandoned request leaves its backend job.
 *
 * Regression 2026-12-30 (production, Rondônia): the card read a RUNNING featured summary once and kept "Processing"
 * after the job had finished; a superseded run was never cancelled and kept a backend worker busy.
 * The backend is replaced by spies on the real client object (synthetic shapes only, never shown in the app).
 */
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError, client } from './client';
import type { AnalysisEnvelope, AnalysisJob, FeaturedSummaryItem, StudyArea } from './contracts';
import { FEATURED_SUMMARY_POLL_MS, useStudyCard } from './queries';
import { cancelRunningAnalysis, useAnalysisRunner } from './analysisRunner';
import { featuredWindow } from './studyAreaIndex';
import { openFeatured } from '../features/explore/openFeatured';
import { useUi } from '../state/store';
import offlineRegistry from '../../public/data/featured.json';

const ID = 'rondonia-frontier';
const WIN: [number, number] = [2019, 2025];

const health = { backend: true, analysis: { status: 'ready' }, explainer: { status: 'ready' }, geocoder: { status: 'ready' } };
const item = (status: string, extra: Partial<FeaturedSummaryItem> = {}): FeaturedSummaryItem =>
  ({ id: ID, default_window: WIN, status, reasonCode: null, reason: null, ...extra });

const envelope = (status: string, extra: Partial<AnalysisEnvelope> = {}) => ({
  analysis_id: ID, dataMode: 'LIVE', reason: null, reasonCode: null, aoi: { id: ID, name: 'Rondônia' },
  window: { baseline_year: WIN[0], comparison_year: WIN[1] }, source: {}, analysisStatus: status, ...extra,
}) as unknown as AnalysisEnvelope;
const READY_ENV = envelope('READY', {
  summary: { years: [] }, events: { type: 'FeatureCollection', features: [] }, layers: { overlays: [] },
} as unknown as Partial<AnalysisEnvelope>);

const job = (status: AnalysisJob['status'], stage: string, result: AnalysisEnvelope | null = null, id = 'j1'): AnalysisJob =>
  ({ job_id: id, analysis_id: ID, window: { baseline_year: WIN[0], comparison_year: WIN[1] }, status, stage, elapsed_s: status === 'QUEUED' ? 0 : 3, stages: [], result }) as AnalysisJob;

function Card() {
  const c = useStudyCard(ID);
  return <div data-testid="card">{`${c.status}|${c.detail ?? ''}`}</div>;
}
function Runner() {
  useAnalysisRunner();
  return null;
}
const mount = (ui: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const card = () => screen.getByTestId('card').textContent;
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

let summary: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  useUi.getState().goExplore('intro');
  vi.spyOn(client, 'health').mockResolvedValue(health as never);
  vi.spyOn(client, 'storedAnalysis').mockResolvedValue(null as never);
  vi.spyOn(client, 'analysisHistory').mockRejectedValue(new ApiError('none', 503, 'service_unavailable'));
  summary = vi.spyOn(client, 'featuredSummary').mockResolvedValue({ items: [item('NOT_RUN')] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('featured card (stored summary) follows the backend job to its end', () => {
  it('Processing with the real stage, then READY — and polling stops once nothing is running', async () => {
    summary
      .mockResolvedValueOnce({ items: [item('RUNNING', { job_id: 'j1', stage: 'QUEUED' })] })
      .mockResolvedValueOnce({ items: [item('RUNNING', { job_id: 'j1', stage: 'MEASURING_FOREST_COVER' })] })
      .mockResolvedValue({ items: [item('READY')] });
    mount(<Card />);
    await tick(0);
    const seen = [card()];
    for (let t = 0; t < FEATURED_SUMMARY_POLL_MS * 4; t += 250) {
      await tick(250);
      if (card() !== seen[seen.length - 1]) seen.push(card());
    }
    expect(seen).toEqual(['Processing|Waiting for another analysis to finish', 'Processing|Earth Engine computation', 'Analysis ready|']);
    expect(summary).toHaveBeenCalledTimes(3);
    const calls = summary.mock.calls.length;
    await tick(FEATURED_SUMMARY_POLL_MS * 6);
    expect(summary.mock.calls.length).toBe(calls);
  });

  it('a page loaded while a job runs never sticks on Processing: it recovers when the job ends without a result', async () => {
    // e.g. the job ended in ERROR or was cancelled: nothing is stored, the summary falls back to the stored state.
    summary.mockResolvedValueOnce({ items: [item('RUNNING', { job_id: 'j1', stage: 'DETECTING_CHANGE' })] }).mockResolvedValue({ items: [item('NOT_RUN')] });
    mount(<Card />);
    await tick(0);
    expect(card()).toBe('Processing|Earth Engine computation');
    await tick(FEATURED_SUMMARY_POLL_MS + 100);
    expect(card()).toBe('Not run|click to run the analysis');
  });
});

describe('open investigation: Processing → terminal state', () => {
  const start = async (opts: { strict?: boolean } = {}) => {
    const tree = <><Runner /><Card /></>;
    mount(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
    await tick(0);
    act(() => useUi.getState().openAnalysis(ID, { window: { start: WIN[0], end: WIN[1] }, run: true }));
    await tick(0);
  };

  it('Processing → READY; no poll after the terminal state', async () => {
    vi.spyOn(client, 'createAnalysisJob').mockResolvedValue(job('QUEUED', 'QUEUED'));
    const get = vi.spyOn(client, 'getAnalysisJob')
      .mockResolvedValueOnce(job('PROCESSING', 'MEASURING_FOREST_COVER'))
      .mockResolvedValue(job('READY', 'READY', READY_ENV));
    await start();
    expect(card()).toBe('Processing|Waiting for another analysis to finish');
    await tick(400);
    expect(card()).toBe('Processing|Earth Engine computation');
    await tick(2000);
    expect(card()).toBe('Analysis ready|');
    const polls = get.mock.calls.length;
    await tick(30_000);
    expect(get.mock.calls.length).toBe(polls);
  });

  it('Processing → ERROR shows the failure and its reason', async () => {
    vi.spyOn(client, 'createAnalysisJob').mockResolvedValue(job('PROCESSING', 'DETECTING_CHANGE'));
    vi.spyOn(client, 'getAnalysisJob').mockResolvedValue(job('ERROR', 'ERROR', envelope('ERROR', {
      error: { code: 'analysis_timeout', user_message: 'Earth Engine did not complete the analysis in time (request timed out).', retryable: true },
    } as Partial<AnalysisEnvelope>)));
    await start();
    await tick(2000);
    expect(card()).toBe('Analysis failed|Earth Engine did not complete the analysis in time (request timed out).');
  });

  it('a job that could not start (queue budget) is reported as such, not as a failed computation', async () => {
    vi.spyOn(client, 'createAnalysisJob').mockResolvedValue(job('QUEUED', 'QUEUED'));
    vi.spyOn(client, 'getAnalysisJob').mockResolvedValue(job('UNAVAILABLE', 'UNAVAILABLE', envelope('UNAVAILABLE', {
      error: { code: 'analysis_busy', user_message: 'Other analyses were running and this one could not start in time.', retryable: true },
    } as Partial<AnalysisEnvelope>)));
    await start();
    await tick(400);
    expect(card()).toBe('Unavailable|Other analyses were running and this one could not start in time.');
  });

  it('Processing → CANCELLED: the backend job is cancelled for this request and polling stops', async () => {
    vi.spyOn(client, 'createAnalysisJob').mockResolvedValue(job('PROCESSING', 'MEASURING_FOREST_COVER'));
    const get = vi.spyOn(client, 'getAnalysisJob').mockResolvedValue(job('PROCESSING', 'MEASURING_FOREST_COVER'));
    const cancel = vi.spyOn(client, 'cancelAnalysisJob').mockResolvedValue(job('CANCELLED', 'CANCELLED'));
    await start();
    await tick(2000);
    const rid = useUi.getState().investigation.analysisRequestId;
    await act(() => cancelRunningAnalysis());
    expect(cancel).toHaveBeenCalledWith('j1', rid);
    expect(card()).not.toContain('Processing');
    const polls = get.mock.calls.length;
    await tick(30_000);
    expect(get.mock.calls.length).toBe(polls);
  });

  it('a superseded request leaves its backend job (named by its request id); the new request runs', async () => {
    const create = vi.spyOn(client, 'createAnalysisJob')
      .mockResolvedValueOnce(job('PROCESSING', 'MEASURING_FOREST_COVER', null, 'j1'))
      .mockResolvedValueOnce(job('PROCESSING', 'MEASURING_FOREST_COVER', null, 'j2'));
    vi.spyOn(client, 'getAnalysisJob').mockImplementation(async (id: string) => job('PROCESSING', 'MEASURING_FOREST_COVER', null, id));
    const cancel = vi.spyOn(client, 'cancelAnalysisJob').mockResolvedValue(job('PROCESSING', 'MEASURING_FOREST_COVER'));
    await start();
    const first = useUi.getState().investigation.analysisRequestId;
    act(() => useUi.getState().requestAnalysis());   // e.g. Retry / Run again
    await tick(3000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledWith('j1', first);
    expect(cancel).not.toHaveBeenCalledWith('j2', expect.anything());
  });

  it('one request creates exactly one job, even under StrictMode double effects', async () => {
    const create = vi.spyOn(client, 'createAnalysisJob').mockResolvedValue(job('READY', 'READY', READY_ENV));
    await start({ strict: true });
    await tick(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(card()).toBe('Analysis ready|');
  });

  it('a job lost by a backend restart (404) ends as a failure with a recovery message, not Processing', async () => {
    vi.spyOn(client, 'createAnalysisJob').mockResolvedValue(job('PROCESSING', 'DETECTING_CHANGE'));
    vi.spyOn(client, 'getAnalysisJob').mockRejectedValue(new ApiError('This analysis job is no longer available.', 404, 'not_found'));
    await start();
    await tick(2000);
    expect(card()).toBe('Analysis failed|The analysis was interrupted (the server restarted). Run it again.');
  });
});

describe('featured window: the card shows exactly the years the analysis requests', () => {
  const areas = (offlineRegistry as unknown as { items: StudyArea[] }).items.filter((a) => a.focus !== 'land');

  it.each(areas.map((a) => [a.id, a] as const))('%s', (_id, area) => {
    const shown = featuredWindow(area);
    expect(shown).toEqual(area.measured_default_window!.window);
    openFeatured(area);
    const inv = useUi.getState().investigation;
    expect([inv.baselineYear, inv.comparisonYear]).toEqual(shown);
  });

  it('Rondônia opens 2019–2025 (2018 fails the seasonal-coverage rule), even before availability is re-measured', () => {
    const r = areas.find((a) => a.id === ID)!;
    expect(featuredWindow(r)).toEqual([2019, 2025]);
    expect(r.measured_default_window!.basis).toMatch(/2018.*seasonal coverage/);
  });

  it("the backend's live measurement wins over the recorded one", () => {
    const r = areas.find((a) => a.id === ID)!;
    expect(featuredWindow({ ...r, default_window: [2020, 2025] })).toEqual([2020, 2025]);
  });
});
