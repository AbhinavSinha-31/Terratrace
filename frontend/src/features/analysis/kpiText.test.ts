import { describe, expect, it } from 'vitest';
import { classChange, forestLossCaption } from './kpiText';

// Gurugram 2018 → 2025 as the stored forest analysis reports it: forest 811 → 1,707 ha (net +110.46 %), gross loss
// 1,230.4 ha and gross gain 2,126.3 ha (urban fringe: orchards and irrigated crops move in and out of the forest mask).
const GURUGRAM = { total_loss_ha: 1230.4, total_gain_ha: 2126.3, net_change_pct: 110.46 };

describe('forest loss card caption', () => {
  it('describes the loss itself, not the net cover change of the "Forest cover" card', () => {
    const c = forestLossCaption(GURUGRAM);
    expect(c).not.toMatch(/110\.46/);          // the bug: the net change % repeated, unsigned, under the loss
    expect(c).not.toMatch(/net/);
    expect(c).toMatch(/12\.30 km² lost \(gross\)/);
    expect(c).toMatch(/2,126 ha gained/);
  });

  it('no loss / not measured', () => {
    expect(forestLossCaption({ total_loss_ha: 0, total_gain_ha: 50 })).toBe('No forest loss measured');
    expect(forestLossCaption({ total_loss_ha: null, total_gain_ha: null })).toBe('No measured transitions in this window');
    expect(forestLossCaption({ total_loss_ha: 120, total_gain_ha: 0 })).toBe('1.20 km² lost (gross)');
  });
});

describe('land-cover class change', () => {
  it('km² and % between two years', () => {
    const c = classChange(172.375, 190.275)!;
    expect(c.km2).toBeCloseTo(17.9, 6);
    expect(c.pct).toBeCloseTo(10.384, 2);
    expect(classChange(0, 5)).toEqual({ km2: 5, pct: null });
    expect(classChange(null, 5)).toBeNull();
  });
});
