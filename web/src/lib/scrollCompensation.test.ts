import { describe, expect, it } from 'vitest';

import { scrollCompensation } from './scrollCompensation';

describe('scrollCompensation', () => {
  it('compensates for a section entirely above the viewport that grew', () => {
    // Bottom before resize: 0 + 100 = 100 <= scrollTop (200) → above.
    expect(scrollCompensation([{ top: 0, oldHeight: 100, newHeight: 150, estimated: false }], 200, 800)).toBe(50);
  });

  it('compensates (negatively) for a section entirely above the viewport that shrank', () => {
    expect(scrollCompensation([{ top: 0, oldHeight: 150, newHeight: 100, estimated: false }], 200, 800)).toBe(-50);
  });

  it('does not compensate for a section straddling the viewport top', () => {
    // Bottom before resize: 150 + 100 = 250 > scrollTop (200) → straddles.
    expect(scrollCompensation([{ top: 150, oldHeight: 100, newHeight: 200, estimated: false }], 200, 800)).toBe(0);
  });

  it('treats a section whose old bottom is exactly at scrollTop as above (boundary)', () => {
    // Bottom before resize: 100 + 100 = 200 === scrollTop (200) → above,
    // not straddling — nothing visible at/after the fold has shifted yet.
    expect(scrollCompensation([{ top: 100, oldHeight: 100, newHeight: 120, estimated: false }], 200, 800)).toBe(20);
  });

  it('does not compensate for a section entirely below the viewport', () => {
    expect(scrollCompensation([{ top: 300, oldHeight: 50, newHeight: 500, estimated: false }], 200, 800)).toBe(0);
  });

  it('sums multiple above-viewport changes and ignores below-viewport ones', () => {
    const entries = [
      { top: 0, oldHeight: 100, newHeight: 150, estimated: false }, // above: +50
      { top: 120, oldHeight: 60, newHeight: 40, estimated: false }, // above: -20
      { top: 300, oldHeight: 50, newHeight: 500, estimated: false }, // below: ignored
    ];
    expect(scrollCompensation(entries, 200, 800)).toBe(30);
  });

  it('returns 0 for an empty batch', () => {
    expect(scrollCompensation([], 200, 800)).toBe(0);
  });

  it('returns 0 when every above-viewport section is unchanged', () => {
    expect(scrollCompensation([{ top: 0, oldHeight: 100, newHeight: 100, estimated: false }], 200, 800)).toBe(0);
  });

  describe('estimated old heights (Issue #1561)', () => {
    it('pins the bottom edge when a straddling estimate ends inside the viewport (a2)', () => {
      // bottom 150 + 100 = 250 <= scrollTop 200 + 800.
      expect(scrollCompensation([{ top: 150, oldHeight: 100, newHeight: 160, estimated: true }], 200, 800)).toBe(60);
    });

    it('keeps the proportion when a straddling estimate covers the viewport (a3)', () => {
      const delta = scrollCompensation([{ top: 1000, oldHeight: 2097, newHeight: 1497, estimated: true }], 1500, 800);
      expect(delta).toBeCloseTo(500 * (1497 / 2097 - 1));
    });

    it('treats an old bottom exactly at the viewport bottom as inside (boundary)', () => {
      // bottom 1000 + 1300 = 2300 === 1500 + 800.
      expect(scrollCompensation([{ top: 1000, oldHeight: 1300, newHeight: 1000, estimated: true }], 1500, 800)).toBe(-300);
      // One pixel taller: covers the viewport → proportion.
      const delta = scrollCompensation([{ top: 1000, oldHeight: 1301, newHeight: 1000, estimated: true }], 1500, 800);
      expect(delta).toBeCloseTo(500 * (1000 / 1301 - 1));
    });

    it('does not compensate a straddling section whose old height was measured', () => {
      expect(scrollCompensation([{ top: 1000, oldHeight: 2097, newHeight: 1497, estimated: false }], 1500, 800)).toBe(0);
    });

    it('compensates a section entirely above by the plain difference, estimated or not', () => {
      for (const estimated of [true, false]) {
        expect(scrollCompensation([{ top: 0, oldHeight: 100, newHeight: 150, estimated }], 200, 800)).toBe(50);
      }
    });

    it('ignores an estimated section entirely below', () => {
      expect(scrollCompensation([{ top: 300, oldHeight: 50, newHeight: 500, estimated: true }], 200, 800)).toBe(0);
    });

    it('judges a straddling estimate against the scrollTop already shifted by a section above (a5), in any entry order', () => {
      // Layout after the batch: the upper section (top 0) shrank 400 -> 100 (-300), so the straddler's top is 100 (was 400).
      // Running scrollTop: 500 - 300 = 200; the straddler (top 100, old 2000 -> 1000) covers the viewport → 100 * (1000/2000 - 1) = -50.
      const upper = { top: 0, oldHeight: 400, newHeight: 100, estimated: false };
      const straddler = { top: 100, oldHeight: 2000, newHeight: 1000, estimated: true };
      const forward = scrollCompensation([upper, straddler], 500, 800);
      const reversed = scrollCompensation([straddler, upper], 500, 800);
      expect(forward).toBeCloseTo(-350);
      expect(reversed).toBeCloseTo(forward);
    });
  });
});
