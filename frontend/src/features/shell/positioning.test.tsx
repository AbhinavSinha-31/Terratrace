// Public product positioning: the footer, the About page and the page metadata describe TERRATRACE as a deployed
// environmental intelligence platform — never the old "university innovation-expo prototype" label — and the About
// page keeps its honesty statements (no affiliation, no simulated results).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { useUi } from '../../state/store';

vi.mock('../../data/queries', () => ({ useHealth: () => ({ data: undefined, isLoading: false, isError: false }) }));

import { AboutModal } from './AboutModal';
import html from '../../../index.html?raw';

const OLD = /prototype|innovation[- ]expo|university/i;
const meta = (attr: 'name' | 'property', key: string) =>
  html.match(new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`))?.[1];

afterEach(() => { cleanup(); useUi.setState({ aboutOpen: false }); });

describe('page metadata', () => {
  it('title, Open Graph and Twitter titles carry the platform positioning', () => {
    expect(html.match(/<title>([^<]*)<\/title>/)?.[1]).toMatch(/^TERRATRACE — Environmental Intelligence Platform/);
    expect(meta('property', 'og:title')).toBe('TERRATRACE — Environmental Intelligence Platform');
    expect(meta('name', 'twitter:title')).toBe('TERRATRACE — Environmental Intelligence Platform');
    expect(meta('property', 'og:site_name')).toBe('TERRATRACE');
  });

  it('descriptions stay factual and identical across description, Open Graph and Twitter', () => {
    const d = meta('name', 'description');
    expect(d).toMatch(/satellite evidence from Landsat and Sentinel-2/);
    expect(meta('property', 'og:description')).toBe(d);
    expect(meta('name', 'twitter:description')).toBe(d);
  });

  it('no prototype or expo wording anywhere in the page shell', () => {
    expect(html).not.toMatch(OLD);
  });
});

describe('About page', () => {
  it('describes the platform and keeps its honesty statements', () => {
    useUi.setState({ aboutOpen: true });
    render(<AboutModal />);
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toContain('TERRATRACE is an independent geospatial monitoring and environmental intelligence platform.');
    expect(text).toContain('not affiliated with, endorsed by or operated for any government agency');
    expect(text).toContain('It never simulates scientific results');
    expect(text).not.toMatch(OLD);
  });
});
