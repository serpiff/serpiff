import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShikiLine } from './diffText';
import type { HighlightMessage, HighlightResponse } from './highlightProtocol';

class FakeWorker {
  static instances: FakeWorker[] = [];
  static throwOnConstruct = false;
  sent: HighlightMessage[] = [];
  terminated = false;
  onmessage: ((e: { data: HighlightResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;

  constructor() {
    if (FakeWorker.throwOnConstruct) throw new Error('blocked');
    FakeWorker.instances.push(this);
  }
  postMessage(m: HighlightMessage) {
    this.sent.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: HighlightResponse) {
    this.onmessage?.({ data });
  }
}

const line = (s: string): ShikiLine => [{ content: s }];

// The module keeps its worker and failure latch in module state, so each test
// loads a fresh copy.
async function load() {
  vi.resetModules();
  return import('./highlighter');
}
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  FakeWorker.instances = [];
  FakeWorker.throwOnConstruct = false;
  vi.stubGlobal('Worker', FakeWorker);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('streamTokens', () => {
  it('delivers chunks in order and sends the request', async () => {
    const { streamTokens } = await load();
    const chunks: [number, ShikiLine[], boolean][] = [];
    streamTokens('a\nb', 'tsx', 'light', (s, t, d) => chunks.push([s, t, d]), () => chunks.push([-1, [], true]));
    const w = FakeWorker.instances[0]!;
    const req = w.sent[0]!;
    expect(req).toMatchObject({ type: 'highlight', text: 'a\nb', lang: 'tsx', theme: 'light' });
    const id = (req as { id: number }).id;
    w.reply({ id, start: 0, tokens: [line('a')], done: false });
    w.reply({ id, start: 1, tokens: [line('b')], done: true });
    expect(chunks).toEqual([
      [0, [line('a')], false],
      [1, [line('b')], true],
    ]);
  });

  it('stops callbacks after cancel and tells the worker', async () => {
    const { streamTokens } = await load();
    const onChunk = vi.fn();
    const onFail = vi.fn();
    const cancel = streamTokens('a', 'tsx', 'dark', onChunk, onFail);
    const w = FakeWorker.instances[0]!;
    const id = (w.sent[0] as { id: number }).id;
    cancel();
    expect(w.sent[1]).toEqual({ type: 'cancel', id });
    w.reply({ id, start: 0, tokens: [line('a')], done: true });
    w.onerror?.();
    await flush();
    expect(onChunk).not.toHaveBeenCalled();
    expect(onFail).not.toHaveBeenCalled();
    cancel(); // idempotent: no second cancel message
    expect(w.sent).toHaveLength(2);
  });

  it('does not send cancel for a stream that already finished', async () => {
    const { streamTokens } = await load();
    const cancel = streamTokens('a', 'tsx', 'dark', () => {}, () => {});
    const w = FakeWorker.instances[0]!;
    w.reply({ id: (w.sent[0] as { id: number }).id, start: 0, tokens: [line('a')], done: true });
    cancel();
    expect(w.sent).toHaveLength(1);
  });

  it('reports a worker error for that stream only', async () => {
    const { streamTokens } = await load();
    const f1 = vi.fn();
    const f2 = vi.fn();
    streamTokens('a', 'tsx', 'dark', () => {}, f1);
    streamTokens('b', 'tsx', 'dark', () => {}, f2);
    const w = FakeWorker.instances[0]!;
    w.reply({ id: (w.sent[0] as { id: number }).id, error: 'bad' });
    expect(f1).toHaveBeenCalledTimes(1);
    expect(f2).not.toHaveBeenCalled();
  });

  for (const event of ['onerror', 'onmessageerror'] as const) {
    it(`fails every in-flight stream once on ${event}, then latches`, async () => {
      const { streamTokens } = await load();
      const fails = [vi.fn(), vi.fn()];
      const done = vi.fn();
      streamTokens('a', 'tsx', 'dark', done, fails[0]!);
      streamTokens('b', 'tsx', 'dark', done, fails[1]!);
      const w = FakeWorker.instances[0]!;
      w[event]?.();
      w[event]?.();
      expect(fails[0]).toHaveBeenCalledTimes(1);
      expect(fails[1]).toHaveBeenCalledTimes(1);
      expect(w.terminated).toBe(true);

      // After the latch, new requests fail asynchronously and create no worker.
      const late = vi.fn();
      streamTokens('c', 'tsx', 'dark', done, late);
      expect(late).not.toHaveBeenCalled();
      await flush();
      expect(late).toHaveBeenCalledTimes(1);
      expect(FakeWorker.instances).toHaveLength(1);
      expect(done).not.toHaveBeenCalled();
    });
  }

  it('fails asynchronously for null lang and empty text, without a worker', async () => {
    const { streamTokens } = await load();
    const f1 = vi.fn();
    const f2 = vi.fn();
    streamTokens('a', null, 'dark', () => {}, f1);
    streamTokens('', 'tsx', 'dark', () => {}, f2);
    expect(f1).not.toHaveBeenCalled();
    await flush();
    expect(f1).toHaveBeenCalledTimes(1);
    expect(f2).toHaveBeenCalledTimes(1);
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it('does not call onFail for a failure that was cancelled first', async () => {
    const { streamTokens } = await load();
    const f = vi.fn();
    streamTokens('a', null, 'dark', () => {}, f)();
    await flush();
    expect(f).not.toHaveBeenCalled();
  });

  it('fails (without throwing) when the Worker constructor throws, and leaves nothing registered', async () => {
    FakeWorker.throwOnConstruct = true;
    const { streamTokens } = await load();
    const f = vi.fn();
    expect(() => streamTokens('a', 'tsx', 'dark', () => {}, f)).not.toThrow();
    await flush();
    expect(f).toHaveBeenCalledTimes(1);

    // A later worker failure must not reach the stream that never got registered.
    FakeWorker.throwOnConstruct = false;
    const g = vi.fn();
    streamTokens('b', 'tsx', 'dark', () => {}, g);
    FakeWorker.instances[0]!.onerror?.();
    expect(g).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('tokenizeLines', () => {
  it('joins the chunks into all lines', async () => {
    const { tokenizeLines } = await load();
    const p = tokenizeLines('a\nb\nc', 'tsx', 'light');
    const w = FakeWorker.instances[0]!;
    const id = (w.sent[0] as { id: number }).id;
    w.reply({ id, start: 0, tokens: [line('a'), line('b')], done: false });
    w.reply({ id, start: 2, tokens: [line('c')], done: true });
    expect(await p).toEqual([line('a'), line('b'), line('c')]);
  });

  it('resolves null on failure and never rejects', async () => {
    const { tokenizeLines } = await load();
    expect(await tokenizeLines('a', null, 'light')).toBeNull();
    const p = tokenizeLines('a', 'tsx', 'light');
    const w = FakeWorker.instances[0]!;
    w.reply({ id: (w.sent[0] as { id: number }).id, error: 'x' });
    expect(await p).toBeNull();
  });
});

describe('tokenizeLines with an AbortSignal', () => {
  it('does not start when already aborted', async () => {
    const { tokenizeLines } = await load();
    const abort = new AbortController();
    abort.abort();
    void tokenizeLines('a', 'tsx', 'light', abort.signal);
    await flush();
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it('cancels the worker job on abort and never settles', async () => {
    const { tokenizeLines } = await load();
    const abort = new AbortController();
    const settled = vi.fn();
    void tokenizeLines('a', 'tsx', 'light', abort.signal).then(settled);
    const w = FakeWorker.instances[0]!;
    const id = (w.sent[0] as { id: number }).id;
    abort.abort();
    expect(w.sent[1]).toEqual({ type: 'cancel', id });
    w.reply({ id, start: 0, tokens: [line('a')], done: true });
    await flush();
    expect(settled).not.toHaveBeenCalled();
  });

  it('is unaffected by abort after the result arrived', async () => {
    const { tokenizeLines } = await load();
    const abort = new AbortController();
    const p = tokenizeLines('a', 'tsx', 'light', abort.signal);
    const w = FakeWorker.instances[0]!;
    w.reply({ id: (w.sent[0] as { id: number }).id, start: 0, tokens: [line('a')], done: true });
    expect(await p).toEqual([line('a')]);
    abort.abort();
    expect(w.sent).toHaveLength(1);
  });
});
