import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SiteFooter, SourceLink, SOURCE_REPO_URL } from './SourceLink';

afterEach(cleanup);

describe('GitHub source link', () => {
  it('points at the public repository and opens safely in a new tab', () => {
    render(<SourceLink />);
    const a = screen.getByRole('link', { name: /View on GitHub/ });
    expect(a.getAttribute('href')).toBe('https://github.com/AbhinavSinha-31/Terratrace');
    expect(SOURCE_REPO_URL).toBe(a.getAttribute('href'));
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')?.split(' ').sort()).toEqual(['noopener', 'noreferrer']);
  });

  it('has an accessible name that starts with its visible text and says it opens a new tab; the icon is hidden', () => {
    render(<SourceLink />);
    const a = screen.getByRole('link');
    expect(a.getAttribute('aria-label')).toMatch(/^View on GitHub: .*opens in a new tab/);
    expect(a.textContent).toBe('View on GitHub');
    expect(a.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('the footer is a footer landmark with one link', () => {
    render(<SiteFooter />);
    expect(screen.getByRole('contentinfo')).toBeTruthy();
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('the footer states the product positioning, not the old prototype label', () => {
    render(<SiteFooter />);
    const footer = screen.getByTestId('site-footer');
    expect(footer.textContent).toContain('TERRATRACE · Environmental Intelligence Platform');
    expect(footer.textContent).not.toMatch(/prototype|innovation-expo|university/i);
  });
});
