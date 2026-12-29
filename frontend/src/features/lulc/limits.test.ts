import { describe, expect, it } from 'vitest';
import type { StudyArea } from '../../data/contracts';
import { MAX_FOREST_CHANGE_AREA_KM2 } from '../../lib/limits';
import { analysedAreaKm2, forestTooLarge, validAnalysisSubset } from './limits';
import offlineRegistry from '../../../public/data/featured.json';
import backendRegistry from '../../../../backend/app/data/featured_investigations.json';
import parity from '../../../../shared/test-fixtures/analysis-area-cases.json';

type Item = Pick<StudyArea, 'id' | 'area_km2' | 'analysis_area' | 'focus'>;
const offline = (offlineRegistry as { items: Item[] }).items;
const backend = (backendRegistry as { items: Item[] }).items;
const byId = (id: string) => offline.find((a) => a.id === id)!;

describe('forest-change limit applies to the ANALYSED footprint (regression: PR #1)', () => {
  it('the limit is the shared value, not a hard-coded one', () => {
    expect(MAX_FOREST_CHANGE_AREA_KM2).toBe(1500);
  });

  it('Rondônia: full region above the limit, analysis subset within it → eligible without any stored result', () => {
    const r = byId('rondonia-frontier');
    expect(r.area_km2).toBeGreaterThan(MAX_FOREST_CHANGE_AREA_KM2);
    expect(validAnalysisSubset(r)).toBe(true);
    expect(analysedAreaKm2(r)).toBe(r.analysis_area!.area_km2);
    expect(analysedAreaKm2(r)!).toBeLessThanOrEqual(MAX_FOREST_CHANGE_AREA_KM2);
    expect(forestTooLarge(r)).toBe(false);
  });

  it('Similipal: full region above the limit, analysis subset within it → eligible without any stored result', () => {
    const s = byId('similipal');
    expect(s.area_km2).toBeGreaterThan(MAX_FOREST_CHANGE_AREA_KM2);
    expect(validAnalysisSubset(s)).toBe(true);
    expect(analysedAreaKm2(s)!).toBeLessThanOrEqual(MAX_FOREST_CHANGE_AREA_KM2);
    expect(forestTooLarge(s)).toBe(false);
  });

  it('the other featured forest analyses keep their own area and stay eligible', () => {
    for (const id of ['hasdeo-arand', 'silent-valley']) {
      const a = byId(id);
      expect(a.analysis_area).toBeUndefined();
      expect(analysedAreaKm2(a)).toBe(a.area_km2);
      expect(forestTooLarge(a)).toBe(false);
    }
  });

  it('the subset never relaxes the limit: an oversized footprint is refused even when the region is declared', () => {
    const geom = parity.square as StudyArea['geometry'];
    const big = { area_km2: 2400, analysis_area: { area_km2: MAX_FOREST_CHANGE_AREA_KM2 + 0.1, geometry: geom } };
    expect(forestTooLarge(big)).toBe(true);
    expect(forestTooLarge({ area_km2: MAX_FOREST_CHANGE_AREA_KM2 + 0.1 })).toBe(true);
    expect(forestTooLarge({ area_km2: 2000, analysis_area: { area_km2: MAX_FOREST_CHANGE_AREA_KM2, geometry: geom } })).toBe(false);
  });

  it('missing or invalid analysis-area metadata falls back to the FULL region (never bypasses the limit)', () => {
    const r = byId('rondonia-frontier');
    const broken: unknown[] = [null, undefined, {}, '999.1', { area_km2: 999.1 }, { geometry: r.analysis_area!.geometry },
      { ...r.analysis_area, area_km2: NaN }, { ...r.analysis_area, area_km2: Infinity }, { ...r.analysis_area, area_km2: -1 },
      { ...r.analysis_area, geometry: { type: 'Polygon', coordinates: [] } }, { ...r.analysis_area, area_km2: r.area_km2 + 1 }];
    for (const analysis_area of broken) {
      const aoi = { area_km2: r.area_km2, analysis_area } as Item;
      expect(validAnalysisSubset(aoi)).toBe(false);
      expect(analysedAreaKm2(aoi)).toBe(r.area_km2);
      expect(forestTooLarge(aoi)).toBe(true);
    }
    expect(analysedAreaKm2(null)).toBeNull();
    expect(forestTooLarge(null)).toBe(false);   // unknown → the backend decides and explains
  });

  it('agrees with the backend on every shared parity case (same fixture as backend/tests/test_area_limit_parity.py)', () => {
    expect(parity.limit).toBe(MAX_FOREST_CHANGE_AREA_KM2);
    for (const c of parity.cases) {
      const sub = c.aoi.analysis_area as Record<string, unknown> | null | string | undefined;
      const aoi = { ...c.aoi, analysis_area: sub && typeof sub === 'object' && sub.geometry === 'SQUARE' ? { ...sub, geometry: parity.square } : sub } as unknown as Item;
      expect([c.name, analysedAreaKm2(aoi)]).toEqual([c.name, c.analysed_km2]);
      expect([c.name, forestTooLarge(aoi, parity.limit)]).toEqual([c.name, c.too_large]);
    }
  });

  it('offline registry and backend registry give the same analysed area for every featured id', () => {
    expect(offline.map((a) => a.id)).toEqual(backend.map((a) => a.id));
    for (const a of backend) {
      const o = byId(a.id);
      expect([a.id, analysedAreaKm2(o)]).toEqual([a.id, analysedAreaKm2(a)]);
      expect([a.id, forestTooLarge(o)]).toEqual([a.id, forestTooLarge(a)]);
    }
  });
});
