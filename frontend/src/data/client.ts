/**
 * TERRATRACE data client.
 *
 * Talks to the backend (/api). Scientific results come only from the backend's
 * Earth Engine pipeline. When the backend is unreachable the app runs as a
 * UI PREVIEW: featured AOI definitions (geometry only, public/data/featured.json)
 * and real reference imagery — never metrics, events or narratives.
 */
import type {
  AnalysisEnvelope, AnalysisResult, AreaContext, AoiGeometry, AoiPreview, Basemaps, Explanation, ExplanationFacts,
  AnalysisHistory, AnalysisJob, ChatReply, ChatStage, ChatTurn, FeaturedSummaryItem, ImageryAvailability, ImageryDecision, LayerCatalog, StudyArea, SearchResult, StudyAreaIndex, SystemHealth,
  QuickScan, QuickScanSeason, QuickScanCompare, CarbonSeries, OverlayLayer, LulcConfig, LulcMap, LulcChange, LulcSeries,
} from './contracts';
import { geometryAreaKm2, geometryBbox, geometryCentroid } from '../lib/geo';
import { MAX_FOREST_CHANGE_AREA_KM2 } from '../lib/limits';

// Same-origin "/api" in dev (Vite proxy) and single-port mode; the backend's public URL + "/api" when the frontend is
// hosted separately (e.g. VITE_API_BASE=https://api.example.com/api). A public URL only — never a credential.
// VITE_API_URL = the backend's origin (https://api.example.com; "/api" is appended); VITE_API_BASE = the full API base.
const API = (import.meta.env.VITE_API_BASE || (import.meta.env.VITE_API_URL ? `${import.meta.env.VITE_API_URL.replace(/\/+$/, '')}/api` : '/api')).replace(/\/+$/, '');

/** Resolve a backend-relative path ("/api/tiles/…", as the backend returns tile templates) against the API base. */
export const apiUrl = (path: string) => (path.startsWith('/api/') ? `${API}${path.slice(4)}` : path);
const BASE = import.meta.env.BASE_URL;
const ANALYSIS_TIMEOUT_MS = 200000;

/** Public product language (mirrors backend app/errors.py). Never engineering or setup text. */
export const PUBLIC = {
  unavailable: 'Earth Engine analysis is temporarily unavailable for this investigation. TERRATRACE does not display estimated, simulated, or placeholder measurements.',
  timeout: 'The requested analysis exceeded the available computation window. No forest-change measurements were generated.',
  failed: 'The analysis could not be completed. No forest-change measurements were generated.',
} as const;

export class ApiError extends Error {
  /** The backend's own verdict: false = retrying cannot succeed (e.g. an area outside coverage). */
  constructor(message: string, readonly status?: number, readonly code?: string, readonly retryable?: boolean) {
    super(message);
    this.name = 'ApiError';
  }
  get offline() {
    return this.status === undefined || this.status === 502 && this.code === undefined || this.status === 504;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function request<T>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init?.timeoutMs ?? 20000);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok) {
      let code: string | undefined;
      let retryable: boolean | undefined;
      let message: string = PUBLIC.failed;
      if (type.includes('json')) {
        const body = await res.json().catch(() => null);
        const d = body?.detail;
        // Only the backend's public user_message is ever shown (never raw server text).
        if (d && typeof d === 'object') { code = d.code; message = d.user_message ?? d.message ?? PUBLIC.failed; retryable = typeof d.retryable === 'boolean' ? d.retryable : undefined; }
        else message = PUBLIC.failed;
      }
      throw new ApiError(message, res.status, code, retryable);
    }
    // Vite answers unknown paths with index.html — treat as "backend not running".
    if (type.includes('text/html')) throw new ApiError(PUBLIC.unavailable, undefined, 'service_unavailable');
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if ((err as Error).name === 'AbortError') throw new ApiError(PUBLIC.timeout, 504, 'analysis_timeout');
    throw new ApiError(PUBLIC.unavailable, undefined, 'service_unavailable');
  } finally {
    clearTimeout(timer);
  }
}

/** Proxy errors from the dev server (backend down) look like 500/502 without a JSON body. */
const isOffline = (e: unknown) => e instanceof ApiError && (e.status === undefined || ((e.status === 500 || e.status === 502) && !e.code));

let backend: boolean | null = null;

async function withFallback<T>(live: () => Promise<T>, offline: () => Promise<T>): Promise<T> {
  if (backend === false) return offline();
  try {
    const v = await live();
    backend = true;
    return v;
  } catch (e) {
    if (isOffline(e)) { backend = false; return offline(); }
    throw e;
  }
}

const resolveAsset = (p: string) => (p.startsWith('http') || p.startsWith('/') ? p : `${BASE}${p}`);

/** NDVI change heatmap (comparison − baseline NDVI) of the analysed window, served by /api/tiles/…/ndvi_change. */
export function ndviChangeOverlay(cat: LayerCatalog): OverlayLayer | null {
  const ch = cat.change;
  if (!ch || cat.overlays.some((o) => o.kind === 'ndvi')) return null;
  return {
    kind: 'ndvi', label: `NDVI change ${ch.baseline_year}→${ch.comparison_year}`, source: 'raster-tiles', by_year: {},
    tiles_by_year: { [String(ch.comparison_year)]: [`/api/tiles/${cat.aoi_id}/ndvi_change/${ch.comparison_year}/{z}/{x}/{y}?baseline=${ch.baseline_year}`] },
    legend: { type: 'gradient', title: `NDVI change ${ch.baseline_year}→${ch.comparison_year}`, note: 'shown on the comparison year',
      stops: [[-0.4, '#8c510a'], [-0.2, '#d8b365'], [0, '#f5f5f5'], [0.2, '#5ab4ac'], [0.4, '#01665e']], min_label: '−0.4 (browning)', max_label: '+0.4 (greening)' },
  };
}

function normalizeLayers(cat: LayerCatalog): LayerCatalog {
  const overlays = cat.overlays.map((o) => ({ ...o, by_year: Object.fromEntries(Object.entries(o.by_year).map(([y, p]) => [y, resolveAsset(p)])) }));
  const ndvi = ndviChangeOverlay(cat);
  return { ...cat, overlays: ndvi ? [...overlays, ndvi] : overlays };
}


/** Envelope → UI result. Metrics are only ever taken from a READY envelope. */
export function fromEnvelope(env: AnalysisEnvelope): AnalysisResult {
  const ready = env.analysisStatus === 'READY' && !!env.summary && !!env.events && !!env.layers;
  return {
    id: env.analysis_id,
    status: ready ? 'READY' : env.analysisStatus === 'READY' ? 'ERROR' : env.analysisStatus,
    reason: ready ? null : env.error?.user_message ?? env.reason ?? PUBLIC.failed,
    reasonCode: ready ? null : env.error?.code ?? env.reasonCode ?? 'analysis_failed',
    aoi: env.aoi,
    window: env.window,
    source: env.source,
    error: ready ? null : env.error ?? { code: env.reasonCode ?? 'analysis_failed', user_message: env.reason ?? PUBLIC.failed, retryable: true },
    // Diagnostics are sent only by a DEV_DIAGNOSTICS backend, and shown only in development builds.
    diagnostics: import.meta.env.DEV ? env.diagnostics ?? null : null,
    quality: env.quality ?? null,
    bundle: ready ? { id: env.analysis_id, summary: env.summary!, events: env.events!, layers: normalizeLayers(env.layers!) } : null,
    cautions: ready ? env.cautions ?? [] : [],
  };
}

/** Random per-request id so the UI can poll the real backend stage of its own request. */
export const newRid = () => globalThis.crypto?.randomUUID?.() ?? `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

let featuredCache: StudyAreaIndex | null = null;
const offlineFeatured = async () => (featuredCache ??= await request<StudyAreaIndex>(`${BASE}data/featured.json`));

/** /api/health: 3 tries of up to 35 s each (≈ 1 min 50 s worst case) — enough for a free-tier cold start. */
const HEALTH_TIMEOUT_MS = 35000;
const HEALTH_RETRY_DELAYS_MS = [2000, 5000];

type ChatBody ={ messages: ChatTurn[]; aoi_id?: string; baseline?: number; comparison?: number };
const CHAT_UNAVAILABLE = 'The AI chat is not available right now. Try again later.';

export const client = {
  isBackendUp: () => backend,

  async health(): Promise<SystemHealth> {
    // Several tries, each with a long timeout: a sleeping Render free instance takes about a minute to wake, and its
    // proxy either holds the request or answers 502/503 meanwhile. The result is "offline" only after every try failed.
    const probe = () => request<Omit<SystemHealth, 'backend'>>(`${API}/health`, { timeoutMs: HEALTH_TIMEOUT_MS });
    try {
      let h: Omit<SystemHealth, 'backend'>;
      for (let i = 0; ; i++) {
        try { h = await probe(); break; } catch (e) {
          if (i >= HEALTH_RETRY_DELAYS_MS.length) throw e;
          await sleep(HEALTH_RETRY_DELAYS_MS[i]);
        }
      }
      backend = true;
      return { ...h, backend: true };
    } catch (e) {
      console.warn('TERRATRACE: backend health check failed — UI preview only', e);
      backend = false;
      return {
        backend: false, status: 'degraded', version: '—', engine: 'TERRATRACE ENGINE', dataMode: 'LIVE',
        analysis: { status: 'offline', detail: 'Analysis unavailable' },
        explainer: { status: 'offline', detail: 'Unavailable' },
        geocoder: { status: 'offline', detail: 'Offline gazetteer' },
        limits: { max_aoi_km2: 2500, min_aoi_km2: 0.5, interactive_max_km2: MAX_FOREST_CHANGE_AREA_KM2 },
      };
    }
  },

  /** Featured investigations: AOI definitions only (no results). */
  listStudyAreas(): Promise<StudyAreaIndex> {
    return withFallback(() => request(`${API}/study-areas`), offlineFeatured);
  },

  /** Static base layers (backend-owned URLs). Offline: the backend-generated copy in public/data/basemaps.json. */
  basemaps(): Promise<Basemaps> {
    return withFallback(() => request(`${API}/imagery/basemaps`), () => request(`${BASE}data/basemaps.json`));
  },

  /** Start (or join) an analysis job. Returns immediately; poll getAnalysisJob. */
  async createAnalysisJob(body: { aoi_id?: string; geometry?: AoiGeometry; name?: string; baseline: number; comparison: number }, rid?: string): Promise<AnalysisJob> {
    try {
      const job = await request<AnalysisJob>(`${API}/analysis-jobs${rid ? `?rid=${rid}` : ''}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 20000,
      });
      backend = true;
      return job;
    } catch (e) {
      if (isOffline(e)) { backend = false; throw new ApiError(PUBLIC.unavailable, undefined, 'service_unavailable'); }
      throw e;
    }
  },

  getAnalysisJob(jobId: string): Promise<AnalysisJob> {
    return request<AnalysisJob>(`${API}/analysis-jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 15000 });
  },

  /** With `rid`, only this request leaves the job: a job shared with other requests keeps running for them. */
  cancelAnalysisJob(jobId: string, rid?: string | null): Promise<AnalysisJob> {
    const q = rid ? `?rid=${encodeURIComponent(rid)}` : '';
    return request<AnalysisJob>(`${API}/analysis-jobs/${encodeURIComponent(jobId)}/cancel${q}`, { method: 'POST', timeoutMs: 15000 });
  },

  /** Years outside the analysed window (Time Machine / charts). Never affects the window's result. */
  analysisHistory(id: string, window: { start: number; end: number }): Promise<AnalysisHistory> {
    return request<AnalysisHistory>(`${API}/analysis/${encodeURIComponent(id)}/history?baseline=${window.start}&comparison=${window.end}`, { timeoutMs: ANALYSIS_TIMEOUT_MS });
  },

  /** Stored analysis status (READY / INVALID_ANALYSIS / UNAVAILABLE / RUNNING / NOT_RUN). Read-only: never analyses. */
  analysisStatus(id: string, window: { start: number; end: number }): Promise<{ status: string; reasonCode: string | null; reason: string | null; issueYears?: number[][]; selected_area_km2?: number; maximum_area_km2?: number }> {
    return request(`${API}/analysis-status/${encodeURIComponent(id)}?baseline=${window.start}&comparison=${window.end}`, { timeoutMs: 15000 });
  },

  /** Stored outcome + headline KPIs of every featured investigation (read-only; never starts an analysis). */
  featuredSummary(): Promise<{ items: FeaturedSummaryItem[] }> {
    return request(`${API}/featured/summary`, { timeoutMs: 15000 });
  },

  /** The STORED analysis for an area + window, or null when none is stored (read-only; never computes). */
  async storedAnalysis(id: string, window: { start: number; end: number }): Promise<AnalysisResult | null> {
    try {
      const env = await request<AnalysisEnvelope | { status: 'not_computed' }>(`${API}/analysis-result/${encodeURIComponent(id)}?baseline=${window.start}&comparison=${window.end}`, { timeoutMs: 15000 });
      return 'status' in env && env.status === 'not_computed' ? null : fromEnvelope(env as AnalysisEnvelope);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },

  /** Registers a selected area (no analysis, no Earth Engine) so its live imagery can load before Analyze. */
  registerAoi(geometry: AoiGeometry, name?: string): Promise<StudyArea> {
    return request<StudyArea>(`${API}/aoi`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ geometry, name }), timeoutMs: 15000 });
  },

  /** A registered area's geometry + metadata (no analysis). Needed for custom areas opened by link / reload. */
  /** Reference context of an area (terrain, forest cover) — measured once by the backend, then cached. */
  async areaContext(id: string): Promise<AreaContext> {
    const doc = await request<StudyArea & { context: AreaContext }>(`${API}/aoi/${encodeURIComponent(id)}?include=context`, { timeoutMs: 120000 });
    return doc.context;
  },

  /** Quick scan of an area: the stored scan, PROCESSING, a recent failure or NOT_RUN — never starts Earth Engine work. */
  quickScan(id: string, year: number | null, season: QuickScanSeason | null): Promise<QuickScan> {
    const q = new URLSearchParams({ ...(season ? { season } : {}), ...(year ? { year: String(year) } : {}) });
    return request<QuickScan>(`${API}/quickscan/${encodeURIComponent(id)}?${q}`, { timeoutMs: 15000 });
  },

  /** "Run quick scan": starts the background scan (or joins it) and returns its state at once. */
  runQuickScan(id: string, year: number | null, season: QuickScanSeason | null): Promise<QuickScan> {
    const q = new URLSearchParams({ ...(season ? { season } : {}), ...(year ? { year: String(year) } : {}) });
    return request<QuickScan>(`${API}/quickscan/${encodeURIComponent(id)}?${q}`, { method: 'POST', timeoutMs: 30000 });
  },

  /** Change between two stored quick scans (read-only; NOT_RUN names the years still to scan). */
  quickScanCompare(id: string, from: number, to: number, season: QuickScanSeason | null): Promise<QuickScanCompare> {
    const q = new URLSearchParams({ from: String(from), to: String(to), ...(season ? { season } : {}) });
    return request<QuickScanCompare>(`${API}/quickscan/${encodeURIComponent(id)}/compare?${q}`, { timeoutMs: 15000 });
  },

  /** Land-cover method (classes, years, limits, agreement wording). */
  lulcConfig(): Promise<LulcConfig> {
    return request<LulcConfig>(`${API}/lulc-config`, { timeoutMs: 15000 });
  },

  /** Any-city land-cover map of an area and year — GET never starts Earth Engine work; run = POST (background job). */
  lulc(id: string, year: number, run = false): Promise<LulcMap> {
    return request<LulcMap>(`${API}/lulc/${encodeURIComponent(id)}?year=${year}`, run ? { method: 'POST', timeoutMs: 30000 } : { timeoutMs: 15000 });
  },

  /** Class areas and scene counts of every offered year's stored land-cover map (read-only). */
  lulcSeries(id: string): Promise<LulcSeries> {
    return request<LulcSeries>(`${API}/lulc/${encodeURIComponent(id)}/series`, { timeoutMs: 15000 });
  },

  /** Class transitions between two stored land-cover maps — GET never computes; run = POST. */
  lulcChange(id: string, from: number, to: number, run = false): Promise<LulcChange> {
    return request<LulcChange>(`${API}/lulc/${encodeURIComponent(id)}/change?from=${from}&to=${to}`, run ? { method: 'POST', timeoutMs: 30000 } : { timeoutMs: 15000 });
  },

  /** Estimated carbon per ESA CCI epoch: GET never computes; run = POST (one Earth Engine request). */
  carbonSeries(id: string, run = false): Promise<CarbonSeries> {
    return request<CarbonSeries>(`${API}/carbon/${encodeURIComponent(id)}`, run ? { method: 'POST', timeoutMs: 30000 } : { timeoutMs: 15000 });
  },

  getAoi(id: string): Promise<StudyArea> {
    return request<StudyArea>(`${API}/aoi/${encodeURIComponent(id)}`, { timeoutMs: 15000 });
  },

  /** Real Earth Engine imagery for an AOI and year. Independent of analysis; never constructed here. */
  async imagery(aoi: string, year: number): Promise<ImageryDecision> {
    if (backend === false) throw new ApiError(PUBLIC.unavailable, undefined, 'service_unavailable');
    try {
      return await request<ImageryDecision>(`${API}/imagery?aoi=${encodeURIComponent(aoi)}&year=${year}`, { timeoutMs: ANALYSIS_TIMEOUT_MS });
    } catch (e) {
      // Connection failure (or the dev proxy's code-less 500/502 when the backend is down) = unreachable.
      // Real HTTP errors (404 / 429 / 500 …) keep their status so the UI can say what actually failed.
      if (isOffline(e)) throw new ApiError(PUBLIC.unavailable, undefined, 'service_unavailable');
      throw e;
    }
  },

  /** Measured per-year imagery availability for the timeline (an error when it cannot be measured). */
  async imageryAvailability(aoi: string): Promise<ImageryAvailability> {
    if (backend === false) throw new ApiError(PUBLIC.unavailable, undefined, 'service_unavailable');
    try {
      return await request<ImageryAvailability>(`${API}/imagery/availability?aoi=${encodeURIComponent(aoi)}`, { timeoutMs: ANALYSIS_TIMEOUT_MS });
    } catch (e) {
      if (isOffline(e)) throw new ApiError(PUBLIC.unavailable, undefined, 'service_unavailable');
      throw e;
    }
  },

  async preview(geometry: AoiGeometry): Promise<AoiPreview> {
    const local = (): AoiPreview => ({
      valid: true, area_km2: geometryAreaKm2(geometry), area_ha: geometryAreaKm2(geometry) * 100,
      centroid: geometryCentroid(geometry), bbox: geometryBbox(geometry),
    });
    if (backend === false) return local();
    try {
      return await request<AoiPreview>(`${API}/aoi/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ geometry }), timeoutMs: 15000 });
    } catch (e) {
      if (isOffline(e)) { backend = false; return local(); }
      throw e;
    }
  },

  async search(q: string, featured: StudyAreaIndex | undefined): Promise<{ results: SearchResult[]; notice?: string | null }> {
    const offline = async () => {
      const results: SearchResult[] = [];
      const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/);
      if (m) {
        const lat = Number(m[1]), lon = Number(m[2]);
        if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) results.push({ name: `${lat}, ${lon}`, detail: 'Coordinates', kind: 'coordinates', center: [lon, lat], bbox: [lon - 0.05, lat - 0.05, lon + 0.05, lat + 0.05], source: 'input' });
      }
      const nq = q.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
      for (const a of featured?.items ?? []) {
        const hay = `${a.name} ${a.region} ${a.country ?? ''}`.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
        const short = a.short_name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
        if (hay.includes(nq) || nq.includes(short)) results.push({ name: a.name, detail: `Featured investigation · ${a.region}`, kind: 'featured', center: a.center, bbox: a.bbox, study_area_id: a.id, source: 'TERRATRACE' });
      }
      return { results, notice: 'Search is offline — featured investigations and coordinates only.' };
    };
    return withFallback(() => request(`${API}/search?q=${encodeURIComponent(q)}`, { timeoutMs: 9000 }), offline);
  },

  /** AI chat: answered, declined or withheld by the backend's deterministic checks (the key never leaves the server). */
  async chat(body: ChatBody): Promise<ChatReply> {
    return request<ChatReply>(`${API}/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 75000 });   // backend chat timeout is 60 s
  },

  /**
   * The same answer as chat(), streamed: `onStage` hears "asking" / "fallback" / "checking" while the model works, then
   * the checked reply is returned. No model text arrives before the backend's checks have passed. A backend without
   * the stream route (404/405) is answered by chat() instead.
   */
  async chatStream(body: ChatBody, onStage: (stage: ChatStage) => void): Promise<ChatReply> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);   // up to two model calls (fallback) of 60 s are capped server-side
    try {
      const res = await fetch(`${API}/ask/stream`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(body), signal: ctrl.signal,
      });
      const type = res.headers.get('content-type') ?? '';
      if (res.status === 404 || res.status === 405 || (res.ok && !type.includes('text/event-stream'))) return await client.chat(body);
      if (!res.ok || !res.body) {
        const d = type.includes('json') ? (await res.json().catch(() => null))?.detail : null;
        throw new ApiError(d?.user_message ?? CHAT_UNAVAILABLE, res.status, d?.code, d?.retryable);
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value.replace(/\r\n/g, '\n');   // a proxy may rewrite line endings
        let cut: number;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (!event || data === undefined) continue;
          const d = JSON.parse(data);
          if (event === 'stage') onStage(d.stage as ChatStage);
          else if (event === 'reply') return d as ChatReply;
          else if (event === 'error') throw new ApiError(d.user_message ?? CHAT_UNAVAILABLE, d.status, d.code, d.retryable);
        }
      }
      throw new ApiError(CHAT_UNAVAILABLE, 503, 'chat_unavailable', true);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(CHAT_UNAVAILABLE, undefined, 'chat_unavailable', true);
    } finally {
      clearTimeout(timer);
    }
  },

  /** Explanations exist only for READY live facts, and only server-side. */
  async explain(facts: ExplanationFacts): Promise<Explanation> {
    const withheld = (notice: string): Explanation => ({ text: NO_ANALYSIS_TEXT, source: 'none', facts_used: 0, generated_at: new Date().toISOString(), notice });
    if (facts.data_mode !== 'LIVE' || facts.analysis_status !== 'READY') return withheld('Explanation withheld: no published analysis.');
    if (backend === false) return withheld('Explanations are available only for published analyses.');
    return request<Explanation>(`${API}/explain`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ facts }), timeoutMs: 50000 });
  },
};

export const NO_ANALYSIS_TEXT =
  "I don't have a completed satellite analysis for this area yet. A completed Earth Engine analysis is required before I can interpret any results — I will not describe changes that have not been measured.";
