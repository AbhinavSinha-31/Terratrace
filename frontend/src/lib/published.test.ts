import { afterEach, describe, expect, it } from 'vitest';
import shared from '../../../shared/published.json';
import { CASE_STUDIES } from '../features/casestudy/data';
import { useUi } from '../state/store';
import { isCaseStudyPublished, isPublished } from './published';
import { parseHash, toHash } from './urlState';

// Derived from shared/published.json, so publishing an area again (one flag) needs no test change.
const flags: Record<string, boolean> = shared.areas;
const hidden = Object.keys(flags).filter((id) => flags[id] === false);
const shown = Object.keys(flags).filter((id) => flags[id] !== false);

afterEach(() => useUi.setState({ underReview: null, caseStudy: null }));

describe('shared/published.json', () => {
  it('is one boolean flag per featured area', () => {
    expect(Object.values(flags).every((v) => typeof v === 'boolean')).toBe(true);
    expect(Object.keys(flags).length).toBeGreaterThan(0);
  });

  it('hides exactly the areas flagged false; an unlisted area is published', () => {
    for (const id of hidden) expect(isPublished(id)).toBe(false);
    for (const id of shown) expect(isPublished(id)).toBe(true);
    expect(isPublished('hasdeo-arand')).toBe(true);
    expect(isPublished(null)).toBe(true);
  });

  it("follows each case study's area", () => {
    for (const c of CASE_STUDIES) expect(isCaseStudyPublished(c.id)).toBe(isPublished(c.areaId));
  });
});

describe.skipIf(!hidden.length)('a hidden area', () => {
  const id = hidden[0];

  it('never becomes the investigation: its live map shows "Analysis under review" at the same URL', () => {
    useUi.getState().openAnalysis(id, { view: 'timemachine' });
    const s = useUi.getState();
    expect(s.investigation.study).toBeNull();
    expect(s.view).toBe('explore');
    expect(s.underReview).toEqual({ view: 'timemachine', id });
    expect(toHash(s)).toBe(`#/timemachine/${id}`);
    expect(parseHash(toHash(s))).toMatchObject({ view: 'timemachine', aoiId: id });
  });

  it('is left by opening a published area or going back to the overview', () => {
    useUi.getState().openAnalysis(id);
    useUi.getState().openAnalysis('hasdeo-arand');
    expect(useUi.getState().underReview).toBeNull();
    expect(useUi.getState().investigation.study?.id).toBe('hasdeo-arand');
    useUi.getState().openAnalysis(id);
    useUi.getState().goExplore('intro');
    expect(useUi.getState().underReview).toBeNull();
    expect(toHash(useUi.getState())).toBe('#/');
  });
});
