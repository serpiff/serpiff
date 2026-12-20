// The cases shared with the server (`crates/core/src/inline_similarity.rs`
// reads the same file): docs/design.md §2 "行内差分" stage p2 has the server
// pick which removed line pairs with which added line by the same
// similarity, so both must agree on every case. Expected values were
// computed with `inlineSimilarity` itself, not written by hand.

import { describe, expect, it } from 'vitest';

import casesRaw from './fixtures/inlineSimilarityCases.json?raw';
import { inlineSimilarity } from './inlineDiff';

type Part = string | { repeat: string; times: number };

interface SimilarityCase {
  name: string;
  left: string | Part[];
  right: string | Part[];
  /** Out of range (a long line or a big LCS): similarity 0. */
  outOfRange?: boolean;
  /** Characters kept / characters of the longer side (UTF-16 units). */
  kept?: number;
  longer?: number;
}

function expand(text: string | Part[]): string {
  if (typeof text === 'string') return text;
  return text.map((p) => (typeof p === 'string' ? p : p.repeat.repeat(p.times))).join('');
}

const cases = JSON.parse(casesRaw) as SimilarityCase[];

describe('inlineSimilarity shared cases', () => {
  it('has enough cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
  });

  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const l = expand(c.left);
    const r = expand(c.right);
    const expected = c.outOfRange ? 0 : c.longer === 0 ? 1 : c.kept! / c.longer!;
    expect(inlineSimilarity(l, r)).toBe(expected);
    expect(inlineSimilarity(r, l)).toBe(expected);
  });
});
