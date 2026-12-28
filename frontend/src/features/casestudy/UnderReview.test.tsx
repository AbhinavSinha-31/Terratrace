import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import shared from '../../../../shared/published.json';
import { CASE_STUDIES } from './data';
import { useUi } from '../../state/store';

vi.mock('../../data/queries', () => ({ useStudyAreas: () => ({ data: { items: [] } }) }));
vi.mock('../community/compose', () => ({ startDiscussion: vi.fn() }));

// jsdom has no element scrolling; the page scrolls to the top on open.
Element.prototype.scrollTo = () => {};

const { CaseStudyPage } = await import('./CaseStudyPage');
const { UnderReviewPage } = await import('./UnderReview');

const flags: Record<string, boolean> = shared.areas;
const hiddenStudy = CASE_STUDIES.find((c) => c.areaId && flags[c.areaId] === false);

const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useUi.setState({ caseStudy: null, underReview: null });
});

describe.skipIf(!hiddenStudy)('hidden areas', () => {
  it('a hidden case study shows "Analysis under review" and never fetches its files', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    useUi.setState({ caseStudy: hiddenStudy!.id });
    wrap(<CaseStudyPage />);
    expect(screen.getByTestId('under-review').textContent).toContain('Analysis under review');
    expect(screen.getByTestId('under-review').textContent).toContain(hiddenStudy!.name);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a hidden area's live map route shows the notice, and Back closes it", () => {
    useUi.getState().openAnalysis(hiddenStudy!.areaId!);
    wrap(<UnderReviewPage />);
    expect(screen.getByTestId('under-review-page').textContent).toContain('Analysis under review');
    fireEvent.click(screen.getByRole('button', { name: /Back to the overview/ }));
    expect(useUi.getState().underReview).toBeNull();
  });
});
