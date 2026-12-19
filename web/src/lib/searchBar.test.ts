import { describe, expect, it } from 'vitest';

import {
  formatMatchCount,
  isMatchCountDanger,
  isOpenSearchShortcut,
  isSwallowedFindKey,
  searchInputAction,
  seedQueryFromSelection,
  type KeyLike,
  type MatchCountState,
} from './searchBar';
import { translator } from '../i18n';
import { MAX_MATCHES } from './search';

function state(overrides: Partial<MatchCountState> = {}): MatchCountState {
  return {
    queryEmpty: false,
    loading: false,
    fetchFailed: false,
    error: null,
    total: 0,
    truncated: false,
    currentNumber: null,
    ...overrides,
  };
}

/** A plain, unmodified keydown for `key`/`code` — every other flag `false`,
 * `code` defaulting to the obvious `KeyX`/unchanged value unless overridden
 * (the whole point of testing `code` separately: a real keyboard event's `key` and `code`
 * can legitimately disagree — see the "Option-remapped" tests below, which
 * override `key` alone). */
function keydown(overrides: Partial<KeyLike> & { key: string }): KeyLike {
  return {
    code: overrides.key.length === 1 ? `Key${overrides.key.toUpperCase()}` : overrides.key,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe('formatMatchCount', () => {
  it('is empty for an empty query', () => {
    expect(formatMatchCount(state({ queryEmpty: true, total: 5 }), translator('en'))).toBe('');
  });

  it('shows … while loading (non-empty query, no data yet)', () => {
    expect(formatMatchCount(state({ loading: true }), translator('en'))).toBe('…');
  });

  it('shows the error message over everything else once the query is non-empty', () => {
    expect(formatMatchCount(state({ error: 'Invalid regex', total: 3, loading: true }), translator('en'))).toBe('Invalid regex');
  });

  it('shows "No results" for zero matches', () => {
    expect(formatMatchCount(state({ total: 0 }), translator('en'))).toBe('No results');
  });

  it('shows "N matches" with no current match', () => {
    expect(formatMatchCount(state({ total: 42 }), translator('en'))).toBe('42 matches');
  });

  it('shows "k / N" once there is a current match', () => {
    expect(formatMatchCount(state({ total: 42, currentNumber: 3 }), translator('en'))).toBe('3 / 42');
  });

  it('caps the total at MAX_MATCHES+ once truncated', () => {
    expect(formatMatchCount(state({ total: MAX_MATCHES, truncated: true }), translator('en'))).toBe(`${MAX_MATCHES}+ matches`);
    expect(formatMatchCount(state({ total: MAX_MATCHES, truncated: true, currentNumber: 1 }), translator('en'))).toBe(
      `1 / ${MAX_MATCHES}+`,
    );
  });

  it('shows "Search failed" ahead of everything else once the query is non-empty', () => {
    expect(formatMatchCount(state({ fetchFailed: true, error: 'Invalid regex', total: 3 }), translator('en'))).toBe('Search failed');
    expect(formatMatchCount(state({ fetchFailed: true, loading: true }), translator('en'))).toBe('Search failed');
  });
});

describe('isMatchCountDanger', () => {
  it('is false for an empty query or while loading', () => {
    expect(isMatchCountDanger(state({ queryEmpty: true }))).toBe(false);
    expect(isMatchCountDanger(state({ loading: true }))).toBe(false);
  });

  it('is true for a failed fetch, an error, or zero results, false otherwise', () => {
    expect(isMatchCountDanger(state({ fetchFailed: true }))).toBe(true);
    expect(isMatchCountDanger(state({ error: 'Invalid regex' }))).toBe(true);
    expect(isMatchCountDanger(state({ total: 0 }))).toBe(true);
    expect(isMatchCountDanger(state({ total: 3 }))).toBe(false);
  });
});

describe('seedQueryFromSelection', () => {
  it('accepts a plain single-line selection', () => {
    expect(seedQueryFromSelection('needle')).toBe('needle');
  });

  it('rejects null/undefined/empty/whitespace-only selections', () => {
    expect(seedQueryFromSelection(null)).toBeNull();
    expect(seedQueryFromSelection(undefined)).toBeNull();
    expect(seedQueryFromSelection('')).toBeNull();
    expect(seedQueryFromSelection('   ')).toBeNull();
  });

  it('rejects a selection spanning multiple lines', () => {
    expect(seedQueryFromSelection('foo\nbar')).toBeNull();
  });

  it('trims leading/trailing whitespace', () => {
    expect(seedQueryFromSelection('  needle  ')).toBe('needle');
    expect(seedQueryFromSelection('\tneedle')).toBe('needle');
  });
});

describe('isOpenSearchShortcut', () => {
  it('accepts Ctrl+F on non-mac, ⌘+F on mac', () => {
    expect(isOpenSearchShortcut(keydown({ key: 'f', ctrlKey: true }), false)).toBe(true);
    expect(isOpenSearchShortcut(keydown({ key: 'F', code: 'KeyF', metaKey: true }), true)).toBe(true);
  });

  it('rejects the wrong platform modifier, Shift/Alt, or a different key', () => {
    expect(isOpenSearchShortcut(keydown({ key: 'f', metaKey: true }), false)).toBe(false);
    expect(isOpenSearchShortcut(keydown({ key: 'f', ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isOpenSearchShortcut(keydown({ key: 'g', ctrlKey: true }), false)).toBe(false);
    expect(isOpenSearchShortcut(keydown({ key: 'f', ctrlKey: true, metaKey: true }), false)).toBe(false);
  });

  it('still fires when Option remaps `key` (`code` stays `KeyF`)', () => {
    // macOS Option+F on a US layout reports `key: 'ƒ'` — `code` is the
    // physical key regardless, which is what this checks instead.
    expect(isOpenSearchShortcut(keydown({ key: 'ƒ', code: 'KeyF', metaKey: true, altKey: true }), true)).toBe(false); // altKey itself still disqualifies it
    expect(isOpenSearchShortcut({ key: 'ƒ', code: 'KeyF', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false }, true)).toBe(
      true,
    );
  });
});

// docs/design.md §20 "検索" "キー" (user decision 2026-09-25, #131): F3/
// Shift+F3 have no key assignment at all anymore — `SearchBar.tsx`'s
// always-on listener still swallows a plain F3/Shift+F3 (`preventDefault`,
// so a WebView/the browser's own find UI doesn't open) but does nothing
// else with it.
describe('isSwallowedFindKey', () => {
  it('is true for a plain F3 or Shift+F3', () => {
    expect(isSwallowedFindKey(keydown({ key: 'F3' }))).toBe(true);
    expect(isSwallowedFindKey(keydown({ key: 'F3', shiftKey: true }))).toBe(true);
  });

  it('is false for any other key or an extra modifier', () => {
    expect(isSwallowedFindKey(keydown({ key: 'F4' }))).toBe(false);
    expect(isSwallowedFindKey(keydown({ key: 'F3', ctrlKey: true }))).toBe(false);
    expect(isSwallowedFindKey(keydown({ key: 'F3', metaKey: true }))).toBe(false);
    expect(isSwallowedFindKey(keydown({ key: 'F3', altKey: true }))).toBe(false);
  });
});

describe('searchInputAction', () => {
  it('Enter/Shift+Enter step next/prev', () => {
    expect(searchInputAction(keydown({ key: 'Enter' }))).toBe('next');
    expect(searchInputAction(keydown({ key: 'Enter', shiftKey: true }))).toBe('prev');
  });

  it('Escape closes', () => {
    expect(searchInputAction(keydown({ key: 'Escape' }))).toBe('close');
  });

  it('Alt+C/Alt+R toggle case/regex', () => {
    expect(searchInputAction(keydown({ key: 'c', altKey: true }))).toBe('toggleCase');
    expect(searchInputAction(keydown({ key: 'r', code: 'KeyR', altKey: true }))).toBe('toggleRegex');
  });

  it('still fires when Option remaps `key` (`code` stays `KeyC`/`KeyR`)', () => {
    // macOS Option+C/Option+R on a US layout report `key: 'ç'`/`'®'`.
    expect(searchInputAction({ key: 'ç', code: 'KeyC', ctrlKey: false, metaKey: false, shiftKey: false, altKey: true })).toBe(
      'toggleCase',
    );
    expect(searchInputAction({ key: '®', code: 'KeyR', ctrlKey: false, metaKey: false, shiftKey: false, altKey: true })).toBe(
      'toggleRegex',
    );
  });

  it('is null for plain typing', () => {
    expect(searchInputAction(keydown({ key: 'a' }))).toBeNull();
  });

  it('an Enter mid-IME-composition (isComposing, or keyCode 229) is ignored', () => {
    expect(searchInputAction(keydown({ key: 'Enter', isComposing: true }))).toBeNull();
    expect(searchInputAction(keydown({ key: 'Enter', keyCode: 229 }))).toBeNull();
    // A composing Shift+Enter is still ignored — the IME check applies
    // regardless of which of next/prev it would otherwise have picked.
    expect(searchInputAction(keydown({ key: 'Enter', shiftKey: true, isComposing: true }))).toBeNull();
    // An ordinary (non-composing) Enter is unaffected.
    expect(searchInputAction(keydown({ key: 'Enter', isComposing: false, keyCode: 13 }))).toBe('next');
  });
});
