/** TerraTrace's public source repository (the one place the URL is written). */
export const SOURCE_REPO_URL = 'https://github.com/AbhinavSinha-31/Terratrace';

/** The GitHub mark (Octicons "mark-github", MIT licence) — lucide-react 1.x ships no brand icons. Decorative. */
export function GithubMark({ size = 14, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false" className={className}>
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}

/**
 * "View on GitHub": an external link that opens in a new tab without giving the new page access to this one
 * (rel="noopener noreferrer"); its accessible name says where it goes and that it opens a new tab.
 */
export function SourceLink({ label = 'View on GitHub', className = '', testId }: { label?: string; className?: string; testId?: string }) {
  return (
    <a href={SOURCE_REPO_URL} target="_blank" rel="noopener noreferrer" data-testid={testId}
      aria-label={`${label}: TerraTrace source code (opens in a new tab)`}
      className={`tt-press -my-1.5 inline-flex items-center gap-1.5 rounded-sm py-1.5 text-ink-3 transition-colors hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${className}`}>
      <GithubMark size={13} />
      <span>{label}</span>
    </a>
  );
}

/** The landing page's footer: one quiet line under the featured investigations (desktop and phone). */
export function SiteFooter({ className = '' }: { className?: string }) {
  return (
    <footer className={`pointer-events-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-none text-ink-4 ${className}`} data-testid="site-footer">
      <span>TERRATRACE · university innovation-expo prototype</span>
      <span aria-hidden="true" className="hidden sm:inline">·</span>
      <SourceLink testId="footer-github-link" />
    </footer>
  );
}
