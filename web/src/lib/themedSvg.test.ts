// docs/design.md §7 "テーマ": `rewriteSvgTheme` is the pure string
// transform `useThemedSvgSrc` builds on — exercised directly here (no
// fetch/DOM involved) since the hook itself needs a browser (this suite
// runs under `environment: 'node'`).

import { describe, expect, it } from 'vitest';

import { THEMED_SVG_PATHS, rewriteSvgTheme } from './themedSvg';

const SVG_WITH_DARK_RULE =
  '<svg><style>.s{fill:#1f2328}@media (prefers-color-scheme: dark){.s{fill:#e6edf3}}</style></svg>';

describe('rewriteSvgTheme', () => {
  it("pins to dark with '@media all' — the dark rule always applies", () => {
    const result = rewriteSvgTheme(SVG_WITH_DARK_RULE, 'dark');
    expect(result).toContain('@media all{.s{fill:#e6edf3}}');
    expect(result).not.toContain('prefers-color-scheme');
  });

  it("pins to light with '@media not all' — the dark rule never applies", () => {
    const result = rewriteSvgTheme(SVG_WITH_DARK_RULE, 'light');
    expect(result).toContain('@media not all{.s{fill:#e6edf3}}');
    expect(result).not.toContain('prefers-color-scheme');
  });

  it('rewrites every occurrence, not just the first', () => {
    const twice = SVG_WITH_DARK_RULE + SVG_WITH_DARK_RULE;
    const result = rewriteSvgTheme(twice, 'dark');
    expect(result.match(/@media all/g)).toHaveLength(2);
  });

  it('tolerates extra whitespace inside the media query', () => {
    const spaced = '@media  (  prefers-color-scheme : dark ) { .s{fill:red} }';
    expect(rewriteSvgTheme(spaced, 'dark')).toContain('@media all {');
  });

  it('is a no-op when the SVG has no dark-mode media query at all', () => {
    const plain = '<svg><style>.s{fill:#1f2328}</style></svg>';
    expect(rewriteSvgTheme(plain, 'dark')).toBe(plain);
    expect(rewriteSvgTheme(plain, 'light')).toBe(plain);
  });
});

// The prefetch list is typed by hand: a typo would only show up as a 404 at startup. The keys of
// `import.meta.glob` are the files under `public/` as `/public/...` (Vite's root-absolute form).
describe('THEMED_SVG_PATHS', () => {
  const publicSvgs = Object.keys(import.meta.glob('/public/**/*.svg'));

  it('sees the SVGs under public/', () => {
    expect(publicSvgs.length).toBeGreaterThan(0);
    expect(publicSvgs).toContain('/public/favicon.svg');
  });

  it.each([...THEMED_SVG_PATHS])('%s exists under public/', (p) => {
    expect(publicSvgs).toContain(`/public${p}`);
  });

  it('lists the three still Party Snake variants', () => {
    for (const name of ['approve-confetti', 'comment', 'change-request']) {
      expect(THEMED_SVG_PATHS).toContain(`/reactions/${name}-still.svg`);
    }
  });
});
