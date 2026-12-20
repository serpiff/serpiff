// @vitest-environment happy-dom
//
// `localStorage`-dependent tests for `lspDismissed.ts` — everything else in
// this app is pure and runs under the app-wide `node` environment
// (`web/vite.config.ts`); this file opts into `happy-dom` per-file via the
// `@vitest-environment` pragma, same convention as `markdownUrls.dom.test.ts`.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { addDismissedLspLanguage, loadDismissedLspLanguages, persistDismissedLspLanguages } from './lspDismissed';

beforeEach(() => {
  localStorage.clear();
});

describe('loadDismissedLspLanguages', () => {
  it('is empty when nothing is stored', () => {
    expect(loadDismissedLspLanguages()).toEqual(new Set());
  });

  it('reads back a previously stored set', () => {
    localStorage.setItem('serpiff-dismissed-lsp-languages', JSON.stringify(['go']));
    expect(loadDismissedLspLanguages()).toEqual(new Set(['go']));
  });

  it('ignores a non-array value', () => {
    localStorage.setItem('serpiff-dismissed-lsp-languages', JSON.stringify({ go: true }));
    expect(loadDismissedLspLanguages()).toEqual(new Set());
  });

  it('drops non-string entries from an otherwise valid array', () => {
    localStorage.setItem('serpiff-dismissed-lsp-languages', JSON.stringify(['go', 42, null]));
    expect(loadDismissedLspLanguages()).toEqual(new Set(['go']));
  });

  it('ignores malformed JSON rather than throwing', () => {
    localStorage.setItem('serpiff-dismissed-lsp-languages', 'not json');
    expect(loadDismissedLspLanguages()).toEqual(new Set());
  });

  it('never throws when localStorage.getItem itself throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadDismissedLspLanguages()).toEqual(new Set());
    spy.mockRestore();
  });
});

describe('persistDismissedLspLanguages', () => {
  it('writes the set so it reads back the same', () => {
    persistDismissedLspLanguages(new Set(['go', 'typescript']));
    expect(loadDismissedLspLanguages()).toEqual(new Set(['go', 'typescript']));
  });

  it('never throws when localStorage.setItem itself throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    expect(() => persistDismissedLspLanguages(new Set(['go']))).not.toThrow();
    spy.mockRestore();
  });
});

describe('addDismissedLspLanguage', () => {
  it('adds the language to an empty set and persists it', () => {
    const result = addDismissedLspLanguage(new Set(), 'go');
    expect(result).toEqual(new Set(['go']));
    expect(loadDismissedLspLanguages()).toEqual(new Set(['go']));
  });

  it('is idempotent for the same language', () => {
    const once = addDismissedLspLanguage(new Set(), 'go');
    const again = addDismissedLspLanguage(once, 'go');
    expect(again).toEqual(new Set(['go']));
  });

  it('never throws when localStorage.setItem itself throws, and still returns the updated set', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    const result = addDismissedLspLanguage(new Set(), 'go');
    expect(result).toEqual(new Set(['go']));
    spy.mockRestore();
  });

  it('accumulates across sequential calls chained on the returned set, even when every write fails', () => {
    // Review fix, Issue #130 stage 1: the previous implementation
    // re-read `localStorage` on every dismissal instead of building on the
    // caller's own in-memory set — dismissing Go, then TypeScript, would
    // silently drop Go the moment its own write had failed (the stored set
    // was still empty, so the second dismissal reloaded that empty set and
    // persisted `{typescript}` alone). Building the next set from `prev`
    // (exactly how `store.ts`'s `dismissLspLanguage` action calls this)
    // must keep both regardless of write failures.
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    let dismissed = new Set<string>();
    dismissed = addDismissedLspLanguage(dismissed, 'go');
    dismissed = addDismissedLspLanguage(dismissed, 'typescript');
    expect(dismissed).toEqual(new Set(['go', 'typescript']));
    spy.mockRestore();
  });
});
