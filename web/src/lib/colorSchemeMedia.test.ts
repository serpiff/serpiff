import { describe, expect, it } from 'vitest';

import { pinColorSchemeMediaQuery } from './colorSchemeMedia';

describe('pinColorSchemeMediaQuery', () => {
  it('pins a bare dark query to "all" for dark and "not all" for light', () => {
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme: dark)', 'dark')).toBe('all');
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme: dark)', 'light')).toBe('not all');
  });

  it('pins a bare light query the opposite way', () => {
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme: light)', 'light')).toBe('all');
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme: light)', 'dark')).toBe('not all');
  });

  it('drops just the color-scheme feature when combined with "and", per the design doc example', () => {
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme: dark) and (min-width: 600px)', 'dark')).toBe(
      '(min-width: 600px)',
    );
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme: dark) and (min-width: 600px)', 'light')).toBe('not all');
  });

  it('keeps a bare surviving type (no trailing "and") once its own feature is dropped', () => {
    expect(pinColorSchemeMediaQuery('only screen and (prefers-color-scheme: dark)', 'dark')).toBe('screen');
    expect(pinColorSchemeMediaQuery('screen and (prefers-color-scheme: dark)', 'dark')).toBe('screen');
    expect(pinColorSchemeMediaQuery('only screen and (prefers-color-scheme: dark)', 'light')).toBe('not all');
  });

  it('handles multiple comma-separated queries independently', () => {
    const media = '(prefers-color-scheme: dark), print, (prefers-color-scheme: light) and (min-width: 400px)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe('all, print, not all');
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe('not all, print, (min-width: 400px)');
  });

  it('leaves a query containing "not" untouched', () => {
    const media = 'not screen and (prefers-color-scheme: dark)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves a query containing "or" untouched', () => {
    const media = '(prefers-color-scheme: dark) or (min-width: 600px)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves a query with a nested/malformed parenthesis untouched', () => {
    const media = '(prefers-color-scheme: dark) and ((min-width: 600px))';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves a query with an unknown prefers-color-scheme value untouched', () => {
    const media = '(prefers-color-scheme: no-preference)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe(media);
  });

  it('leaves a query that never mentions prefers-color-scheme untouched', () => {
    const media = 'screen and (min-width: 600px)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe(media);
  });

  it('is case- and whitespace-insensitive on both the feature name and its value', () => {
    expect(pinColorSchemeMediaQuery('  (  PREFERS-COLOR-SCHEME  :  DARK  )  ', 'dark')).toBe('all');
    expect(pinColorSchemeMediaQuery('(Prefers-Color-Scheme: Dark)', 'light')).toBe('not all');
  });

  it('returns the exact original string when nothing changes at all', () => {
    const media = '  screen  and  (min-width: 600px)  ';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe(media);
  });

  // -- Review c4: every prefers-color-scheme feature a query names is
  // gathered, not just the first one -------------------------------------

  it('collapses to "not all" for BOTH themes when a query names both dark and light (review c4)', () => {
    const media = '(prefers-color-scheme: dark) and (prefers-color-scheme: light)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe('not all');
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe('not all');
  });

  it('leaves a query untouched when one of several prefers-color-scheme features has an unknown value (review c4)', () => {
    const media = '(prefers-color-scheme: dark) and (prefers-color-scheme: no-preference)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe(media);
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  // -- Review c6: a stricter QUERY_STRUCTURE_RE ---------------------------

  it('leaves "only (…)" untouched — "only" is only valid glued to a real type (review c6)', () => {
    const media = 'only (prefers-color-scheme: dark)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves two features with no "and" between them untouched (review c6)', () => {
    const media = '(prefers-color-scheme: dark)(min-width: 600px)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves "not and (…)" untouched — "not" is a reserved keyword, never a real type (review c6)', () => {
    const media = 'not and (prefers-color-scheme: dark)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves "only and (…)" untouched — "only" alone is a reserved keyword, never a real type (review c6)', () => {
    const media = 'only and (prefers-color-scheme: dark)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves "and and (…)" untouched — "and" is a reserved keyword, never a real type (review c6)', () => {
    const media = 'and and (prefers-color-scheme: dark)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  // -- Review c8: additional coverage --------------------------------------

  it('recognizes an uppercase "AND"', () => {
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme: dark) AND (min-width: 600px)', 'dark')).toBe(
      '(min-width: 600px)',
    );
  });

  it('recognizes a query with no whitespace around the colon', () => {
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme:dark)', 'dark')).toBe('all');
    expect(pinColorSchemeMediaQuery('(prefers-color-scheme:dark)', 'light')).toBe('not all');
  });

  it('rewrites ")and (" — whitespace before "and" is optional, the closing ")" is its own separator (review d1)', () => {
    // Real Media Queries syntax doesn't require whitespace before "and"
    // here — the previous feature's own ")" already ends that token, so
    // "and" can start right after it. Whitespace AFTER "and" stays
    // mandatory (see the "and(" untouched cases below).
    const media = '(prefers-color-scheme: dark)and (min-width: 600px)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe('(min-width: 600px)');
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe('not all');
  });

  it('leaves "and(" (no whitespace after "and") untouched — whitespace stays mandatory AFTER "and" (review d1)', () => {
    const media = '(prefers-color-scheme: dark)and(min-width: 600px)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves "(…)andx (…)" untouched — a longer word starting with "and" is never mistaken for the keyword (review d1)', () => {
    const media = '(prefers-color-scheme: dark)andx (min-width: 600px)';
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe(media);
  });

  it('leaves a boolean feature with no colon, e.g. "(color)", untouched (review c8)', () => {
    // No `prefers-color-scheme` involved either way, but pins down that a
    // colon-less feature simply fails this module's `(name: value)`
    // grammar rather than being half-parsed.
    const media = '(color)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe(media);
  });

  it('leaves a Media Queries Level 4 range feature, e.g. "(width >= 600px)", untouched (review c8)', () => {
    // Same reasoning as "(color)" above: range syntax has no `:` either,
    // so it never matches this module's feature grammar — left to the
    // OS/webview, same as any other feature this module doesn't recognize.
    const media = '(width >= 600px)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe(media);
  });

  it('preserves a comma INSIDE a sibling query\'s own feature value when another query gets rewritten (review c8)', () => {
    const media = '(foo: a, b), (prefers-color-scheme: dark)';
    expect(pinColorSchemeMediaQuery(media, 'dark')).toBe('(foo: a, b), all');
    expect(pinColorSchemeMediaQuery(media, 'light')).toBe('(foo: a, b), not all');
  });
});
