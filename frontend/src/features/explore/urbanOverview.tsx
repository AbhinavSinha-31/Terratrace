import { BookOpenText } from 'lucide-react';
import { useQueries } from '@tanstack/react-query';
import { lulcKey, useLulcConfig, useStudyAreas } from '../../data/queries';
import { client } from '../../data/client';
import type { LulcMap, StudyArea } from '../../data/contracts';
import { sensorNames } from '../../lib/format';
import { Skeleton } from '../../design';
import { CASE_STUDIES, type CaseStudyMeta } from '../casestudy/data';
import { isCaseStudyPublished } from '../../lib/published';
import { useUi } from '../../state/store';
import { openFeatured } from './openFeatured';

/**
 * ONE list of published urban investigations, used by both the "Featured investigations" count and the Global Land
 * Overview → Urban panel, so the two can never disagree: the featured urban ("land" focus) areas of the registry,
 * plus any published case study that has no featured area of its own. Whether an entry has FIGURES is a separate
 * question (its stored land-cover maps), answered per entry — an entry without stored maps is listed without figures.
 */

/** Case studies whose area is published (shared/published.json): a hidden area's case study has no card, even offline. */
export const SHOWN_CASE_STUDIES = CASE_STUDIES.filter((c) => isCaseStudyPublished(c.id));

/** Case studies without a featured area of their own (one that has an area is a link on that area's card instead). */
export const standaloneCaseStudies = (items: StudyArea[], shown: CaseStudyMeta[] = SHOWN_CASE_STUDIES) =>
  shown.filter((c) => !items.some((a) => a.case_study === c.id));

export type UrbanEntry =
  | { kind: 'area'; id: string; name: string; area: StudyArea; caseStudy: string | null }
  | { kind: 'case-study'; id: string; name: string; area: null; caseStudy: string };

export function publishedUrbanEntries(items: StudyArea[], shown: CaseStudyMeta[] = SHOWN_CASE_STUDIES): UrbanEntry[] {
  const areas: UrbanEntry[] = items.filter((a) => a.focus === 'land').map((a) => ({
    kind: 'area', id: a.id, name: a.short_name, area: a,
    caseStudy: a.case_study && shown.some((c) => c.id === a.case_study) ? a.case_study : null,
  }));
  const own: UrbanEntry[] = standaloneCaseStudies(items, shown).map((c) => ({ kind: 'case-study', id: `case-study:${c.id}`, name: c.name, area: null, caseStudy: c.id }));
  return [...areas, ...own];
}

/** Exactly the cards shown under "Featured investigations": the featured areas + the standalone case studies. */
export function featuredCounts(items: StudyArea[], shown: CaseStudyMeta[] = SHOWN_CASE_STUDIES) {
  const urban = publishedUrbanEntries(items, shown).length;
  const forest = items.filter((a) => a.focus !== 'land').length;
  return { total: forest + urban, forest, urban };
}

export function useFeaturedCounts() {
  return featuredCounts(useStudyAreas().data?.items ?? []);
}

/** Built-up area change between two stored land-cover maps — only when BOTH are READY and carry a built-up class. */
export function builtChange(a: LulcMap | undefined, b: LulcMap | undefined): { km2: number; pct: number } | null {
  const built = (m: LulcMap | undefined) => (m?.status === 'READY' ? m.classes?.find((c) => c.key === 'built')?.area_km2 : undefined);
  const [ka, kb] = [built(a), built(b)];
  if (ka == null || kb == null || !(ka > 0)) return null;
  return { km2: kb - ka, pct: (kb / ka - 1) * 100 };
}

/** What the overview can honestly say about an entry's land-cover figures. */
export type UrbanMapState = 'mapped' | 'processing' | 'not-mapped' | 'unavailable' | 'case-study';

export function mapState(entry: UrbanEntry, a: LulcMap | undefined, b: LulcMap | undefined, failed: boolean): UrbanMapState {
  if (entry.kind === 'case-study') return 'case-study';
  if (builtChange(a, b)) return 'mapped';
  if (a?.status === 'PROCESSING' || b?.status === 'PROCESSING') return 'processing';
  if (failed || a?.status === 'UNAVAILABLE' || b?.status === 'UNAVAILABLE') return 'unavailable';
  return 'not-mapped';
}

const STATE_LABEL: Record<Exclude<UrbanMapState, 'mapped'>, string> = {
  'case-study': 'Case study',
  processing: 'Mapping in progress',
  'not-mapped': 'Not mapped yet',
  unavailable: 'Figures unavailable',
};

const signed = (v: number, d = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}`;

/** One published urban entry. `built` is set only from TERRATRACE's own stored maps (never typed in, never estimated). */
export interface UrbanRow {
  id: string; name: string; state: UrbanMapState; mapped: boolean; source: string; period: string | null;
  built: string | null; heat: string | null; caseStudy: string | null; area: StudyArea | null; open(): void;
}

/** Read-only: GETs of stored maps only (the GET never starts Earth Engine work); a research case study's own figure
 *  stays on its case-study page. Heat-island figures are not shown while they are under review ("uhi_withheld"). */
export function useUrbanRows(): { rows: UrbanRow[]; mapped: UrbanRow[]; loading: boolean; years: [number, number] | null; sensors: string; withheld: boolean } {
  const areasQ = useStudyAreas();
  const items = areasQ.data?.items ?? [];
  const entries = publishedUrbanEntries(items);
  const cfgQ = useLulcConfig();
  const cfg = cfgQ.data;
  const years: [number, number] | null = cfg ? [cfg.years[0], cfg.last_year] : null;
  const land = entries.filter((e): e is Extract<UrbanEntry, { kind: 'area' }> => e.kind === 'area');
  const maps = useQueries({
    queries: land.flatMap((e) => (years ?? []).map((y) => ({
      queryKey: lulcKey(e.id, y), queryFn: () => client.lulc(e.id, y), staleTime: 60_000, retry: false,
    }))),
  });
  const sensors = cfg ? sensorNames(cfg.sensors) : '';
  const rows: UrbanRow[] = entries.map((e) => {
    const i = land.indexOf(e as (typeof land)[number]);
    const [qa, qb] = i >= 0 && years ? [maps[2 * i], maps[2 * i + 1]] : [undefined, undefined];
    const failed = e.kind === 'area' && (cfgQ.isError || !!qa?.isError || !!qb?.isError);
    const state = mapState(e, qa?.data, qb?.data, failed);
    const change = builtChange(qa?.data, qb?.data);
    return {
      id: e.id, name: e.name, state, mapped: state === 'mapped', caseStudy: e.caseStudy, area: e.area,
      source: state === 'mapped' ? `Land cover · ${sensors || 'Landsat'}, same method for every city`
        : e.kind === 'case-study' ? 'Research case study · its figures are on its own page'
        : state === 'processing' ? 'Land-cover maps are being computed · no figures yet'
        : state === 'unavailable' ? 'Stored land-cover maps could not be read · no figures shown'
        : 'Featured urban area · land-cover maps not computed yet, so no figures',
      period: state === 'mapped' && years ? `${years[0]}→${years[1]}` : null,
      built: change ? `${signed(change.km2)} km² (${signed(change.pct)} %)` : null,
      heat: null,   // withheld while the weather-normalised multi-period UHI is reviewed; then that method's figure
      open: e.kind === 'area' ? () => openFeatured(e.area) : () => useUi.getState().openCaseStudy(e.caseStudy),
    };
  });
  const loading = areasQ.isLoading || (land.length > 0 && (cfgQ.isLoading || maps.some((q) => q.isLoading)));
  return { rows, mapped: rows.filter((r) => r.mapped), loading, years, sensors, withheld: land.some((e) => e.area.uhi_withheld) };
}

/** The "Urban growth" stat card (tablet/phone strip): the first mapped entry's figure, or an honest count without one. */
export function urbanStripSummary(rows: UrbanRow[]): { value: string | null; sub: string } {
  const mapped = rows.filter((r) => r.mapped);
  const u = mapped[0];
  if (u) {
    return { value: (u.built ?? '').split(' (')[0],
             sub: `${u.name}${u.built?.includes('(') ? ` ${u.built.slice(u.built.indexOf('('))}` : ''} · ${u.period}${rows.length > 1 ? ` · +${rows.length - 1} more` : ''}` };
  }
  if (!rows.length) return { value: null, sub: 'No published urban analyses yet' };
  const busy = rows.some((r) => r.state === 'processing');
  return { value: null, sub: `${rows.length} published · ${busy ? 'land-cover mapping in progress' : 'land-cover figures not mapped yet'}` };
}

export function UrbanOverview() {
  const { rows, loading, years, sensors, withheld } = useUrbanRows();
  if (loading && !rows.some((r) => r.mapped)) return <div className="mt-4 space-y-2" data-testid="overview-urban-loading"><Skeleton className="h-14 rounded-md" /><Skeleton className="h-14 rounded-md" /></div>;
  if (!rows.length) {
    return (
      <div className="mt-4" data-testid="overview-urban-empty">
        <div className="text-[13px] font-medium text-ink-2">No published urban analyses yet</div>
        <div className="mt-1 text-[11.5px] leading-snug text-ink-3">Built-up expansion and heat-island figures appear here once an urban area has been scanned. Nothing is estimated.</div>
      </div>
    );
  }
  const anyMapped = rows.some((r) => r.mapped);
  return (
    <ul className="mt-3 space-y-3" data-testid="overview-urban">
      {rows.map((r) => (
        <li key={r.id} data-testid="overview-urban-row" data-state={r.state}>
          <button onClick={r.open} className="tt-press -mx-1.5 block w-[calc(100%+12px)] rounded-md px-1.5 py-1 text-left hover:bg-hover">
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate text-[13px] font-medium text-ink">{r.name}</span>
              <span className="t-data shrink-0 text-[11.5px] text-ink-3">{r.mapped ? r.period : STATE_LABEL[r.state as Exclude<UrbanMapState, 'mapped'>]}</span>
            </div>
            {r.built && <div className="mt-0.5 flex items-baseline justify-between gap-2"><span className="text-[12px] text-ink-2">Built-up land</span><span className="t-data text-[15px] text-[#f0a35e]" data-testid="overview-urban-built">{r.built}</span></div>}
            {r.heat && <div className="mt-0.5 text-[11.5px] leading-snug text-ink-2">Heat island <span className="t-data text-ink">{r.heat}</span></div>}
            <div className="mt-0.5 text-[11px] text-ink-3">{r.source}</div>
          </button>
          {r.area && r.caseStudy && (
            <button type="button" onClick={() => useUi.getState().openCaseStudy(r.caseStudy!)} data-testid="overview-urban-case-study"
              className="tt-press mt-0.5 inline-flex items-center gap-1 rounded text-[11.5px] font-medium text-accent hover:underline">
              <BookOpenText size={12} />Read the case study
            </button>
          )}
        </li>
      ))}
      <li className="text-[11px] leading-snug text-ink-3" data-testid="overview-urban-note">
        {anyMapped
          ? <>TERRATRACE&apos;s own land-cover maps · {sensors} only, {years ? `${years[0]} and ${years[1]}` : 'the same years'}, the same method for every city</>
          : <>Built-up change is shown only from TERRATRACE&apos;s own stored land-cover maps{years ? ` (${years[0]} and ${years[1]})` : ''}. Nothing is estimated.</>}
        {withheld && ' · heat-island figures withheld while a weather-normalised method is reviewed'}
      </li>
    </ul>
  );
}

/** The published-investigation count (the cards below): forest sites and urban entries, from the same list as the overview. */
export function FeaturedCount({ className = '' }: { className?: string }) {
  const { total, forest, urban } = useFeaturedCounts();
  if (!total) return null;
  return <span className={`t-data text-[12px] text-ink-3 ${className}`} data-testid="overview-featured-count">{total} published · {forest} forest · {urban} urban</span>;
}
