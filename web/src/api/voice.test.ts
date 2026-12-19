import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { deleteVoiceModel, downloadPercent, parseVoiceModelStatus, resetVoiceWatch, startVoiceModel, transcribe, watchVoiceModel } from './voice';
import type { VoiceModelStatus } from './voice';

afterEach(() => {
  vi.useRealTimers();
  resetVoiceWatch();
  vi.unstubAllGlobals();
});

describe('parseVoiceModelStatus', () => {
  it('reads the four states, each with the name the server gives the model, and nothing else', () => {
    const model = 'Whisper large-v3-turbo Q8_0';
    expect(parseVoiceModelStatus({ state: 'absent', total: 5, model })).toEqual({ state: 'absent', total: 5, model });
    expect(parseVoiceModelStatus({ state: 'downloading', received: 2, total: 5, model })).toEqual({ state: 'downloading', received: 2, total: 5, model });
    expect(parseVoiceModelStatus({ state: 'ready', model })).toEqual({ state: 'ready', model });
    expect(parseVoiceModelStatus({ state: 'failed', error: 'x', model })).toEqual({ state: 'failed', error: 'x', model });
    expect(parseVoiceModelStatus({ state: 'ready' })).toEqual({ state: 'ready', model: '' });
    expect(parseVoiceModelStatus({ state: 'other' })).toBeNull();
    expect(parseVoiceModelStatus({ auto_view_generated: true })).toBeNull();
    expect(parseVoiceModelStatus(null)).toBeNull();
  });
});

describe('downloadPercent', () => {
  it('is whole percent, kept in 0 … 100', () => {
    expect(downloadPercent({ received: 37, total: 100 })).toBe(37);
    expect(downloadPercent({ received: 999, total: 1000 })).toBe(99);
    expect(downloadPercent({ received: 5, total: 0 })).toBe(0);
    expect(downloadPercent({ received: 500, total: 100 })).toBe(100);
  });
});

describe('transcribe', () => {
  it('posts the bytes with the voice header and reads the text', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ text: 'こんにちは' }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const pcm = new Uint8Array([1, 2, 3, 4]);
    await expect(transcribe(pcm, controller.signal)).resolves.toBe('こんにちは');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/voice/transcribe');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(pcm);
    expect(init.signal).toBe(controller.signal);
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/octet-stream', 'X-Serpiff-Voice': '1' });
  });

  it('puts the code of a 409 on the error', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: 'not downloaded', code: 'voice_model_missing' }), { status: 409 }))));
    const err = await transcribe(new Uint8Array(2)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).code).toBe('voice_model_missing');
  });

  it('lets an abort come out as it is', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new DOMException('aborted', 'AbortError'))));
    controller.abort();
    const err = await transcribe(new Uint8Array(2), controller.signal).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ApiError);
    expect((err as DOMException).name).toBe('AbortError');
  });
});

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 1;
  closed = false;
  listeners = new Map<string, (e: unknown) => void>();
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, cb: (e: unknown) => void) {
    this.listeners.set(name, cb);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  status(s: VoiceModelStatus) {
    this.listeners.get('status')?.({ data: JSON.stringify(s) });
  }
}

describe('watchVoiceModel', () => {
  it('shares one connection, tells a later watcher the latest status, and closes with the last one', async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    const a = vi.fn();
    const b = vi.fn();
    const stopA = watchVoiceModel(a);
    FakeEventSource.instances[0]!.status({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    const stopB = watchVoiceModel(b);
    await Promise.resolve();
    expect(FakeEventSource.instances.length).toBe(1);
    expect(a).toHaveBeenCalledWith({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    expect(b).toHaveBeenCalledWith({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    stopA();
    expect(FakeEventSource.instances[0]!.closed).toBe(false);
    stopB();
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
  });

  it('reads the state again when the browser gave the connection up, and connects again later', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ state: 'absent', total: 5, model: 'Whisper large-v3-turbo Q8_0' }), { status: 200 }))));
    const seen = vi.fn();
    const stop = watchVoiceModel(seen);
    const first = FakeEventSource.instances[0]!;
    first.readyState = 2;
    first.listeners.get('error')?.({});
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveBeenCalledWith({ state: 'absent', total: 5, model: 'Whisper large-v3-turbo Q8_0' });
    expect(FakeEventSource.instances.length).toBe(1);
    await vi.advanceTimersByTimeAsync(3500);
    expect(FakeEventSource.instances.length).toBe(2);
    stop();
  });

  it('hears the answer of a POST / DELETE as the newest state, so a watcher joining later is not told an older one', async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    const first = vi.fn();
    watchVoiceModel(first);
    FakeEventSource.instances[0]!.status({ state: 'absent', total: 9, model: 'Whisper large-v3-turbo Q8_0' });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ state: 'downloading', received: 0, total: 9, model: 'Whisper large-v3-turbo Q8_0' }), { status: 200 }))));
    await startVoiceModel();
    expect(first).toHaveBeenLastCalledWith({ state: 'downloading', received: 0, total: 9, model: 'Whisper large-v3-turbo Q8_0' });
    const late = vi.fn();
    watchVoiceModel(late);
    await Promise.resolve();
    expect(late).toHaveBeenCalledWith({ state: 'downloading', received: 0, total: 9, model: 'Whisper large-v3-turbo Q8_0' });
    expect(late).not.toHaveBeenCalledWith({ state: 'absent', total: 9, model: 'Whisper large-v3-turbo Q8_0' });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ state: 'absent', total: 9, model: 'Whisper large-v3-turbo Q8_0' }), { status: 200 }))));
    await deleteVoiceModel();
    expect(late).toHaveBeenLastCalledWith({ state: 'absent', total: 9, model: 'Whisper large-v3-turbo Q8_0' });
  });

  it.each([
    ['POST', startVoiceModel, { state: 'downloading', received: 0, total: 9, model: 'M' }],
    ['DELETE', deleteVoiceModel, { state: 'absent', total: 9, model: 'M' }],
  ] as const)('does not announce the answer of a %s that an event overtook, and does not replay it either', async (_name, call, answer) => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    const first = vi.fn();
    watchVoiceModel(first);
    let respond: (r: Response) => void = () => undefined;
    const failed: VoiceModelStatus = { state: 'failed', error: 'boom', model: 'M' };
    // The POST / DELETE is held; the re-read GET gives `failed` (what the server holds now).
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        init?.method === 'POST' || init?.method === 'DELETE' ? new Promise<Response>((resolve) => (respond = resolve)) : Promise.resolve(new Response(JSON.stringify(failed), { status: 200 })),
      ),
    );
    const pending = call();
    FakeEventSource.instances[0]!.status(failed);
    respond(new Response(JSON.stringify(answer), { status: 200 }));
    // The caller still gets the answer; only the watchers are not told it.
    expect(await pending).toEqual(answer);
    expect(first).not.toHaveBeenCalledWith(answer);
    await vi.waitFor(() => expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2));
    // The re-read's answer (`failed`) is what the watchers hear last, and what a watcher joining later is told.
    await vi.waitFor(() => expect(first).toHaveBeenLastCalledWith(failed));
    const late = vi.fn();
    watchVoiceModel(late);
    await vi.waitFor(() => expect(late).toHaveBeenLastCalledWith(failed));
    expect(late).not.toHaveBeenCalledWith(answer);
  });

  it('reads the state again when an older first event overtook the answer, so a watcher joining later is not told "absent"', async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    const first = vi.fn();
    watchVoiceModel(first);
    let respondPost: (r: Response) => void = () => undefined;
    let respondGet: (r: Response) => void = () => undefined;
    const downloading: VoiceModelStatus = { state: 'downloading', received: 0, total: 9, model: 'M' };
    const absent: VoiceModelStatus = { state: 'absent', total: 9, model: 'M' };
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((resolve) => (init?.method === 'POST' ? (respondPost = resolve) : (respondGet = resolve))));
    vi.stubGlobal('fetch', fetchMock);
    const pending = startVoiceModel();
    FakeEventSource.instances[0]!.status(absent);
    respondPost(new Response(JSON.stringify(downloading), { status: 200 }));
    expect(await pending).toEqual(downloading);
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(2));
    // The read is still on its way: a watcher joining now is replayed nothing (not the older `absent`).
    const late = vi.fn();
    watchVoiceModel(late);
    await Promise.resolve();
    expect(late).not.toHaveBeenCalled();
    respondGet(new Response(JSON.stringify(downloading), { status: 200 }));
    await vi.waitFor(() => expect(late).toHaveBeenLastCalledWith(downloading));
    await vi.waitFor(() => expect(first).toHaveBeenLastCalledWith(downloading));
    expect(late).not.toHaveBeenCalledWith(absent);
  });

  it('does not announce the re-read when an event came while it was on its way', async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    const first = vi.fn();
    watchVoiceModel(first);
    let respondPost: (r: Response) => void = () => undefined;
    let respondGet: (r: Response) => void = () => undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((resolve) => (init?.method === 'POST' ? (respondPost = resolve) : (respondGet = resolve))));
    vi.stubGlobal('fetch', fetchMock);
    const pending = startVoiceModel();
    FakeEventSource.instances[0]!.status({ state: 'absent', total: 9, model: 'M' });
    respondPost(new Response(JSON.stringify({ state: 'downloading', received: 0, total: 9, model: 'M' }), { status: 200 }));
    await pending;
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(2));
    const ready: VoiceModelStatus = { state: 'ready', model: 'M' };
    FakeEventSource.instances[0]!.status(ready);
    // Answer the read, and wait until its body has been read, so that it is the decision that drops it (not that it is still on its way).
    const reread = new Response(JSON.stringify({ state: 'downloading', received: 3, total: 9, model: 'M' }), { status: 200 });
    const text = reread.text.bind(reread);
    let bodyRead: () => void = () => undefined;
    const bodyReadDone = new Promise<void>((resolve) => (bodyRead = resolve));
    reread.text = async () => {
      const body = await text();
      bodyRead();
      return body;
    };
    respondGet(reread);
    await bodyReadDone;
    // The body is read: one macrotask lets the rest of the read's microtasks run.
    await new Promise((r) => setTimeout(r, 0));
    expect(first).toHaveBeenLastCalledWith(ready);
    const late = vi.fn();
    watchVoiceModel(late);
    await vi.waitFor(() => expect(late).toHaveBeenLastCalledWith(ready));
    expect(late).not.toHaveBeenCalledWith({ state: 'downloading', received: 3, total: 9, model: 'M' });
  });

  it('does not replay what a closed connection said to a new one', () => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    const stop = watchVoiceModel(vi.fn());
    FakeEventSource.instances[0]!.status({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    stop();
    const late = vi.fn();
    watchVoiceModel(late);
    expect(FakeEventSource.instances.length).toBe(2);
    expect(late).not.toHaveBeenCalled();
  });
});
