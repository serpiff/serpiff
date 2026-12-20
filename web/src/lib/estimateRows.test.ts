import { describe, expect, it } from 'vitest';

import type { FileEntry } from '../api/types';
import { estimateDisplayedRows } from './estimateRows';

function entry(overrides: Partial<FileEntry>): FileEntry {
  return {
    path: 'a.txt',
    kind: { type: 'modified' },
    added: 0,
    removed: 0,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
    ...overrides,
  };
}

describe('estimateDisplayedRows', () => {
  it('returns the minimum for a too_large entry', () => {
    expect(estimateDisplayedRows(entry({ too_large: true }))).toBe(3);
  });

  it('returns the minimum for a binary-shaped entry (no line counts at all)', () => {
    expect(estimateDisplayedRows(entry({ added: 0, removed: 0 }))).toBe(3);
  });

  it('estimates a small, evenly-modified file', () => {
    // changed = max(5,5) + min(5,5)*0.5 = 7.5; hunks = max(1, round(10/15)) = 1;
    // rows = round(7.5 + 6*1) = 14.
    expect(estimateDisplayedRows(entry({ added: 5, removed: 5 }))).toBe(14);
  });

  it('estimates a small pure addition', () => {
    // changed = max(1,0) + min(1,0)*0.5 = 1; hunks = max(1, round(1/15)) = 1;
    // rows = round(1 + 6*1) = 7.
    expect(estimateDisplayedRows(entry({ added: 1, removed: 0 }))).toBe(7);
  });

  it('estimates a larger, multi-hunk addition', () => {
    // changed = max(100,0) + 0 = 100; hunks = max(1, round(100/15)) = 7;
    // rows = round(100 + 6*7) = 142.
    expect(estimateDisplayedRows(entry({ added: 100, removed: 0 }))).toBe(142);
  });

  it('clamps a huge diff to the maximum', () => {
    expect(estimateDisplayedRows(entry({ added: 2000, removed: 2000 }))).toBe(400);
  });

  it('never returns fewer than the minimum, even for a single changed line', () => {
    expect(estimateDisplayedRows(entry({ added: 0, removed: 1 }))).toBeGreaterThanOrEqual(3);
  });

  it('gives a raster image entry its own, larger-than-minimum estimate (#108)', () => {
    // A raster image is always `added: 0, removed: 0` (binary) — without
    // the image-specific check this would fall into the 3-row minimum,
    // even though `ImageDiff` settles to a body far taller than that.
    const rows = estimateDisplayedRows(
      entry({ path: 'docs/images/snake-mark.png', added: 0, removed: 0, image: { base_bytes: 100, head_bytes: 200, too_large: false, lfs: false } }),
    );
    expect(rows).toBe(14);
    expect(rows).toBeGreaterThan(3); // the plain minimum a binary-shaped entry would otherwise get
  });

  it('leaves an SVG entry on the ordinary line-count estimate, not the image one', () => {
    // svgRendered defaults to raw (store.ts) — the raw line diff is what
    // actually mounts by default, so the line-count-based guess is still
    // the better one for this entry, same as any other text file.
    const rows = estimateDisplayedRows(
      entry({ path: 'docs/logo/serpiff-mark.svg', added: 5, removed: 5, image: { base_bytes: 300, head_bytes: 300, too_large: false, lfs: false } }),
    );
    // changed = max(5,5) + min(5,5)*0.5 = 7.5; hunks = max(1, round(10/15)) = 1;
    // rows = round(7.5 + 6*1) = 14 — same formula as the plain text case above.
    expect(rows).toBe(14);
  });

  describe('unified layout (Issue #229)', () => {
    it('counts every changed line as its own row', () => {
      // changed = 5 + 5 = 10; hunks = max(1, round(10/15)) = 1;
      // rows = round(10 + 6*1) = 16 (Split: 14).
      expect(estimateDisplayedRows(entry({ added: 5, removed: 5 }), 'unified')).toBe(16);
    });

    it('matches Split for a pure addition', () => {
      // changed = 100 + 0 = 100 — the same as Split's max(100, 0).
      expect(estimateDisplayedRows(entry({ added: 100, removed: 0 }), 'unified')).toBe(142);
    });

    it('still clamps to the maximum', () => {
      expect(estimateDisplayedRows(entry({ added: 300, removed: 300 }), 'unified')).toBe(400);
    });

    it('keeps the fixed estimates for non-text entries', () => {
      expect(estimateDisplayedRows(entry({ too_large: true }), 'unified')).toBe(3);
    });
  });
});
