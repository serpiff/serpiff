import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TerminalLayout } from '../api/types';
import { createLayoutSync, FOCUS_PUT_DELAY_MS, waitAtMost } from './terminalLayoutSync';

const layout = (active: string): TerminalLayout => ({
  tabs: [{ id: 't1', panes: ['s1'], sizes: [1] }],
  active_tab: active,
  focused: {},
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('createLayoutSync', () => {
  it('sends a structural change at once', async () => {
    const put = vi.fn(() => Promise.resolve());
    const sync = createLayoutSync(put, () => {});
    sync.commit(layout('a'));
    expect(put).toHaveBeenCalledTimes(1);
    await sync.flush();
  });

  it('waits for a focus change, and sends only the last of a run', async () => {
    const put = vi.fn(() => Promise.resolve());
    const sync = createLayoutSync(put, () => {});
    sync.commit(layout('a'), { debounce: true });
    sync.commit(layout('b'), { debounce: true });
    sync.commit(layout('c'), { debounce: true });
    expect(put).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FOCUS_PUT_DELAY_MS);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(layout('c'));
  });

  it('sends one request at a time and then only the latest layout', async () => {
    let release: () => void = () => {};
    const put = vi.fn(() => new Promise<void>((r) => (release = r)));
    const sync = createLayoutSync(put, () => {});
    sync.commit(layout('a'));
    sync.commit(layout('b'));
    sync.commit(layout('c'));
    expect(put).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(put).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenLastCalledWith(layout('c'));
    release();
    await sync.flush();
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('flush sends a waiting change without waiting out the delay', async () => {
    const put = vi.fn(() => Promise.resolve());
    const sync = createLayoutSync(put, () => {});
    sync.commit(layout('a'), { debounce: true });
    await sync.flush();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('reports a failure and keeps going', async () => {
    const put = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    const onError = vi.fn();
    const sync = createLayoutSync(put, onError);
    sync.commit(layout('a'));
    await sync.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    sync.commit(layout('b'));
    await sync.flush();
    expect(put).toHaveBeenCalledTimes(2);
  });
});

describe('waitAtMost', () => {
  it('resolves when the promise does, or after the limit', async () => {
    const done = vi.fn();
    void waitAtMost(new Promise(() => {}), 5000).then(done);
    await vi.advanceTimersByTimeAsync(4999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalled();
    const quick = vi.fn();
    void waitAtMost(Promise.resolve(), 5000).then(quick);
    await vi.advanceTimersByTimeAsync(0);
    expect(quick).toHaveBeenCalled();
  });

  it('settles on a rejection too', async () => {
    const done = vi.fn();
    void waitAtMost(Promise.reject(new Error('x')), 5000).then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });
});
