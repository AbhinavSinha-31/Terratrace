import { useEffect, useState } from 'react';
import { ArrowRightLeft, Layers, Loader2, Map as MapIcon, ShieldQuestion } from 'lucide-react';
import { Button, Menu, Segmented } from '../../design';
import { ApiError } from '../../data/client';
import { useLulc, useLulcChange, useLulcConfig, useLulcSeries, useRunLulc, useRunLulcChange } from '../../data/queries';
import type { LulcLayer, LulcMap, LulcSeries } from '../../data/contracts';
import { useUi, type LulcView } from '../../state/store';
import { LulcAreaChart, LulcChangeChart, LulcSeriesChart } from '../../components/charts/LulcCharts';

const pct = (v: number | null | undefined, d = 0) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(d)} %`);
const km2 = (v: number) => `${v >= 100 ? v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : v.toFixed(1)} km²`;

function Legend({ layer }: { layer: LulcLayer }) {
  const lg = layer.legend;
  if (lg.type === 'classes') {
    return (
      <div data-testid="lulc-legend">
        <ul className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-ink-2">
          {lg.classes.map((c) => <li key={c.code} className="flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-[2px]" style={{ background: c.color }} />{c.name}</li>)}
        </ul>
        {lg.note && <p className="mt-1 text-[10.5px] text-ink-4">{lg.note}</p>}
      </div>
    );
  }
  return (
    <div data-testid="lulc-legend">
      <div className="h-2.5 rounded-[2px]" style={{ background: `linear-gradient(to right, ${lg.palette.join(', ')})` }} />
      <div className="t-data mt-1 flex justify-between text-[10.5px] text-ink-3"><span>{pct(lg.min)} of votes</span><span>{pct(lg.max)}</span></div>
      <p className="mt-1 text-[10.5px] leading-snug text-ink-4">{lg.note}</p>
    </div>
  );
}

/** Plain-language reliability: agreement is not accuracy; true accuracy appears only with independent ground truth. */
function Reliability({ d, series }: { d: LulcMap; series?: LulcSeries }) {
  const a = d.agreement;
  const acc = d.accuracy;
  return (
    <details className="rounded-md p-3 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]" data-testid="lulc-reliability">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-[12.5px] font-semibold text-ink">
        <ShieldQuestion size={14} className="text-accent" /> How reliable is this?
      </summary>
      <div className="mt-2 space-y-2 text-[12px] leading-relaxed text-ink-2">
        <p>
          This map was made by a computer model that learned from two other global maps (ESA WorldCover and Google's Dynamic
          World), using only the places where both maps already agreed. We then check how often our map says the same as
          WorldCover. That number is <b className="text-ink">agreement with reference maps</b> — it tells you the maps are
          consistent, <b className="text-ink">not</b> that they are right on the ground.
        </p>
        <p>
          <b className="text-ink">Accuracy</b> needs independent checks: people looking at sample points on high-resolution
          imagery or in the field. {acc?.status === 'READY'
            ? 'This area has such checks, so its true accuracy is shown below.'
            : 'This area has not been checked that way yet, so no accuracy is claimed.'}
        </p>
        {a?.status === 'READY' && (
          <div data-testid="lulc-agreement-table">
            <div className="t-label mb-1 text-ink-3">{a.label} · {a.reference}</div>
            <table className="w-full text-[11px]">
              <thead><tr className="text-ink-4"><th className="text-left font-normal">Class</th><th className="text-right font-normal">WorldCover's class we also map</th><th className="text-right font-normal">Our class WorldCover also maps</th></tr></thead>
              <tbody>
                {a.per_class?.map((c) => (
                  <tr key={c.code}><td>{c.name}</td><td className="t-data text-right">{pct(c.reference_agreement)}</td><td className="t-data text-right">{pct(c.map_agreement)}</td></tr>
                ))}
              </tbody>
            </table>
            {a.note && <p className="mt-1 text-[10.5px] text-ink-4">{a.note}</p>}
          </div>
        )}
        {acc?.status === 'READY' && (
          <div data-testid="lulc-accuracy">
            <div className="t-label mb-1 text-ink-3">{acc.label} · {acc.points} points</div>
            <p>Overall accuracy <b className="t-data text-ink">{pct(acc.overall_accuracy, 1)}</b>, kappa <b className="t-data text-ink">{acc.kappa?.toFixed(3) ?? '—'}</b>.</p>
            <ul className="text-[11px]">{acc.per_class?.map((c) => <li key={c.code}>{c.name}: producer's {pct(c.producers_accuracy)} · user's {pct(c.users_accuracy)} ({c.points} points)</li>)}</ul>
          </div>
        )}
        {d.training && (
          <p className="text-[11px] text-ink-3">
            Trained on {d.training.points.toLocaleString()} points
            {d.training.mode === 'label_transfer' && d.training.transfer
              ? `, using ${d.training.transfer.reference_year} labels only where the land changed little (${pct(d.training.transfer.stable_share)} of the area)`
              : d.training.mode === 'benchmark' ? ' labelled by hand' : ` where WorldCover and Dynamic World agree`}.
            {' '}Mean confidence {pct(d.mean_confidence)}; {pct(d.low_confidence_share)} of the area is low confidence.
          </p>
        )}
        {d.labels && (
          <p className="text-[11px] text-ink-3" data-testid="lulc-label-rule">
            Labels: {d.labels.rule}.{d.labels.fallback_classes.length > 0 && <> <b className="text-warn">WorldCover-only labels</b> for {d.labels.fallback_classes.join(' and ')} — {d.labels.fallback_rule}</>}
          </p>
        )}
        <div data-testid="lulc-scene-counts">
          <div className="t-label mb-1 text-ink-3">Landsat 8 scenes per year</div>
          <p className="text-[11px] text-ink-3">More clear scenes make a steadier composite; a year with few scenes is less certain.</p>
          <div className="mt-1 grid grid-cols-3 gap-x-3 gap-y-0.5 text-[11px]">
            {(series?.years ?? [{ year: d.year, status: 'READY' as const, landsat_scenes: d.inputs?.landsat_scenes ?? 0 }]).map((y) => (
              <span key={y.year} className={y.year === d.year ? 'text-ink' : 'text-ink-3'}>{y.year}: <span className="t-data">{y.landsat_scenes ?? '—'}</span>{y.status !== 'READY' ? ' (not mapped)' : ''}</span>
            ))}
          </div>
        </div>
        {d.flags && d.flags.length > 0 && <ul className="list-disc pl-4 text-[11px] text-warn">{d.flags.map((f) => <li key={f}>{f}</li>)}</ul>}
      </div>
    </details>
  );
}

/** "Change between" any two mapped years: the from → to class change map and table (both maps must exist). */
function ChangeBetween({ aoi, years, view, setView }: { aoi: string; years: number[]; view: LulcView; setView(p: Partial<LulcView>): void }) {
  const from = view.from ?? years[0];
  const to = view.to ?? years[years.length - 1];
  const valid = from < to;
  const q = useLulcChange(aoi, valid ? from : null, valid ? to : null);
  const run = useRunLulcChange();
  const runMap = useRunLulc();
  const [busy, setBusy] = useState(false);
  const c = q.data;
  const go = async () => {
    setBusy(true);
    try {
      if (c?.missing_years?.length) { for (const y of c.missing_years) await runMap(aoi, y); await q.refetch(); }
      else await run(aoi, from, to);
    } finally { setBusy(false); }
  };
  const opts = (ys: number[]) => ys.map((y) => ({ value: y, label: String(y) }));
  return (
    <section className="rounded-md p-3 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]" data-testid="lulc-change" data-status={c?.status ?? 'none'}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex items-center gap-2 text-[12.5px] font-semibold text-ink"><ArrowRightLeft size={14} className="text-accent" />Change between</h3>
        <Menu<number> label="Change from year" value={from} onChange={(y) => setView({ from: y, layer: view.layer === 'change' ? null : view.layer })} options={opts(years.slice(0, -1))} />
        <span className="text-ink-3">→</span>
        <Menu<number> label="Change to year" value={to} onChange={(y) => setView({ to: y, layer: view.layer === 'change' ? null : view.layer })} options={opts(years.slice(1))} />
      </div>
      {!valid && <p className="mt-2 text-[11.5px] text-warn">Pick a "to" year after the "from" year.</p>}
      {valid && c?.status === 'NOT_RUN' && (
        <div className="mt-2 space-y-2">
          <p className="text-[11.5px] text-ink-3">{c.missing_years?.length ? `The ${c.missing_years.join(' and ')} map is not made yet.` : `Compare the ${from} and ${to} maps pixel by pixel.`}</p>
          <Button size="sm" variant="secondary" disabled={busy} onClick={go} data-testid="lulc-run-change">
            {busy ? <Loader2 size={13} className="animate-spin" /> : null}{c.missing_years?.length ? `Map ${c.missing_years.join(' and ')} first` : 'Compute change'}
          </Button>
        </div>
      )}
      {c?.status === 'PROCESSING' && <p className="mt-2 flex items-center gap-2 text-[11.5px] text-ink-2"><Loader2 size={13} className="animate-spin" />{c.progress?.label ?? 'Comparing…'}</p>}
      {c?.status === 'UNAVAILABLE' && <p className="mt-2 text-[11.5px] text-warn">{c.reason}</p>}
      {valid && c?.status === 'READY' && (
        <div className="mt-2 space-y-2">
          <p className="text-[12px] text-ink-2">{km2(c.changed_km2 ?? 0)} changed class between {from} and {to} ({pct(c.changed_share, 1)} of the area mapped in both years).</p>
          <Button size="sm" variant={view.layer === 'change' ? 'brand' : 'secondary'} icon={<MapIcon size={13} />} data-testid="lulc-show-change"
            onClick={() => setView({ layer: view.layer === 'change' ? null : 'change' })}>{view.layer === 'change' ? 'Showing change map' : 'Show change map'}</Button>
          <LulcChangeChart change={c} />
          {c.top && c.top.length > 0 && (
            <ul className="text-[11px] text-ink-3">{c.top.slice(0, 3).map((t) => <li key={`${t.from}-${t.to}`}>{t.from} → {t.to}: <span className="t-data text-ink-2">{km2(t.km2)}</span></li>)}</ul>
          )}
          <p className="text-[10.5px] text-ink-4">Each map has its own errors; small changes are within that noise. Changes are between two model maps, not observed on the ground.</p>
        </div>
      )}
    </section>
  );
}

/** Any-city land cover of the open area: one Landsat 8 map per offered year (on request), layers, charts and reliability. */
export function LulcPanel() {
  const aoi = useUi((s) => s.investigation.study?.id ?? null);
  const view = useUi((s) => s.lulc);
  const setView = useUi((s) => s.setLulc);
  const cfg = useLulcConfig().data;
  const years = cfg?.years ?? [];
  // A new area starts from the latest year, change from the first to the last year, no layer shown.
  useEffect(() => {
    if (!cfg) return;
    if (view.aoi !== aoi) setView({ aoi, year: cfg.last_year, from: cfg.years[0], to: cfg.last_year, layer: null, auto: false });
    else if (view.year === null) setView({ year: cfg.last_year, from: view.from ?? cfg.years[0], to: view.to ?? cfg.last_year });
  }, [aoi, cfg, view.aoi, view.year, view.from, view.to, setView]);
  const year = view.year ?? cfg?.last_year ?? null;
  const q = useLulc(aoi, year);
  const series = useLulcSeries(aoi);
  const runMap = useRunLulc();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = q.data;
  const change = useLulcChange(aoi, view.from, view.to).data;
  // A map that just finished: refresh the series (chart, scene counts).
  const refetchSeries = series.refetch;
  useEffect(() => { if (d?.status === 'READY') void refetchSeries(); }, [d?.status, d?.year, refetchSeries]);
  // A stored map opens drawn: the Classes layer is switched on once per area (the user can then switch it off).
  useEffect(() => {
    if (d?.status === 'READY' && view.aoi === aoi && !view.auto) setView({ layer: view.layer ?? 'lulc', auto: true });
  }, [d?.status, aoi, view.aoi, view.auto, view.layer, setView]);
  if (!aoi || !cfg) return null;
  const start = async () => {
    if (!year) return;
    setBusy(true); setErr(null);
    try { await runMap(aoi, year); } catch (e) {
      setErr(e instanceof ApiError && e.code === 'rate_limited' ? 'Too many map requests right now; try again in a minute.' : 'The land-cover service did not answer; try again.');
    } finally { setBusy(false); }
  };
  const changeReady = change?.status === 'READY' && !!view.from && !!view.to && view.from < view.to;
  const shown = view.layer === 'change' ? (changeReady ? change?.layers?.[0] : undefined) : d?.layers?.find((l) => l.id === view.layer);
  const layerOptions = [{ value: 'off', label: 'Off' },
    ...(d?.status === 'READY' ? [{ value: 'lulc', label: 'Classes' }, { value: 'confidence', label: 'Confidence' }] : []),
    ...(changeReady ? [{ value: 'change', label: `Change ${view.from}→${view.to}` }] : [])];
  const sensors = cfg.sensors.map((s) => (s === 'LC08' ? 'Landsat 8' : s === 'LC09' ? 'Landsat 9' : s)).join(' + ');
  return (
    <div className="space-y-3" data-testid="lulc-panel" data-status={d?.status ?? 'loading'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[13.5px] font-semibold text-ink"><MapIcon size={15} className="text-accent" />Land cover</h2>
        <Menu<number> label="Map year" value={year ?? cfg.last_year} onChange={(y) => setView({ year: y })}
          options={[...years].reverse().map((y) => ({ value: y, label: String(y), meta: series.data?.years.find((s) => s.year === y)?.status === 'READY' ? 'mapped' : undefined }))} />
      </div>
      {(d?.status === 'READY' || changeReady) && (
        <div className="rounded-md p-3 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]" data-testid="lulc-layer-box">
          <div className="t-label mb-1.5 text-ink-3">Map layer{view.layer === 'lulc' || view.layer === 'confidence' ? ` · ${year}` : ''}</div>
          <Segmented<string> label="Land-cover map layer" value={shown ? view.layer ?? 'off' : 'off'} onChange={(v) => setView({ layer: v === 'off' ? null : (v as LulcView['layer']) })} options={layerOptions} />
          {shown && (
            <div className="mt-2.5 space-y-2">
              <label className="flex items-center gap-3 text-[10.5px] text-ink-3">Opacity
                <input className="tt-range flex-1" type="range" min={0.2} max={1} step={0.05} value={view.opacity} onChange={(e) => setView({ opacity: Number(e.target.value) })} aria-label="Land-cover layer opacity" />
                <span className="t-data w-8 text-right">{Math.round(view.opacity * 100)}%</span>
              </label>
              <Legend layer={shown} />
            </div>
          )}
        </div>
      )}
      <p className="text-[11px] leading-snug text-ink-3">5 classes at {cfg.scale_m} m from {sensors} only (every year the same way), trained for this area. {cfg.agreement_label}, not accuracy.</p>
      {d?.status === 'NOT_RUN' && (
        <div className="space-y-2" data-testid="lulc-not-run">
          {d.blocked ? <p className="text-[12px] leading-relaxed text-warn" data-testid="lulc-blocked">{d.blocked.reason}</p>
            : <p className="text-[12px] leading-relaxed text-ink-2">No {d.year} map yet. Making one trains a model in Earth Engine for this area; the result is stored and opens instantly afterwards.</p>}
          {d.restricted_mode && !d.blocked && <p className="text-[11px] text-ink-3">{d.restricted_mode.message}</p>}
          <Button variant="brand" disabled={busy || !!d.blocked} onClick={start} data-testid="lulc-run"
            icon={busy ? <Loader2 size={15} className="animate-spin" /> : <Layers size={15} />}>Map land cover {d.year}</Button>
          {err && <p className="text-[11.5px] text-warn">{err}</p>}
        </div>
      )}
      {d?.status === 'PROCESSING' && (
        <div className="space-y-1.5" data-testid="lulc-processing">
          <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
            <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${((d.progress?.stage ?? 0) / (d.progress?.stages ?? 2)) * 100}%` }} />
          </div>
          <p className="flex items-center gap-2 text-[12px] text-ink-2"><Loader2 size={13} className="animate-spin text-accent" />
            Step {d.progress?.stage ?? 0} of {d.progress?.stages ?? 2}: {d.progress?.label ?? 'Queued'}</p>
          <p className="text-[10.5px] text-ink-4">Earth Engine runs one map at a time; you can leave and come back — the result is stored.</p>
        </div>
      )}
      {d?.status === 'UNAVAILABLE' && (
        <div className="space-y-2" data-testid="lulc-unavailable">
          <p className="text-[12px] leading-relaxed text-warn">{d.reason}</p>
          {d.retryable && <Button size="sm" variant="secondary" onClick={start} disabled={busy}>Try again</Button>}
        </div>
      )}
      {d?.status === 'READY' && d.classes && (
        <div className="space-y-3" data-testid="lulc-ready">
          <div>
            <div className="t-label mb-1 text-ink-3">Class areas · {d.year} · {km2(d.classified_km2 ?? 0)} classified</div>
            <LulcAreaChart map={d} />
          </div>
          {d.agreement?.status === 'READY' && (
            <p className="text-[12px] text-ink-2" data-testid="lulc-agreement">
              {d.agreement_label} (WorldCover 2021): <b className="t-data text-ink">{pct(d.agreement.overall, 1)}</b>
              {d.accuracy?.status === 'READY' && <> · accuracy on {d.accuracy.points} independent points: <b className="t-data text-ink">{pct(d.accuracy.overall_accuracy, 1)}</b></>}
            </p>
          )}
          <Reliability d={d} series={series.data} />
        </div>
      )}
      {series.data && (
        <section className="rounded-md p-3 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]" data-testid="lulc-series">
          <h3 className="mb-1 text-[12.5px] font-semibold text-ink">Class areas over time</h3>
          {series.data.years.filter((y) => y.status === 'READY').length >= 2
            ? <LulcSeriesChart series={series.data} />
            : <p className="text-[11.5px] text-ink-3">Map at least two years to see how the classes change over time.</p>}
          <p className="mt-1 text-[10.5px] text-ink-4">
            Mapped: {series.data.years.filter((y) => y.status === 'READY').map((y) => y.year).join(', ') || 'none yet'}
            {series.data.years.some((y) => y.status !== 'READY') && ` · not yet: ${series.data.years.filter((y) => y.status !== 'READY').map((y) => y.year).join(', ')}`}
          </p>
        </section>
      )}
      {years.length >= 2 && <ChangeBetween aoi={aoi} years={years} view={view} setView={setView} />}
      {d?.status === 'READY' && (
        <p className="text-[10px] leading-snug text-ink-4">
          {d.inputs?.landsat_scenes} Landsat 8 scenes in {d.year} · made {d.computed_at?.slice(0, 10)}{d.elapsed_s !== undefined ? ` in ${d.elapsed_s.toFixed(0)} s` : ''} · method {d.method_version}. {d.disclaimer}
        </p>
      )}
    </div>
  );
}
