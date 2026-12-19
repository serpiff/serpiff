// @vitest-environment happy-dom
//
// `localStorage`-dependent tests for `lspTrustDismissed.ts` — same
// convention `lspDismissed.dom.test.ts` already uses (see that file's own
// header comment).

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addKeptOffTrustSession,
  loadKeptOffTrustSessions,
  persistKeptOffTrustSessions,
  removeKeptOffTrustSession,
} from './lspTrustDismissed';

beforeEach(() => {
  localStorage.clear();
});

describe('loadKeptOffTrustSessions', () => {
  it('is empty when nothing is stored', () => {
    expect(loadKeptOffTrustSessions()).toEqual(new Set());
  });

  it('reads back a previously stored set', () => {
    localStorage.setItem('serpiff-lsp-trust-kept-off-sessions', JSON.stringify([1, 2]));
    expect(loadKeptOffTrustSessions()).toEqual(new Set([1, 2]));
  });

  it('ignores a non-array value', () => {
    localStorage.setItem('serpiff-lsp-trust-kept-off-sessions', JSON.stringify({ 1: true }));
    expect(loadKeptOffTrustSessions()).toEqual(new Set());
  });

  it('drops non-number entries from an otherwise valid array', () => {
    localStorage.setItem('serpiff-lsp-trust-kept-off-sessions', JSON.stringify([1, 'two', null]));
    expect(loadKeptOffTrustSessions()).toEqual(new Set([1]));
  });

  it('ignores malformed JSON rather than throwing', () => {
    localStorage.setItem('serpiff-lsp-trust-kept-off-sessions', 'not json');
    expect(loadKeptOffTrustSessions()).toEqual(new Set());
  });

  it('never throws when localStorage.getItem itself throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadKeptOffTrustSessions()).toEqual(new Set());
    spy.mockRestore();
  });
});

describe('persistKeptOffTrustSessions', () => {
  it('writes the set so it reads back the same', () => {
    persistKeptOffTrustSessions(new Set([1, 2]));
    expect(loadKeptOffTrustSessions()).toEqual(new Set([1, 2]));
  });

  it('never throws when localStorage.setItem itself throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    expect(() => persistKeptOffTrustSessions(new Set([1]))).not.toThrow();
    spy.mockRestore();
  });
});

describe('addKeptOffTrustSession', () => {
  it('adds the session to an empty set and persists it', () => {
    const result = addKeptOffTrustSession(new Set(), 1);
    expect(result).toEqual(new Set([1]));
    expect(loadKeptOffTrustSessions()).toEqual(new Set([1]));
  });

  it('is idempotent for the same session', () => {
    const once = addKeptOffTrustSession(new Set(), 1);
    const again = addKeptOffTrustSession(once, 1);
    expect(again).toEqual(new Set([1]));
  });

  it('never throws when localStorage.setItem itself throws, and still returns the updated set', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    const result = addKeptOffTrustSession(new Set(), 1);
    expect(result).toEqual(new Set([1]));
    spy.mockRestore();
  });

  it('accumulates across sequential calls chained on the returned set, even when every write fails', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    let keptOff = new Set<number>();
    keptOff = addKeptOffTrustSession(keptOff, 1);
    keptOff = addKeptOffTrustSession(keptOff, 2);
    expect(keptOff).toEqual(new Set([1, 2]));
    spy.mockRestore();
  });
});

describe('removeKeptOffTrustSession', () => {
  it('removes the session and persists it', () => {
    const result = removeKeptOffTrustSession(new Set([1, 2]), 1);
    expect(result).toEqual(new Set([2]));
    expect(loadKeptOffTrustSessions()).toEqual(new Set([2]));
  });

  it('is a no-op (still persisted) for a session that was never kept off', () => {
    const result = removeKeptOffTrustSession(new Set([2]), 1);
    expect(result).toEqual(new Set([2]));
  });

  it('never throws when localStorage.setItem itself throws, and still returns the updated set', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    const result = removeKeptOffTrustSession(new Set([1]), 1);
    expect(result).toEqual(new Set());
    spy.mockRestore();
  });
});
