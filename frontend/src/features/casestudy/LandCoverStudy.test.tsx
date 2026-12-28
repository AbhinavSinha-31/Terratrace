import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { LandCoverCaseStudyDoc } from './data';

vi.mock('../../data/queries', () => ({ useStudyAreas: () => ({ data: { items: [] } }) }));
vi.mock('../community/compose', () => ({ startDiscussion: vi.fn() }));

const { LandCoverStudy } = await import('./LandCoverStudy');

// A fixture in the exported file's shape (backend/scripts/export_city_case_studies.py); the values are test inputs only.
const cls = (b: number, c: number) => [{ key: 'built', area_km2: b, share: b / 100 }, { key: 'crops', area_km2: c, share: c / 100 }];
const DOC: LandCoverCaseStudyDoc = {
  id: 'noida', kind: 'land-cover-case-study', generated_utc: '2026-11-28T00:00:00+00:00', method_version: 'lulc-test',
  area_id: 'noida-urban', thumbnail_url: '', draft: true,
  study: { name: 'Test district', short_name: 'Test', boundary: 'Test boundary', boundary_source: 'FAO GAUL 2025 level 2', area_km2: 10,
    years: [2014, 2025], sensors: 'Landsat 8', scale_m: 30, stats_scale_m: 90, reference_year: 2021,
    classes: [{ key: 'built', name: 'Built-up', color: '#d6336c' }, { key: 'crops', name: 'Cropland', color: '#e3a600' }] },
  intro: ['Intro paragraph.'],
  headlines: [{ id: 'built', value: '+1.0 km²', period: '2014→2025', title: 'Built-up land, net change', text: 'Generated sentence.' }],
  series: [
    { year: 2014, landsat_scenes: 30, agreement: 0.7, agreement_reference: 'ESA WorldCover v200 (2021)', training_mode: 'label_transfer', classified_km2: 10, classes: cls(4, 6), flags: [] },
    { year: 2025, landsat_scenes: 31, agreement: null, agreement_reference: null, training_mode: 'label_transfer', classified_km2: 10, classes: cls(5, 5), flags: ['Water: fallback.'] },
  ],
  change: { from_year: 2014, to_year: 2025, compared_km2: 10, changed_km2: 1, changed_share: 0.1,
    classes: [{ key: 'built', name: 'Built-up', from_km2: 4, to_km2: 5, net_km2: 1, stable_km2: 4 }], top: [{ from: 'Cropland', to: 'Built-up', km2: 1 }] },
  caveats: [{ title: 'Agreement, not accuracy', text: 'Caveat.' }], limitations: [{ title: 'Limit.', text: 'Text.' }],
  notes: [{ title: 'This page replaces the combined Noida–Ghaziabad case study', text: 'Note.' }],
};

afterEach(cleanup);

describe('city land-cover case study page', () => {
  it('shows only the figures in its file, marks draft text, and says agreement is not accuracy', () => {
    render(<LandCoverStudy d={DOC} onClose={() => {}} />);
    expect(screen.getByTestId('case-study-headlines').textContent).toContain('+1.0 km²');
    expect(screen.getByTestId('case-study-areas').textContent).toContain('4.0');
    expect(screen.getByTestId('case-study-agreement').textContent).toMatch(/2014: 70\.0 %.*2025: not measured/);
    expect(screen.getByText(/Draft text/)).toBeTruthy();
    expect(screen.getByTestId('case-study-flags').textContent).toContain('Water: fallback.');
    expect(screen.getByTestId('case-study-notes').textContent).toContain('replaces the combined Noida–Ghaziabad');
    expect(screen.queryByTestId('case-study-open-map')).toBeNull();   // no featured area loaded → no live-map button
  });
});
