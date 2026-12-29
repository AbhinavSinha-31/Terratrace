import type { ReactNode } from 'react';
import { AlertTriangle, ArrowLeft, Building2, Map as MapIcon, MessageSquarePlus, PencilLine, ShieldCheck, X } from 'lucide-react';
import { Badge, Button, IconButton } from '../../design';
import { startDiscussion } from '../community/compose';
import { fmtDelta } from '../../lib/format';
import { useStudyAreas } from '../../data/queries';
import { useUi } from '../../state/store';
import { openFeatured } from '../explore/openFeatured';
import { TierBadge } from '../shell/TierBadge';
import { caseStudyMeta, yearSpan, type LandCoverCaseStudyDoc } from './data';

/**
 * A featured city's own case study: its stored any-city land-cover maps (computed for this area alone), as exported by
 * backend/scripts/export_city_case_studies.py. Every figure is read from the file; nothing is computed or estimated here.
 */
const nf1 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const km2 = (v: number) => nf1.format(v);
const pct = (v: number) => `${(v * 100).toFixed(1)}`;

const th = 'border-b border-line px-2 py-1.5 text-left font-medium text-ink-3';
const thr = `${th} text-right`;
const td = 'border-b border-line/60 px-2 py-1.5 text-ink-2';
const tdr = `${td} t-data text-right text-ink`;

function Section({ id, title, kicker, children }: { id: string; title: string; kicker?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="scroll-mt-20">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={id} className="t-h2 text-ink">{title}</h2>
        {kicker && <p className="text-[12px] text-ink-3">{kicker}</p>}
      </div>
      {children}
    </section>
  );
}

function Table({ children, minWidth = 520 }: { children: ReactNode; minWidth?: number }) {
  return (
    <div className="no-scrollbar -mx-1 overflow-x-auto px-1" tabIndex={0} role="region" aria-label="Table (scrolls sideways)">
      <table className="w-full border-collapse text-[12.5px]" style={{ minWidth }}>{children}</table>
    </div>
  );
}

function OpenLiveMap({ d }: { d: LandCoverCaseStudyDoc }) {
  const area = useStudyAreas().data?.items.find((a) => a.id === d.area_id);
  if (!area) return null;
  return (
    <Button size="sm" variant="secondary" icon={<MapIcon size={14} />} data-testid="case-study-open-map"
      onClick={() => { useUi.getState().closeCaseStudy(); openFeatured(area); }}>
      Open the live map
    </Button>
  );
}

function Header({ d, onClose }: { d: LandCoverCaseStudyDoc; onClose(): void }) {
  const meta = caseStudyMeta(d.id);
  const name = meta?.name ?? d.study.short_name;
  return (
    <header className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <button onClick={onClose} className="tt-press flex items-center gap-1.5 text-[12.5px] text-ink-3 hover:text-ink"><ArrowLeft size={15} /> Back</button>
        <IconButton label="Close case study" onClick={onClose}><X size={17} /></IconButton>
      </div>
      <div className="flex flex-wrap gap-2">
        <TierBadge tier="urban" />
        <Badge tone="accent" icon={<Building2 size={11} />}>{d.study.sensors} {yearSpan(d.study.years)}</Badge>
        {d.draft && <Badge tone="warn" icon={<PencilLine size={11} />}>Draft text · not yet reviewed</Badge>}
      </div>
      <div>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h1 id="case-study-title" className="t-h1 text-ink">{name}</h1>
          <div className="flex flex-wrap gap-2">
            <OpenLiveMap d={d} />
            <Button size="sm" variant="secondary" icon={<MessageSquarePlus size={14} />} data-testid="discuss-case-study"
              onClick={() => startDiscussion({ aoiId: d.area_id, name: `Case study: ${name}`, region: d.study.name, tags: ['case-study', 'land-cover', 'india'] })}>
              Discuss this study
            </Button>
          </div>
        </div>
        <p className="mt-1 text-[13px] text-ink-2">{meta?.subtitle} — {d.study.name}</p>
      </div>
      <dl className="grid grid-cols-1 gap-3 text-[12.5px] sm:grid-cols-3">
        <div className="tt-panel p-3">
          <dt className="t-label text-ink-3">Study area</dt>
          <dd className="mt-1 text-ink" data-testid="case-study-area">
            <span className="t-data">{Math.round(d.study.area_km2).toLocaleString('en-US')} km²</span>
            <span className="text-ink-3"> (computed from the boundary) · {d.study.boundary} · {d.study.boundary_source}</span>
          </dd>
        </div>
        <div className="tt-panel p-3">
          <dt className="t-label text-ink-3">Years and sensor</dt>
          <dd className="mt-1 text-ink"><span className="t-data">{d.study.years.join(', ')}</span><span className="text-ink-3"> · {d.study.sensors} only, {d.study.scale_m} m, every year the same way</span></dd>
        </div>
        <div className="tt-panel p-3">
          <dt className="t-label text-ink-3">Landsat scenes per year</dt>
          <dd className="mt-1 text-ink">{d.series.map((s) => <span key={s.year} className="mr-3 inline-block"><span className="t-data">{s.year}</span><span className="text-ink-3"> · {s.landsat_scenes}</span></span>)}</dd>
        </div>
      </dl>
    </header>
  );
}

function Intro({ d }: { d: LandCoverCaseStudyDoc }) {
  return (
    <div className="max-w-[760px] space-y-2 text-[13.5px] leading-relaxed text-ink-2" data-testid="case-study-intro">
      {d.intro.map((p, i) => <p key={i}>{p}</p>)}
    </div>
  );
}

function Headlines({ d }: { d: LandCoverCaseStudyDoc }) {
  return (
    <Section id="cs-findings" title="Key findings" kicker={`${yearSpan(d.study.years)} · this area's own land-cover maps`}>
      <ul className={`grid grid-cols-1 gap-3 sm:grid-cols-2 ${d.headlines.length > 2 ? 'lg:grid-cols-3' : ''}`} data-testid="case-study-headlines">
        {d.headlines.map((h) => (
          <li key={h.id} className="tt-panel flex flex-col p-4" data-headline={h.id}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="t-data text-[28px] font-semibold leading-none text-ink">{h.value}</span>
              <span className="t-label shrink-0 text-ink-3">{h.period}</span>
            </div>
            <h3 className="mt-3 text-[14px] font-semibold leading-snug text-ink">{h.title}</h3>
            <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{h.text}</p>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function LandCoverByYear({ d }: { d: LandCoverCaseStudyDoc }) {
  const area = (y: number, key: string) => d.series.find((s) => s.year === y)?.classes.find((c) => c.key === key);
  return (
    <Section id="cs-landcover" title="Land cover by year" kicker={`km² (share of the mapped area) · area statistics on a ${d.study.stats_scale_m} m grid`}>
      <Table minWidth={640}>
        <thead><tr><th className={th}>Class</th>{d.study.years.map((y) => <th key={y} className={thr}>{y}</th>)}</tr></thead>
        <tbody data-testid="case-study-areas">
          {d.study.classes.map((c) => (
            <tr key={c.key}>
              <td className={td}><span className="mr-2 inline-block h-2.5 w-2.5 rounded-[2px] align-middle" style={{ background: c.color }} />{c.name}</td>
              {d.study.years.map((y) => { const a = area(y, c.key); return <td key={y} className={tdr}>{a ? <>{km2(a.area_km2)} <span className="text-ink-3">({pct(a.share)})</span></> : '—'}</td>; })}
            </tr>
          ))}
        </tbody>
      </Table>
    </Section>
  );
}

function Change({ d }: { d: LandCoverCaseStudyDoc }) {
  const c = d.change;
  if (!c) return null;
  return (
    <Section id="cs-change" title="Land-cover change" kicker={`${c.from_year} → ${c.to_year} · pixel-by-pixel comparison of the two stored maps`}>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Table minWidth={460}>
          <thead><tr><th className={th}>Class</th><th className={thr}>{c.from_year} km²</th><th className={thr}>{c.to_year} km²</th><th className={thr}>Net km²</th><th className={thr}>Same class both years</th></tr></thead>
          <tbody data-testid="case-study-net">
            {c.classes.map((k) => (
              <tr key={k.key}>
                <td className={td}>{k.name}</td>
                <td className={tdr}>{km2(k.from_km2)}</td>
                <td className={tdr}>{km2(k.to_km2)}</td>
                <td className={tdr}>{fmtDelta(k.net_km2, 1)}</td>
                <td className={tdr}>{km2(k.stable_km2)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
        <div className="tt-panel p-4 text-[12.5px] leading-relaxed text-ink-2">
          <div className="t-label text-ink-3">Largest transitions</div>
          <ul className="mt-2 space-y-1" data-testid="case-study-transitions">
            {c.top.map((t) => <li key={`${t.from}-${t.to}`} className="flex justify-between gap-3"><span>{t.from} → {t.to}</span><span className="t-data text-ink">{km2(t.km2)} km²</span></li>)}
          </ul>
          <p className="mt-3 text-[11.5px] text-ink-3">{km2(c.changed_km2)} km² ({pct(c.changed_share)} % of {km2(c.compared_km2)} km² compared) carry a different class in {c.to_year} than in {c.from_year}. This includes mapping differences between the two years, not only real change.</p>
        </div>
      </div>
    </Section>
  );
}

function MethodLimitations({ d }: { d: LandCoverCaseStudyDoc }) {
  const flags = d.series.flatMap((s) => s.flags.map((f) => ({ year: s.year, f })));
  return (
    <Section id="cs-method" title="Method & limitations" kicker="What the numbers can and cannot claim">
      <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2" data-testid="case-study-caveats">
        {d.caveats.map((c) => (
          <li key={c.title} className="tt-panel p-4 text-[12.5px] leading-relaxed text-ink-2">
            <b className="block text-[13px] font-semibold text-ink">{c.title}</b>
            <span className="mt-1 block">{c.text}</span>
          </li>
        ))}
      </ul>
      <div className="tt-panel mt-4 p-4">
        <h3 className="t-label flex items-center gap-1.5 text-ink-3"><ShieldCheck size={13} /> Agreement with reference maps, per year</h3>
        <ul className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1 text-[12.5px] text-ink-2 sm:grid-cols-3" data-testid="case-study-agreement">
          {d.series.map((s) => (
            <li key={s.year}><span className="t-data text-ink">{s.year}</span>: {s.agreement === null ? 'not measured' : <b className="t-data font-medium text-ink">{pct(s.agreement)} %</b>}</li>
          ))}
        </ul>
        <p className="mt-2 text-[11.5px] leading-snug text-ink-3">
          Compared with {d.series.find((s) => s.agreement_reference)?.agreement_reference ?? 'ESA WorldCover'}; agreement with another map, not accuracy.
          For years other than {d.study.reference_year}, real change since then also lowers it.
        </p>
      </div>
      {flags.length > 0 && (
        <div className="tt-panel mt-4 p-4">
          <h3 className="t-label mb-2 flex items-center gap-1.5 text-ink-3"><AlertTriangle size={13} /> Quality flags of the stored maps</h3>
          <ul className="space-y-1 text-[12.5px] leading-relaxed text-ink-2" data-testid="case-study-flags">
            {flags.map(({ year, f }, i) => <li key={i}><span className="t-data text-ink">{year}</span> · {f}</li>)}
          </ul>
        </div>
      )}
      <h3 id="cs-limitations" className="t-label mb-2 mt-6 text-ink-3">Limitations</h3>
      <ul className="tt-panel space-y-2 p-4 text-[12.5px] leading-relaxed text-ink-2" data-testid="case-study-limitations">
        {d.limitations.map((l, i) => <li key={i}><b className="font-medium text-ink">{l.title}</b> {l.text}</li>)}
      </ul>
      {d.notes.length > 0 && (
        <ul className="mt-4 space-y-2 text-[12.5px] leading-relaxed text-ink-2" data-testid="case-study-notes">
          {d.notes.map((n, i) => <li key={i} className="tt-panel p-4"><b className="block text-[13px] font-semibold text-ink">{n.title}</b><span className="mt-1 block">{n.text}</span></li>)}
        </ul>
      )}
    </Section>
  );
}

export function LandCoverStudy({ d, onClose }: { d: LandCoverCaseStudyDoc; onClose(): void }) {
  return (
    <>
      <Header d={d} onClose={onClose} />
      <Intro d={d} />
      <Headlines d={d} />
      <LandCoverByYear d={d} />
      <Change d={d} />
      <MethodLimitations d={d} />
      <footer className="border-t border-line pt-4 text-[11.5px] leading-relaxed text-ink-4">
        Exported {d.generated_utc.slice(0, 10)} from this area&apos;s stored land-cover maps (method {d.method_version}; Landsat Collection 2 via
        Google Earth Engine; reference labels from ESA WorldCover and Dynamic World). Computed for this area alone — not a share of a larger region.
      </footer>
    </>
  );
}
