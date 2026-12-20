import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  collectEntries,
  MAX_JSON_BYTES,
  replaceUnpairedSurrogates,
  startAppLocalStorageSync,
  toWellFormed,
} from './appLocalStorageSync';

class FakeStorage {
  data = new Map<string, string>();
  throws = false;
  get length() {
    if (this.throws) throw new Error('denied');
    return this.data.size;
  }
  key(i: number) {
    return [...this.data.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.delete(k);
    this.data.set(k, v);
  }
}

class FakeTarget {
  listeners = new Set<() => void>();
  addEventListener(_t: 'pagehide', l: () => void) {
    this.listeners.add(l);
  }
  removeEventListener(_t: 'pagehide', l: () => void) {
    this.listeners.delete(l);
  }
  pagehide() {
    for (const l of [...this.listeners]) l();
  }
}

let storage: FakeStorage;
let target: FakeTarget;
let send: ReturnType<typeof vi.fn<(entries: string) => Promise<void>>>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  storage = new FakeStorage();
  target = new FakeTarget();
  send = vi.fn(() => Promise.resolve());
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const start = () => startAppLocalStorageSync({ storage, send, target });
const tick = () => vi.advanceTimersByTimeAsync(1000);

describe('appLocalStorageSync', () => {
  it('sends once, then only when the entries change', async () => {
    storage.setItem('serpiff-a', '1');
    start();
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith('{"serpiff-a":"1"}');
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    storage.setItem('serpiff-a', '2');
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('{"serpiff-a":"2"}');
  });

  it('ignores keys without the prefix', async () => {
    storage.setItem('other', 'x');
    storage.setItem('serpiff-a', '1');
    start();
    await tick();
    expect(send).toHaveBeenLastCalledWith('{"serpiff-a":"1"}');
    storage.setItem('other', 'y');
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('gives the same string whatever the insertion order', () => {
    const a = new FakeStorage();
    a.setItem('serpiff-b', '2');
    a.setItem('serpiff-a', '1');
    const b = new FakeStorage();
    b.setItem('serpiff-a', '1');
    b.setItem('serpiff-b', '2');
    expect(collectEntries(a)).toBe(collectEntries(b));
    expect(collectEntries(a)).toBe('{"serpiff-a":"1","serpiff-b":"2"}');
  });

  it('sends on pagehide when changed', async () => {
    start();
    await tick();
    send.mockClear();
    storage.setItem('serpiff-a', '1');
    target.pagehide();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends one at a time, and only the latest after a slow send', async () => {
    let finish!: () => void;
    send.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    storage.setItem('serpiff-a', '1');
    start();
    await tick();
    storage.setItem('serpiff-a', '2');
    await tick();
    storage.setItem('serpiff-a', '3');
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('{"serpiff-a":"3"}');
  });

  it('sends exactly 1 MiB but not one byte more', async () => {
    const overhead = new TextEncoder().encode('{"serpiff-a":""}').length;
    storage.setItem('serpiff-a', 'x'.repeat(MAX_JSON_BYTES - overhead));
    start();
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    storage.setItem('serpiff-a', 'x'.repeat(MAX_JSON_BYTES - overhead + 1));
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns once per excursion over the limit, even when the content changes', async () => {
    storage.setItem('serpiff-a', 'x'.repeat(MAX_JSON_BYTES));
    start();
    await tick();
    storage.setItem('serpiff-a', 'y'.repeat(MAX_JSON_BYTES));
    await tick();
    expect(warn).toHaveBeenCalledTimes(1);
    storage.setItem('serpiff-a', 'ok');
    await tick();
    storage.setItem('serpiff-a', 'z'.repeat(MAX_JSON_BYTES));
    await tick();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('does not send over 1 MiB and warns once', async () => {
    storage.setItem('serpiff-a', 'x'.repeat(MAX_JSON_BYTES));
    start();
    await tick();
    await tick();
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    storage.setItem('serpiff-a', 'small');
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('counts bytes, not UTF-16 units', async () => {
    storage.setItem('serpiff-a', 'あ'.repeat(400_000));
    start();
    await tick();
    expect(send).not.toHaveBeenCalled();
  });

  it('retries a failed send on the next tick and logs the same failure once', async () => {
    send.mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom'));
    storage.setItem('serpiff-a', '1');
    start();
    await tick();
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    await tick();
    expect(send).toHaveBeenCalledTimes(3);
    await tick();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('sends a different content at once after a failed send', async () => {
    let fail!: (e: Error) => void;
    send.mockImplementationOnce(() => new Promise<void>((_, rej) => (fail = rej)));
    storage.setItem('serpiff-a', '1');
    start();
    await tick();
    storage.setItem('serpiff-a', '2');
    await tick();
    fail(new Error('boom'));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('{"serpiff-a":"2"}');
  });

  it('does not send the waiting content when stopped during a send', async () => {
    let finish!: () => void;
    send.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    storage.setItem('serpiff-a', '1');
    const stop = start();
    await tick();
    storage.setItem('serpiff-a', '2');
    await tick();
    stop();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends the latest on pagehide at once even while a send is in flight', async () => {
    let finish!: () => void;
    send.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    storage.setItem('serpiff-a', '1');
    start();
    await tick();
    storage.setItem('serpiff-a', '2');
    await tick();
    storage.setItem('serpiff-a', '3');
    target.pagehide();
    // Synchronously: nothing may wait for a task.
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('{"serpiff-a":"3"}');
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps pairs and replaces the unpaired halves in the fallback', () => {
    expect(replaceUnpairedSurrogates('a😀b')).toBe('a😀b');
    expect(replaceUnpairedSurrogates('a\ud83db')).toBe('a\uFFFDb');
    expect(replaceUnpairedSurrogates('a\ude00b')).toBe('a\uFFFDb');
    expect(replaceUnpairedSurrogates('ab\ud83d')).toBe('ab\uFFFD');
    expect(replaceUnpairedSurrogates('\ude00\ud83d')).toBe('\uFFFD\uFFFD');
  });

  it('replaces unpaired surrogates without touching the storage', async () => {
    expect(toWellFormed('a\ud800b\udc00c')).toBe('a�b�c');
    expect(toWellFormed('😀')).toBe('😀');
    storage.setItem('serpiff-a', 'x\ud83d');
    start();
    await tick();
    expect(send).toHaveBeenLastCalledWith('{"serpiff-a":"x�"}');
    expect(storage.getItem('serpiff-a')).toBe('x\ud83d');
  });

  it('survives a storage that throws', async () => {
    storage.throws = true;
    start();
    await tick();
    expect(send).not.toHaveBeenCalled();
    storage.throws = false;
    storage.setItem('serpiff-a', '1');
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends nothing after being stopped', async () => {
    const stop = start();
    await tick();
    send.mockClear();
    stop();
    storage.setItem('serpiff-a', '1');
    await tick();
    target.pagehide();
    expect(send).not.toHaveBeenCalled();
    expect(target.listeners.size).toBe(0);
  });
});
