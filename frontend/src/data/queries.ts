import { useEffect, useMemo, useRef } from 'react';
import { skipToken, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, client } from './client';
import type { AnalysisBundle, AnalysisResult, CarbonSeries, ChangeEvent, ExplanationFacts, LulcChange, LulcMap, QuickScan, QuickScanSeason, StudyArea } from './contracts';
import { featuredArea, featuredWindow, rememberStudyAreas } from './studyAreaIndex';
import { selectCandidate, useUi } from '../state/store';
import { pollDelay } from '../lib/poll';
import { fmtKm2 } from '../lib/format';
import { MAX_FOREST_CHANGE_AREA_KM2 } from '../lib/limits';
import { isPublished } from '../lib/published';

/** Backend health: on page load, every 60 s, and when the tab regains focus. Not polled in a hidden tab: every check
 *  keeps the free-tier backend awake, so a forgotten tab would keep it running around the clock. */
export const HEALTH_INTERVAL_MS = 60000;
export const useHealth = () => useQuery({
  queryKey: ['health'], queryFn: () => client.health(), staleTime: HEALTH_INTERVAL_MS - 5000,
  refetchInterval: HEALTH_INTERVAL_MS,
});

/**
 * Regression (2026-10-09): after a backend outage the UI stayed in UI-preview mode until a manual reload — data
 * loaded through the offline fallback (featured list, basemaps) is cached forever and error states (imagery "could
 * not be reached") were never re-requested. When health flips from unreachable to reachable, refetch everything once
 * from the live backend. Nothing is substituted in between: offline states stay explicit until real data arrives.
 */
export function useBackendRecovery(): void {
  const qc = useQueryClient();
  const up = useHealth().data?.backend;
  const prev = useRef(up);
  useEffect(() => {
    if (prev.current === false && up === true) void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'health' });
    prev.current = up;
  }, [up, qc]);
}

/** Quick scan of an area (land cover, surface temperature, biomass carbon from public datasets). Read-only: it polls
 *  while a scan is PROCESSING and never starts one — that is `useRunQuickScan`, behind the "Run quick scan" button. */
export const quickScanKey = (aoi: string | null, year: number | null, season: QuickScanSeason | null) => ['quickscan', aoi, year, season] as const;
export const useQuickScan = (aoi: string | null, year: number | null, season: QuickScanSeason | null) => {
  const backend = useHealth().data?.backend;
  return useQuery({
    queryKey: quickScanKey(aoi, year, season),
    queryFn: aoi && backend !== false ? () => client.quickScan(aoi, year, season) : skipToken,
    staleTime: (q) => (q.state.data?.status === 'READY' ? Infinity : 0),
    // ~2 s backing off to 5 s while the scan runs; stops on any other status (and on unmount, as every query does).
    refetchInterval: (q) => (q.state.data?.status === 'PROCESSING' ? pollDelay(q.state.dataUpdateCount) : false),
    retry: false,
  });
};

export function useRunQuickScan(aoi: string | null, year: number | null, season: QuickScanSeason | null) {
  const qc = useQueryClient();
  return async (): Promise<QuickScan | null> => {
    if (!aoi) return null;
    const doc = await client.runQuickScan(aoi, year, season);
    qc.setQueryData(quickScanKey(aoi, year, season), doc);
    return doc;
  };
}

/** Land-cover method (classes, colours, year range, limits). */
export const useLulcConfig = () => useQuery({ queryKey: ['lulc-config'], queryFn: () => client.lulcConfig(), staleTime: Infinity, retry: 1 });

/** Land-cover map of an area and year. Read-only: polls while PROCESSING; `useRunLulc` starts it. */
export const lulcKey = (aoi: string | null, year: number | null) => ['lulc', aoi, year] as const;
export const useLulc = (aoi: string | null, year: number | null) => {
  const backend = useHealth().data?.backend;
  return useQuery({
    queryKey: lulcKey(aoi, year),
    queryFn: aoi && year && backend !== false ? () => client.lulc(aoi, year) : skipToken,
    staleTime: (q) => (q.state.data?.status === 'READY' ? Infinity : 0),
    refetchInterval: (q) => (q.state.data?.status === 'PROCESSING' ? pollDelay(q.state.dataUpdateCount) : false),
    retry: false,
  });
};

export function useRunLulc() {
  const qc = useQueryClient();
  return async (aoi: string, year: number): Promise<LulcMap> => {
    const doc = await client.lulc(aoi, year, true);
    qc.setQueryData(lulcKey(aoi, year), doc);
    return doc;
  };
}

/** Every offered year of an area's land cover (read-only); refreshed by the panel when a map finishes. */
export const useLulcSeries = (aoi: string | null) =>
  useQuery({ queryKey: ['lulc-series', aoi], queryFn: aoi ? () => client.lulcSeries(aoi) : skipToken, staleTime: 0, retry: false });

export const lulcChangeKey = (aoi: string | null, from: number | null, to: number | null) => ['lulc-change', aoi, from, to] as const;
export const useLulcChange = (aoi: string | null, from: number | null, to: number | null) =>
  useQuery({
    queryKey: lulcChangeKey(aoi, from, to),
    queryFn: aoi && from && to && from < to ? () => client.lulcChange(aoi, from, to) : skipToken,
    staleTime: (q) => (q.state.data?.status === 'READY' ? Infinity : 0),
    refetchInterval: (q) => (q.state.data?.status === 'PROCESSING' ? pollDelay(q.state.dataUpdateCount) : false),
    retry: false,
  });

export function useRunLulcChange() {
  const qc = useQueryClient();
  return async (aoi: string, from: number, to: number): Promise<LulcChange> => {
    const doc = await client.lulcChange(aoi, from, to, true);
    qc.setQueryData(lulcChangeKey(aoi, from, to), doc);
    return doc;
  };
}

/** Change between two stored quick scans (read-only). */
export const useQuickScanCompare = (aoi: string | null, from: number | null, to: number | null, season: QuickScanSeason | null) =>
  useQuery({
    queryKey: ['quickscan-compare', aoi, from, to, season],
    queryFn: aoi && from && to && from < to ? () => client.quickScanCompare(aoi, from, to, season) : skipToken,
    retry: false,
  });

/** Estimated carbon per ESA CCI epoch. Polls (2 s backing off to 5 s) while PROCESSING; `run` starts it. */
export const carbonKey = (aoi: string | null) => ['carbon-series', aoi] as const;
export function useCarbonSeries(aoi: string | null) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: carbonKey(aoi),
    queryFn: aoi ? () => client.carbonSeries(aoi) : skipToken,
    staleTime: (x) => (x.state.data?.status === 'READY' ? Infinity : 0),
    refetchInterval: (x) => (x.state.data?.status === 'PROCESSING' ? pollDelay(x.state.dataUpdateCount) : false),
    retry: false,
  });
  const run = async (): Promise<CarbonSeries | null> => {
    if (!aoi) return null;
    const doc = await client.carbonSeries(aoi, true);
    qc.setQueryData(carbonKey(aoi), doc);
    return doc;
  };
  return { ...q, run };
}

export const useBasemaps = () => useQuery({ queryKey: ['basemaps'], queryFn: () => client.basemaps(), staleTime: Infinity, retry: false });

/** Real imagery for an AOI + year (backend decision). Never an analysis; never triggers one. */
export const useImageryDecision = (aoi: string | null, year: number) =>
  useQuery({
    queryKey: ['imagery', aoi, year], queryFn: aoi ? () => client.imagery(aoi, year) : skipToken, staleTime: 10 * 60_000,
    // Only a 429 (throttled) is retried, exactly once; every other failure is shown as it is.
    retry: (n, e) => n < 1 && e instanceof ApiError && e.status === 429, retryDelay: 1500,
  });

/**
 * The candidate selection (search / drawn / clicked area, no study yet) registered with the backend so its
 * live imagery can load before any analysis. Registration is cheap (validation only) and never analyses.
 */
/** Registration of the current search/drawn selection (same geometry -> same area id; cached). */
export function useCandidateRegistration() {
  const candidate = useUi(selectCandidate);
  const geometry = candidate?.geometry ?? null;
  return useQuery({
    queryKey: ['aoi-register', geometry ? JSON.stringify(geometry.coordinates) : null],
    queryFn: geometry ? () => client.registerAoi(geometry, candidate?.name) : skipToken,
    staleTime: Infinity, retry: false,
  });
}

export function useCandidateAoi(): StudyArea | null {
  const geometry = useUi(selectCandidate)?.geometry ?? null;
  const q = useCandidateRegistration();
  return geometry ? q.data ?? null : null;
}

export type CardStatus = 'Not run' | 'Processing' | 'Analysis ready' | 'Scientific validation required' | 'Analysis failed' | 'Area exceeds limit' | 'Unavailable' | '…';

/**
 * Featured card status, derived from REAL state — never a static label:
 *   1. the live investigation, when this study is the one open (running / its result / its error);
 *   2. otherwise the backend's stored outcome for the default window (/api/analysis-status — read-only).
 */
export function useStudyCardStatus(id: string): CardStatus {
  return useStudyCard(id).status;
}

/** Card status plus a short, factual detail (why validation failed / why unavailable) and the full reason. */
/** While any featured investigation is computing, the summary is re-read this often (read-only, no Earth Engine). */
export const FEATURED_SUMMARY_POLL_MS = 5_000;

/**
 * Stored outcome + headline KPIs of every featured investigation for its DEFAULT window (read-only). Re-read whenever
 * the open investigation's analysis settles, so returning to the cards / overview shows the new state — and polled
 * while any item is RUNNING, so a card never keeps "Processing" after its job has ended (bug 2026-12-30: a card read
 * a RUNNING summary once and showed Processing until the page was reloaded).
 */
export function useFeaturedSummary() {
  const health = useHealth().data;
  const settled = useUi((s) => `${s.investigation.study?.id ?? ''}:${s.investigation.analysisStatus}:${s.investigation.analysisRequestId ?? ''}`);
  return useQuery({
    queryKey: ['featured-summary', settled],
    queryFn: health?.backend === false ? skipToken : () => client.featuredSummary(),
    staleTime: 30_000, retry: false, placeholderData: (prev) => prev,
    refetchInterval: (q) => (q.state.data?.items.some((i) => i.status === 'RUNNING') ? FEATURED_SUMMARY_POLL_MS : false),
  });
}

/** The real stage of a running analysis, in words (QUEUED = waiting for a worker, not computing yet). */
export const runningDetail = (stage: string | null | undefined): string =>
  stage === 'QUEUED' ? 'Waiting for another analysis to finish' : 'Earth Engine computation';

export function useStudyCard(id: string): { status: CardStatus; detail: string | null; reason: string | null } {
  const inv = useUi((s) => s.investigation);
  const health = useHealth().data;
  const summary = useFeaturedSummary();
  const item = summary.data?.items.find((i) => i.id === id);
  const win = item?.default_window ?? featuredWindow(featuredArea(id));
  const isThis = inv.study?.id === id && inv.baselineYear === win[0] && inv.comparisonYear === win[1];
  const stored = { data: item, isError: summary.isError };
  // The card shows the REAL failure category from the backend: an oversized area is a deterministic AOI validation
  // result, never a scientific one; a failed validity check is never shown as "unavailable".
  const fromResult = (s: string | undefined | null, code?: string | null): CardStatus | null =>
    code === 'analysis_too_large' ? 'Area exceeds limit'
      // ERROR = the computation failed (e.g. timed out); UNAVAILABLE = a required service/data is missing. Never merged.
      : s === 'READY' ? 'Analysis ready' : s === 'INVALID_ANALYSIS' ? 'Scientific validation required' : s === 'ERROR' ? 'Analysis failed'
      : s === 'UNAVAILABLE' ? 'Unavailable' : s === 'RUNNING' || s === 'PROCESSING' ? 'Processing' : null;
  // The status already says the area is too large; the detail adds the limit itself — the backend's interactive
  // analysis limit (MAX_FOREST_CHANGE_AREA_KM2, the value the check uses), never the larger selection limit (max_aoi_km2).
  const limitDetail = (max?: number | null) => {
    const limit = max ?? MAX_FOREST_CHANGE_AREA_KM2;
    return limit ? `max ${fmtKm2(limit)} km²` : null;
  };
  const pairs = (ys: number[][] | undefined) => (ys?.length ? `unstable forest mask ${ys.map(([a, b]) => `${a}→${String(b).slice(2)}`).join(', ')}` : null);
  const card = (status: CardStatus, detail: string | null = null, reason: string | null = null) => ({ status, detail, reason });
  if (isThis) {
    const r = inv.analysisResult;
    if (inv.analysisStatus === 'running') return card('Processing', runningDetail(inv.analysisJob?.stage));
    if (inv.analysisStatus === 'complete') {
      const s = fromResult(r?.status, r?.reasonCode) ?? 'Unavailable';
      return card(s, s === 'Scientific validation required' ? pairs(r?.quality?.issues.map((i) => i.years)) : s === 'Area exceeds limit' ? limitDetail() : s === 'Unavailable' || s === 'Analysis failed' ? r?.reason ?? null : null, r?.reason ?? null);
    }
    if (inv.analysisStatus === 'error') {
      // No envelope came back: a service that could not be reached is Unavailable; anything else is a failed analysis.
      const code = inv.analysisError?.code;
      const unreachable = !code || ['earth_engine_unreachable', 'service_unavailable'].includes(code);
      return card(unreachable ? 'Unavailable' : 'Analysis failed', inv.analysisError?.message ?? null, inv.analysisError?.message ?? null);
    }
  }
  if (!health) return card('…');
  if (health.backend === false) return card('Unavailable', 'backend offline');
  const d = stored.data;
  const s = fromResult(d?.status, d?.reasonCode);
  if (s === 'Processing') return card(s, runningDetail(d?.stage));
  if (s) return card(s, s === 'Scientific validation required' ? pairs(d?.issueYears) : s === 'Area exceeds limit' ? limitDetail(d?.maximum_area_km2) : s === 'Unavailable' ? d?.reason ?? null : null, d?.reason ?? null);
  if (d?.status === 'NOT_RUN') return health.analysis.status === 'ready' ? card('Not run', 'click to run the analysis') : card('Unavailable', 'Earth Engine unavailable');
  return card(stored.isError ? 'Unavailable' : '…');
}

/**
 * Reference context (terrain, forest cover) of the open area — shown whatever the analysis status. An UNAVAILABLE
 * context (Earth Engine throttled, …) is re-requested after a minute; it is never filled in.
 */
export const useAreaContext = (aoi: string | null) => {
  const backend = useHealth().data?.backend;
  return useQuery({
    queryKey: ['area-context', aoi],
    queryFn: aoi && backend !== false ? () => client.areaContext(aoi) : skipToken,
    staleTime: (q) => (q.state.data?.status === 'UNAVAILABLE' ? 60_000 : Infinity),
    refetchInterval: (q) => (q.state.data?.status === 'UNAVAILABLE' ? 60_000 : false),
    retry: false,
  });
};

/** Measured per-year availability for the timeline. */
export const useImageryAvailability = (aoi: string | null) =>
  useQuery({ queryKey: ['imagery-availability', aoi], queryFn: aoi ? () => client.imageryAvailability(aoi) : skipToken, staleTime: 10 * 60_000, retry: false });

export const useStudyAreas = () => useQuery({
  queryKey: ['study-areas'],
  // Hidden areas (shared/published.json) are dropped here too, so the offline copy of the registry cannot show them.
  queryFn: async () => { const raw = await client.listStudyAreas(); const d = { ...raw, items: raw.items.filter((a) => isPublished(a.id)) }; rememberStudyAreas(d.items); return d; },
  staleTime: Infinity,
});

type Win = { start: number; end: number };

/** Query key = area + REQUESTED window (the store's canonical window). Custom analyses are seeded here by the analyze flow. */
export const analysisKey = (id: string | null, w: Win) => ['analysis', id, w.start, w.end] as const;

/**
 * The active investigation's analysis — a READ-ONLY view of InvestigationState (state/store.ts).
 * Requests are executed only by the analysis runner (data/analysisRunner.ts); `refetch` issues a
 * new explicit request. The shape mirrors a query result so components stay unchanged.
 */
export function useCurrentAnalysis() {
  const status = useUi((s) => s.investigation.analysisStatus);
  const result = useUi((s) => s.investigation.analysisResult);
  const error = useUi((s) => s.investigation.analysisError);
  return {
    data: result ?? undefined,
    status,
    isLoading: status === 'running',
    isFetching: status === 'running',
    isError: status === 'error',
    error,
    refetch: () => useUi.getState().requestAnalysis(),
  };
}

/** Measured results of the open area — null unless the live analysis is READY. */
export function useCurrentBundle(): AnalysisBundle | null {
  return useUi((s) => s.investigation.analysisResult?.bundle ?? null);
}

/** READY analyses already in the cache (for global hotspots). Never triggers analysis. */
export function useReadyResults(): AnalysisResult[] {
  const areas = useStudyAreas().data?.items ?? [];
  const results = useQueries({
    // Cache-ONLY (skipToken): reads results the user explicitly ran; this can never fetch an analysis.
    queries: areas.map((a) => { const [start, end] = featuredWindow(a); return { queryKey: analysisKey(a.id, { start, end }), queryFn: skipToken, staleTime: Infinity }; }),
  });
  const ready = results.map((r) => r.data as AnalysisResult | undefined).filter((r): r is AnalysisResult => r?.status === 'READY');
  const key = ready.map((r) => r.id).join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ready, [key]);
}

export const useExplanation = (facts: ExplanationFacts | null, enabled: boolean) =>
  useQuery({
    queryKey: ['explanation', facts?.event_id],
    queryFn: () => client.explain(facts!),
    enabled: !!facts && enabled,
    staleTime: Infinity,
    retry: false,
  });

/**
 * The StudyArea of the active investigation: featured list entry, the analysis' own AOI, or — for a custom
 * area opened before any analysis (link / reload) — its registered definition from /api/aoi/{id}.
 */
export function useSelectedAoi(): StudyArea | null {
  const id = useUi((s) => s.investigation.study?.id ?? null);
  const featuredList = useStudyAreas().data;
  const featured = featuredList?.items.find((a) => a.id === id);
  const analysis = useUi((s) => s.investigation.analysisResult);
  const fromResult = analysis && analysis.id === id ? analysis.aoi : null;
  const needDoc = !!id && !!featuredList && !featured && !fromResult;
  const doc = useQuery({ queryKey: ['aoi', id], queryFn: needDoc ? () => client.getAoi(id!) : skipToken, staleTime: Infinity, retry: false });
  return featured ?? fromResult ?? (doc.data && doc.data.id === id ? doc.data : null);
}

/** Events passing the severity/type filters (all years). Empty unless READY. */
export function useFilteredEvents(): ChangeEvent[] {
  const sev = useUi((s) => s.severityFilter);
  const types = useUi((s) => s.typeFilter);
  const bundle = useCurrentBundle();
  return useMemo(
    () => (bundle?.events.features ?? []).filter((f) => sev[f.properties.severity.class] && types[f.properties.change_type] !== false),
    [bundle, sev, types],
  );
}

export function useSelectedEvent(): ChangeEvent | null {
  const id = useUi((s) => s.selectedEventId);
  const bundle = useCurrentBundle();
  return bundle?.events.features.find((f) => f.id === id) ?? null;
}
