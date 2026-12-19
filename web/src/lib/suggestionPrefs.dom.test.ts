// @vitest-environment happy-dom
//
// `localStorage`-dependent tests for `suggestionPrefs.ts` (the run dialog's last
// choice, Issue #347) — same convention as `lspDismissed.dom.test.ts`.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadRunPreferences, RUN_PREFERENCES_KEY, saveRunPreferences } from './suggestionPrefs';
import { DEFAULT_RUN_PREFERENCES } from './suggestions';

beforeEach(() => {
  localStorage.clear();
});

describe('loadRunPreferences', () => {
  it('is the default when nothing is stored', () => {
    expect(loadRunPreferences('en')).toEqual(DEFAULT_RUN_PREFERENCES);
    expect(DEFAULT_RUN_PREFERENCES).toEqual({ preset: 'review_en', model: 'opus', customPrompt: '', skipUnreviewed: true });
  });

  it('reads back what was saved', () => {
    saveRunPreferences({ preset: 'custom', model: 'sonnet', customPrompt: 'Look for races', skipUnreviewed: false });
    expect(loadRunPreferences('en')).toEqual({
      preset: 'custom',
      model: 'sonnet',
      customPrompt: 'Look for races',
      skipUnreviewed: false,
    });
  });

  it('skipUnreviewed is true by default, for a value saved before it existed, and for a non-boolean', () => {
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ preset: 'custom', model: 'sonnet', customPrompt: 'x' }));
    expect(loadRunPreferences('en')).toEqual({ preset: 'custom', model: 'sonnet', customPrompt: 'x', skipUnreviewed: true });
    for (const bad of ['false', 0, null, 'no']) {
      localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ skipUnreviewed: bad }));
      expect(loadRunPreferences('en').skipUnreviewed).toBe(true);
    }
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ skipUnreviewed: false }));
    expect(loadRunPreferences('en').skipUnreviewed).toBe(false);
  });

  it('starts on the preset of the UI language when nothing valid is stored', () => {
    expect(loadRunPreferences('ja').preset).toBe('review_ja');
    expect(loadRunPreferences('en').preset).toBe('review_en');
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ preset: 'nope', model: 'sonnet' }));
    expect(loadRunPreferences('ja')).toEqual({ preset: 'review_ja', model: 'sonnet', customPrompt: '', skipUnreviewed: true });
    localStorage.setItem(RUN_PREFERENCES_KEY, 'not json');
    expect(loadRunPreferences('ja').preset).toBe('review_ja');
  });

  it('keeps a valid stored preset whatever the language', () => {
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ preset: 'review_en', model: 'opus' }));
    expect(loadRunPreferences('ja').preset).toBe('review_en');
  });

  it('falls back per field for an invalid value', () => {
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ preset: 'nope', model: 'sonnet', customPrompt: 7 }));
    expect(loadRunPreferences('en')).toEqual({ preset: 'review_en', model: 'sonnet', customPrompt: '', skipUnreviewed: true });
  });

  it('is the default for malformed JSON or a non-object', () => {
    localStorage.setItem(RUN_PREFERENCES_KEY, 'not json');
    expect(loadRunPreferences('en')).toEqual(DEFAULT_RUN_PREFERENCES);
    localStorage.setItem(RUN_PREFERENCES_KEY, '42');
    expect(loadRunPreferences('en')).toEqual(DEFAULT_RUN_PREFERENCES);
  });

  it('never throws when localStorage.getItem itself throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadRunPreferences('en')).toEqual(DEFAULT_RUN_PREFERENCES);
    spy.mockRestore();
  });
});

describe('saveRunPreferences', () => {
  it('never throws when localStorage.setItem itself throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    expect(() => saveRunPreferences(DEFAULT_RUN_PREFERENCES)).not.toThrow();
    spy.mockRestore();
  });
});
