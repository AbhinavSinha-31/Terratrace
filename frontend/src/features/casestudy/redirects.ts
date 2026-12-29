/**
 * Retired case-study routes and the page each now leads to, so an old link (#/case-study/<old id>) never lands on a
 * missing page. "noida-ghaziabad" was one study of the two districts together; it was replaced by separate studies of
 * Noida (Gautam Buddh Nagar) and Ghaziabad, and old links open the Noida page, which explains the split.
 * No dependencies: the URL parser (lib/urlState) and the store both use it.
 */
export const CASE_STUDY_REDIRECTS: Readonly<Record<string, string>> = { 'noida-ghaziabad': 'noida' };

export const resolveCaseStudyId = (id: string): string => CASE_STUDY_REDIRECTS[id] ?? id;
