// @vitest-environment happy-dom
//
// `windowFocusListener` (Issue #902, docs/design.md §7「ウィンドウのフォーカスでの取り直し」): every
// window `focus` refetches a stale `refetchOnWindowFocus` query, not only the first; a `focus` while
// the page is hidden does not; and no blur is reported, so polling keeps running while unfocused.

import { QueryClient, QueryObserver, focusManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { windowFocusListener } from './windowFocus';

let qc: QueryClient;
let unsubscribe: () => void = () => {};
const fetcher = vi.fn<() => Promise<number>>();

const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
};
const focus = () => window.dispatchEvent(new Event('focus'));
const flush = () => vi.advanceTimersByTimeAsync(0);

const observe = (options: { refetchInterval?: number } = {}) => {
  const observer = new QueryObserver(qc, {
    queryKey: ['q'],
    queryFn: fetcher,
    refetchOnWindowFocus: true,
    ...options,
  });
  unsubscribe = observer.subscribe(() => {});
};

beforeEach(async () => {
  vi.useFakeTimers();
  fetcher.mockReset();
  fetcher.mockResolvedValue(1);
  focusManager.setEventListener(windowFocusListener);
  qc = new QueryClient();
  qc.mount();
});

afterEach(() => {
  unsubscribe();
  qc.unmount();
  vi.useRealTimers();
  delete (document as unknown as { visibilityState?: string }).visibilityState;
  focusManager.setFocused(undefined);
});

describe('windowFocusListener', () => {
  it('refetches a stale query on every window focus, not only the first', async () => {
    observe();
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    focus();
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(2);
    focus();
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('does not refetch on a focus while the page is hidden', async () => {
    observe();
    await flush();
    setVisibility('hidden');
    await flush();
    focus();
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not turn focused off on focus and blur, so a polling query keeps polling', async () => {
    observe({ refetchInterval: 1000 });
    await flush();
    focus();
    window.dispatchEvent(new Event('blur'));
    await flush();
    expect(focusManager.isFocused()).toBe(true);
    const before = fetcher.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(before + 3);
  });
});
