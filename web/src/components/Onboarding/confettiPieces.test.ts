import { describe, expect, it } from 'vitest';

import { CONFETTI_STOP_S, confettiPieces, iterationCount, pieceSpanPx } from './confettiPieces';

describe('iterationCount', () => {
  it('counts the falls that start before 3.2s', () => {
    // Starts at 0, 2, 4: two of them are before 3.2s.
    expect(iterationCount(0, 2)).toBe(2);
    // Starts at 1.03, 3.4: only the first is before 3.2s.
    expect(iterationCount(1.03, 2.37)).toBe(1);
    expect(iterationCount(0.5, 1)).toBe(3);
  });

  it('does not count a fall that starts exactly at the stop time', () => {
    // Starts at 0.2, 1.7, 3.2: the third is not before 3.2s.
    expect(iterationCount(0.2, 1.5)).toBe(2);
  });

  it('is at least one fall', () => {
    expect(iterationCount(5, 2)).toBe(1);
  });
});

describe('confettiPieces', () => {
  const pieces = confettiPieces();

  it('has 16 mirrored pairs', () => {
    expect(pieces).toHaveLength(32);
    for (let j = 0; j < 16; j++) {
      const [a, b] = [pieces[2 * j]!, pieces[2 * j + 1]!];
      expect([a.right, b.right]).toEqual([false, true]);
      expect([a.inset, a.duration, a.round]).toEqual([b.inset, b.duration, b.round]);
      expect(a.drift).toBe(-b.drift);
    }
  });

  it('shapes every 4th pair as a circle, in the three colours in turn', () => {
    expect(pieces.filter((p) => p.round)).toHaveLength(8);
    expect(pieces.slice(0, 3).map((p) => p.color)).toEqual(['removed', 'added', 'text']);
  });

  it('keeps the last fall of every piece started before the stop time, and the next one after it', () => {
    for (const p of pieces) {
      expect(p.delay + (p.iterations - 1) * p.duration).toBeLessThan(CONFETTI_STOP_S);
      expect(p.delay + p.iterations * p.duration).toBeGreaterThanOrEqual(CONFETTI_STOP_S);
    }
  });

  it('stays inside the window on both sides, drift included, at any width', () => {
    for (const width of [320, 600, 960, 1920, 3840]) {
      for (const p of pieces) {
        const [from, to] = pieceSpanPx(p, width);
        expect(from).toBeGreaterThanOrEqual(0);
        expect(to).toBeLessThanOrEqual(width);
      }
    }
  });
});
