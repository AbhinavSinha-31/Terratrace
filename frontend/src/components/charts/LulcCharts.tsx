import { useMemo } from 'react';
import type { LulcChange, LulcMap, LulcSeries } from '../../data/contracts';
import { INK } from '../../lib/palette';
import { EChart, chartBase } from './EChart';

const km2 = (v: number) => (Math.abs(v) >= 100 ? v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : v.toFixed(1));

/** Area of each land-cover class (km²), in the classes' own map colours; the tooltip adds the share and confidence. */
export function LulcAreaChart({ map }: { map: LulcMap }) {
  const rows = useMemo(() => [...(map.classes ?? [])].reverse(), [map.classes]);
  const option = useMemo(() => ({
    ...chartBase,
    grid: { left: 4, right: 52, top: 4, bottom: 4, containLabel: true },
    tooltip: {
      ...chartBase.tooltip, trigger: 'item',
      formatter: (p: { dataIndex: number }) => {
        const c = rows[p.dataIndex];
        return `<b>${c.name}</b><br/>${km2(c.area_km2)} km² · ${(c.share * 100).toFixed(1)} % of the classified area` +
          (c.mean_confidence !== null ? `<br/><span style="color:${INK.muted}">mean confidence ${(c.mean_confidence * 100).toFixed(0)} % · ${c.training_points} training points</span>` : '');
      },
    },
    xAxis: { type: 'value', axisLabel: { ...chartBase.axisLabel, formatter: (v: number) => km2(v) }, splitLine: chartBase.splitLine, splitNumber: 3 },
    yAxis: { type: 'category', data: rows.map((c) => c.name), axisTick: { show: false }, axisLine: chartBase.axisLine,
      axisLabel: { color: INK.secondary, fontSize: 11 } },
    series: [{
      type: 'bar', barWidth: 14,
      data: rows.map((c) => ({ value: c.area_km2, itemStyle: { color: c.color, borderRadius: [0, 3, 3, 0] } })),
      label: { show: true, position: 'right', color: INK.secondary, fontSize: 10.5, fontFamily: 'JetBrains Mono, monospace',
        formatter: (p: { dataIndex: number }) => `${(rows[p.dataIndex].share * 100).toFixed(1)} %` },
    }],
  }), [rows]);
  return <EChart option={option} height={rows.length * 30 + 24} ariaLabel={`Land-cover class areas, ${map.year}`} />;
}

/** Class areas (km²) over every mapped year, stacked, in the class colours: built-up growing, cropland shrinking… */
export function LulcSeriesChart({ series }: { series: LulcSeries }) {
  const ready = useMemo(() => series.years.filter((y): y is Extract<LulcSeries['years'][number], { status: 'READY' }> => y.status === 'READY'), [series.years]);
  const option = useMemo(() => ({
    ...chartBase,
    grid: { left: 4, right: 8, top: 34, bottom: 4, containLabel: true },
    legend: { top: 0, left: 0, itemWidth: 9, itemHeight: 9, itemGap: 8, icon: 'roundRect', textStyle: { color: INK.secondary, fontSize: 10 } },
    tooltip: {
      ...chartBase.tooltip, trigger: 'axis',
      formatter: (ps: { seriesName: string; value: number; color: string; dataIndex: number }[]) => {
        const y = ready[ps[0].dataIndex];
        return `<b>${y.year}</b> <span style="color:${INK.muted}">· ${y.landsat_scenes} Landsat 8 scenes</span><br/>` + [...ps].reverse().map((p) =>
          `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${p.color};margin-right:6px"></span>${p.seriesName}: <b>${km2(p.value)} km²</b>`).join('<br/>');
      },
    },
    xAxis: { type: 'category', boundaryGap: false, data: ready.map((y) => String(y.year)), axisLine: chartBase.axisLine, axisTick: { show: false }, axisLabel: chartBase.axisLabel },
    yAxis: { type: 'value', name: 'km²', nameTextStyle: { color: INK.muted, fontSize: 9.5, align: 'left' }, splitNumber: 3,
      axisLabel: { ...chartBase.axisLabel, formatter: (v: number) => km2(v) }, splitLine: chartBase.splitLine },
    series: series.classes.map((c) => ({
      name: c.name, type: 'line', stack: 'area', symbol: 'circle', symbolSize: 4, lineStyle: { width: 1, color: c.color },
      itemStyle: { color: c.color }, areaStyle: { color: c.color, opacity: 0.75 },
      data: ready.map((y) => y.classes.find((k) => k.key === c.key)?.area_km2 ?? 0),
    })),
  }), [ready, series.classes]);
  if (ready.length < 2) return null;
  return <EChart option={option} height={230} ariaLabel="Land-cover class areas over the mapped years" />;
}

/** Net change of each class between two mapped years (km²): gains up, losses down, in the class colours. */
export function LulcChangeChart({ change }: { change: LulcChange }) {
  const rows = useMemo(() => change.classes ?? [], [change.classes]);
  const option = useMemo(() => ({
    ...chartBase,
    grid: { left: 4, right: 8, top: 18, bottom: 4, containLabel: true },
    tooltip: {
      ...chartBase.tooltip, trigger: 'item',
      formatter: (p: { dataIndex: number }) => {
        const c = rows[p.dataIndex];
        return `<b>${c.name}</b> ${change.from_year} → ${change.to_year}<br/>${km2(c.from_km2)} → ${km2(c.to_km2)} km²` +
          `<br/>net <b>${c.net_km2 > 0 ? '+' : ''}${km2(c.net_km2)} km²</b><br/><span style="color:${INK.muted}">${km2(c.stable_km2)} km² the same class in both years</span>`;
      },
    },
    xAxis: { type: 'category', data: rows.map((c) => c.name), axisTick: { show: false }, axisLine: chartBase.axisLine,
      axisLabel: { color: INK.secondary, fontSize: 10, interval: 0, width: 64, overflow: 'break' } },
    yAxis: { type: 'value', name: 'net km²', nameTextStyle: { color: INK.muted, fontSize: 9.5, align: 'left' }, splitNumber: 3,
      axisLabel: { ...chartBase.axisLabel, formatter: (v: number) => km2(v) }, splitLine: chartBase.splitLine },
    series: [{
      type: 'bar', barWidth: 18,
      data: rows.map((c) => ({ value: c.net_km2, itemStyle: { color: c.color, borderRadius: c.net_km2 >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3] } })),
    }],
  }), [rows, change.from_year, change.to_year]);
  return <EChart option={option} height={190} ariaLabel={`Net land-cover change ${change.from_year} to ${change.to_year}`} />;
}
