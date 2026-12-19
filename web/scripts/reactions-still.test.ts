// The Party Snake SVGs under `public/reactions/`: the three animated ones carry SMIL, and the
// `-still.svg` variants (shown under `prefers-reduced-motion: reduce`, docs/design.md §16 "Party Snake")
// carry none — SMIL inside an <img> can't be stopped from the page, so the file itself must be still.
// Written by `docs/logo/generator/reactions.py`. This only checks the committed files' shape; it does not
// check that they match what the generator would write now.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = path.join(import.meta.dirname, '..', 'public', 'reactions');
const NAMES = ['approve-confetti', 'comment', 'change-request'];
const SMIL = /<(animate|animateTransform|animateMotion|set)[\s/>]/;

const read = (file: string) => readFileSync(path.join(DIR, file), 'utf8');

describe('public/reactions', () => {
  for (const name of NAMES) {
    it(`${name}.svg animates`, () => {
      expect(read(`${name}.svg`)).toMatch(SMIL);
    });
    it(`${name}-still.svg has no SMIL element`, () => {
      const svg = read(`${name}-still.svg`);
      expect(svg).toContain('<svg');
      expect(svg).not.toMatch(SMIL);
    });
  }
});
