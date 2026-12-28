import { useEffect } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeft } from 'lucide-react';
import { Button } from '../../design/Button';
import { StateView } from '../../design/States';
import { useUi } from '../../state/store';
import { CASE_STUDIES } from './data';

/** Display name of a hidden featured area (from the case-study list; no backend request is made for a hidden area). */
export const hiddenAreaName = (areaId: string) => CASE_STUDIES.find((c) => c.areaId === areaId)?.name ?? null;

/** What a hidden area's routes show (shared/published.json flag false): a clear notice, never a crash or blank page. */
export function UnderReviewNotice({ name, onBack }: { name: string | null; onBack(): void }) {
  return (
    <div className="tt-panel mx-auto max-w-[560px]" data-testid="under-review">
      <StateView kind="under-review" title="Analysis under review"
        action={<Button size="sm" icon={<ArrowLeft size={13} />} onClick={onBack}>Back to the overview</Button>}>
        {name ? `The land-cover analysis for ${name}` : 'This analysis'} is being checked before it is published, so it is
        not shown on the site yet. The other featured investigations are available from the overview.
      </StateView>
    </div>
  );
}

/** #/analysis/<id> or #/timemachine/<id> of a hidden area: the notice, full page over the overview. */
export function UnderReviewPage() {
  const r = useUi((s) => s.underReview);
  const close = useUi((s) => s.closeUnderReview);
  useEffect(() => {
    if (!r) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [r, close]);
  return (
    <AnimatePresence>
      {r && (
        <motion.div key={r.id} role="dialog" aria-modal="true" aria-label="Analysis under review" data-testid="under-review-page"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}
          className="absolute inset-0 z-40 overflow-y-auto bg-base">
          <div className="mx-auto w-full max-w-[1120px] px-4 pb-16 pt-28 sm:px-6">
            <UnderReviewNotice name={hiddenAreaName(r.id)} onBack={close} />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
