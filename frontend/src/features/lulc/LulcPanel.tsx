import { useEffect, useState } from 'react';
import { ArrowRightLeft, Layers, Loader2, Map as MapIcon, ShieldQuestion } from 'lucide-react';
import { Button, Menu, Segmented } from '../../design';
import { ApiError } from '../../data/client';
import { useLulc, useLulcChange, useLulcConfig, useRunLulc, useRunLulcChange } from '../../data/queries';
import type { LulcLayer, LulcMap } from '../../data/contracts';
import { useUi, type LulcView } from '../../state/store';
import { LulcAreaChart, LulcChangeChart } from '../../components/charts/LulcCharts';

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
function Reliability({ d }: { d: LulcMap }) {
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
        {d.flags && d.flags.length > 0 && <ul className="list-disc pl-4 text-[11px] text-warn">{d.flags.map((f) => <li key={f}>{f}</li>)}</ul>}
      </div>
    </details>
  );
}

function Change({ aoi, d, view, setView }: { aoi: string; d: LulcMap; view: LulcView; setView(p: Partial<LulcView>): void }) {
  const years = Array.from({ length: d.year - d.first_year }, (_, i) => d.year - 1 - i);
  const from = view.from && view.from < d.year ? view.from : null;
  const q = useLulcChange(aoi, from, d.year);
  const run = useRunLulcChange();
  const runMap = useRunLulc();
  const [busy, setBusy] = useState(false);
  const c = q.data;
  const go = async () => {
    if (!from) return;
    setBusy(true);
    try {
      if (c?.missing_years?.length) { for (const y of c.missing_years) await runMap(aoi, y); await q.refetch(); }
      else await run(aoi, from, d.year);
    } finally { setBusy(false); }
  };
  if (!years.length) return null;
  return (
    <section className="rounded-md p-3 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]" data-testid="lulc-change" data-status={c?.status ?? 'none'}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex items-center gap-2 text-[12.5px] font-semibold text-ink"><ArrowRightLeft size={14} className="text-accent" />Change since</h3>
        <Menu<number> label="Compare with year" value={from ?? years[0]} onChange={(y) => setView({ from: y })} options={years.map((y) => ({ value: y, label: String(y) }))} />
      </div>
      {!from && <p className="mt-2 text-[11.5px] text-ink-3">Pick an earlier year to see what changed.</p>}
      {from && c?.status === 'NOT_RUN' && (
        <div className="mt-2 space-y-2">
          <p className="text-[11.5px] text-ink-3">{c.missing_years?.length ? `The ${c.missing_years.join(' and ')} map is not made yet.` : `Compare the ${from} and ${d.year} maps pixel by pixel.`}</p>
          <Button size="sm" variant="secondary" disabled={busy} onClick={go} data-testid="lulc-run-change">
            {busy ? <Loader2 size={13} className="animate-spin" /> : null}{c.missing_years?.length ? `Map ${c.missing_years.join(' and ')} first` : 'Compute change'}
          </Button>
        </div>
      )}
      {c?.status === 'PROCESSING' && <p className="mt-2 flex items-center gap-2 text-[11.5px] text-ink-2"><Loader2 size={13} className="animate-spin" />{c.progress?.label ?? 'Comparing…'}</p>}
      {c?.status === 'UNAVAILABLE' && <p className="mt-2 text-[11.5px] text-warn">{c.reason}</p>}
      {c?.status === 'READY' && (
        <div className="mt-2 space-y-2">
          <p className="text-[12px] text-ink-2">{km2(c.changed_km2 ?? 0)} changed class ({pct(c.changed_share, 1)} of the area mapped in both years).</p>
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

/** Any-city land cover of the open area: one map per year on request, with layers, charts and reliability. */
export function LulcPanel() {
  const aoi = useUi((s) => s.investigation.study?.id ?? null);
  const view = useUi((s) => s.lulc);
  const setView = useUi((s) => s.setLulc);
  const cfg = useLulcConfig().data;
  // A new area starts from the latest complete year, compared with the first year, no layer shown.
  useEffect(() => {
    if (view.aoi !== aoi) setView({ aoi, year: cfg?.last_year ?? null, from: cfg?.first_year ?? null, layer: null });
    else if (cfg && view.year === null) setView({ year: cfg.last_year, from: view.from ?? cfg.first_year });
  }, [aoi, cfg, view.aoi, view.year, view.from, setView]);
  const year = view.year ?? cfg?.last_year ?? null;
  const q = useLulc(aoi, year);
  const runMap = useRunLulc();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = q.data;
  const change = useLulcChange(view.layer === 'change' ? aoi : null, view.from, year).data;
  if (!aoi || !cfg) return null;
  const years = Array.from({ length: cfg.last_year - cfg.first_year + 1 }, (_, i) => cfg.last_year - i);
  const start = async () => {
    if (!year) return;
    setBusy(true); setErr(null);
    try { await runMap(aoi, year); } catch (e) {
      setErr(e instanceof ApiError && e.code === 'rate_limited' ? 'Too many map requests right now; try again in a minute.' : 'The land-cover service did not answer; try again.');
    } finally { setBusy(false); }
  };
  const shown = view.layer === 'change' ? change?.layers?.[0] : d?.layers?.find((l) => l.id === view.layer);
  const layerOptions = [{ value: 'off', label: 'Off' }, { value: 'lulc', label: 'Classes' }, { value: 'confidence', label: 'Confidence' },
    ...(view.from && change?.status === 'READY' ? [{ value: 'change', label: 'Change' }] : [])];
  return (
    <div className="space-y-3" data-testid="lulc-panel" data-status={d?.status ?? 'loading'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[13.5px] font-semibold text-ink"><MapIcon size={15} className="text-accent" />Land cover</h2>
        <Menu<number> label="Map year" value={year ?? cfg.last_year} onChange={(y) => setView({ year: y, layer: view.layer === 'change' ? null : view.layer })}
          options={years.map((y) => ({ value: y, label: String(y) }))} />
      </div>
      <p className="text-[11px] leading-snug text-ink-3">5 classes at {cfg.scale_m} m from Landsat 8/9, trained for this area. {cfg.agreement_label}, not accuracy.</p>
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
          <div className="rounded-md p-3 shadow-[0_0_0_1px_rgba(255,255,255,0.08)]">
            <div className="t-label mb-1.5 text-ink-3">Map layer</div>
            <Segmented<string> label="Land-cover map layer" value={view.layer ?? 'off'} onChange={(v) => setView({ layer: v === 'off' ? null : (v as LulcView['layer']) })} options={layerOptions} />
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
          <Reliability d={d} />
          {aoi && <Change aoi={aoi} d={d} view={view} setView={setView} />}
          <p className="text-[10px] leading-snug text-ink-4">
            {d.inputs?.landsat_scenes} Landsat scenes · made {d.computed_at?.slice(0, 10)}{d.elapsed_s !== undefined ? ` in ${d.elapsed_s.toFixed(0)} s` : ''} · method {d.method_version}. {d.disclaimer}
          </p>
        </div>
      )}
    </div>
  );
}
