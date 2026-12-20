import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isReviewOnly, readTabSelection, resetReviewOnlyForTest, writeTabSelection } from './reviewOnly';

function fakeStorage(opts: { throwOnAccess?: boolean } = {}): Storage {
  const data = new Map<string, string>();
  const maybeThrow = () => {
    if (opts.throwOnAccess) throw new DOMException('blocked', 'SecurityError');
  };
  return {
    getItem: (key: string) => {
      maybeThrow();
      return data.has(key) ? data.get(key)! : null;
    },
    setItem: (key: string, value: string) => {
      maybeThrow();
      data.set(key, value);
    },
    removeItem: (key: string) => {
      maybeThrow();
      data.delete(key);
    },
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size;
    },
  };
}

function stub(href: string, storage: Storage = fakeStorage(), win: object = {}) {
  const replaceState = vi.fn();
  vi.stubGlobal('window', win);
  vi.stubGlobal('location', { href });
  vi.stubGlobal('history', { state: null, replaceState });
  vi.stubGlobal('sessionStorage', storage);
  return { replaceState, storage };
}

beforeEach(() => resetReviewOnlyForTest());
afterEach(() => vi.unstubAllGlobals());

describe('isReviewOnly', () => {
  it('is false with no window (the node test environment) and does not throw', () => {
    expect(isReviewOnly()).toBe(false);
  });

  it('picks only=review up, takes it off the address (keeping the rest), and keeps it for a reload', () => {
    const { replaceState, storage } = stub('http://127.0.0.1:3939/?session=7&only=review&token=t#h');
    expect(isReviewOnly()).toBe(true);
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState.mock.calls[0]![2]).toBe('http://127.0.0.1:3939/?session=7&token=t#h');
    // A reload: the address has no `only` any more, the tab still remembers.
    resetReviewOnlyForTest();
    stub('http://127.0.0.1:3939/?session=7&token=t', storage);
    expect(isReviewOnly()).toBe(true);
  });

  it('reads the address once: later calls answer the same without touching it', () => {
    const { replaceState } = stub('http://127.0.0.1:3939/?only=review');
    expect(isReviewOnly()).toBe(true);
    expect(isReviewOnly()).toBe(true);
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  it('is false without it, and takes any other value off the address without effect', () => {
    const none = stub('http://127.0.0.1:3939/?session=7');
    expect(isReviewOnly()).toBe(false);
    expect(none.replaceState).not.toHaveBeenCalled();
    resetReviewOnlyForTest();
    const other = stub('http://127.0.0.1:3939/?only=develop&x=1');
    expect(isReviewOnly()).toBe(false);
    expect(other.replaceState.mock.calls[0]![2]).toBe('http://127.0.0.1:3939/?x=1');
  });

  it('keeps it in memory when sessionStorage throws', () => {
    stub('http://127.0.0.1:3939/?only=review', fakeStorage({ throwOnAccess: true }));
    expect(isReviewOnly()).toBe(true);
  });

  it('never applies in the app window', () => {
    stub('http://127.0.0.1:3939/?only=review&token=t', fakeStorage(), { __TAURI_INTERNALS__: {} });
    expect(isReviewOnly()).toBe(false);
  });
});

describe('the tab selection', () => {
  it('is remembered with the launch token, and only for that token', () => {
    const { storage } = stub('http://127.0.0.1:3939/?token=a');
    writeTabSelection(12);
    expect(readTabSelection()).toBe(12);
    // Another serpiff (another token in the address): the same port may be another serpiff (another database), so it is not used.
    stub('http://127.0.0.1:3939/?token=b', storage);
    expect(readTabSelection()).toBeNull();
  });

  it('uses the stored token on a reload (no token in the address)', () => {
    const storage = fakeStorage();
    storage.setItem('serpiff-token', 'a');
    stub('http://127.0.0.1:3939/', storage);
    writeTabSelection(5);
    expect(readTabSelection()).toBe(5);
    writeTabSelection(null);
    expect(readTabSelection()).toBeNull();
  });

  it('is none for a malformed value or a sessionStorage that throws', () => {
    const { storage } = stub('http://127.0.0.1:3939/');
    storage.setItem('serpiff-review-only-selection', '{"token":null,"id":"x"}');
    expect(readTabSelection()).toBeNull();
    storage.setItem('serpiff-review-only-selection', 'nope');
    expect(readTabSelection()).toBeNull();
    stub('http://127.0.0.1:3939/', fakeStorage({ throwOnAccess: true }));
    expect(readTabSelection()).toBeNull();
    expect(() => writeTabSelection(3)).not.toThrow();
  });
});
