// @vitest-environment happy-dom
//
// The microphone of chat voice input (docs/design.md §82): `getUserMedia` and the audio context are stand-ins; what is checked is
// the conversion on the way, the limit, and that stopping lets the microphone go.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canRecord, startRecording } from './voiceRecorder';

class FakeNode {
  connect = vi.fn();
  disconnect = vi.fn();
  gain = { value: 1 };
  onaudioprocess: ((e: unknown) => void) | null = null;
}

class FakeContext {
  static last: FakeContext;
  sampleRate = 48000;
  state = 'running';
  destination = {};
  processor = new FakeNode();
  close = vi.fn(() => Promise.resolve());
  resume = vi.fn(() => Promise.resolve());
  constructor() {
    FakeContext.last = this;
  }
  createMediaStreamSource() {
    return new FakeNode();
  }
  createGain() {
    return new FakeNode();
  }
  createScriptProcessor() {
    return this.processor;
  }
}

const track = { stop: vi.fn() };
let getUserMedia: ReturnType<typeof vi.fn>;

beforeEach(() => {
  track.stop.mockReset();
  getUserMedia = vi.fn(() => Promise.resolve({ getTracks: () => [track] }));
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  vi.stubGlobal('AudioContext', FakeContext);
  vi.stubGlobal('window', Object.assign(window, { AudioContext: FakeContext }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const block = (value: number, length = 2048) => ({ inputBuffer: { getChannelData: () => new Float32Array(length).fill(value) } });

describe('startRecording', () => {
  it('is only possible where the page has getUserMedia', () => {
    expect(canRecord()).toBe(true);
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    expect(canRecord()).toBe(false);
  });

  it('asks for one channel of audio, and gives 16 kHz s16le when stopped, letting the microphone go', async () => {
    const levels: number[] = [];
    const rec = await startRecording({ onLevel: (l) => levels.push(l) });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: { channelCount: 1 } });
    const processor = FakeContext.last.processor;
    // 48 kHz: 3 input samples make 1 output sample; 3 blocks of 2048 samples are 6144 → 2048 samples → 4096 bytes.
    for (let i = 0; i < 3; i++) processor.onaudioprocess!(block(0.5));
    expect(levels.length).toBe(3);
    expect(levels[0]).toBeGreaterThan(0);
    expect(track.stop).not.toHaveBeenCalled();

    const pcm = await rec.stop();
    expect(pcm.length).toBe(4096);
    expect(new DataView(pcm.buffer).getInt16(0, true)).toBe(16384);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeContext.last.close).toHaveBeenCalled();
    // What comes after the stop is not kept, and a second stop is harmless.
    processor.onaudioprocess?.(block(0.5));
    expect((await rec.stop()).length).toBe(4096);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps no more than three minutes', async () => {
    const rec = await startRecording();
    const processor = FakeContext.last.processor;
    // 190 seconds of 48 kHz audio in 1-second blocks.
    for (let i = 0; i < 190; i++) processor.onaudioprocess!(block(0.1, 48000));
    const pcm = await rec.stop();
    expect(pcm.length).toBe(180 * 16000 * 2);
  });

  it('throws the audio away on cancel and lets the microphone go', async () => {
    const rec = await startRecording();
    FakeContext.last.processor.onaudioprocess!(block(0.5));
    rec.cancel();
    expect(track.stop).toHaveBeenCalled();
    expect((await rec.stop()).length).toBe(0);
  });

  it('passes the refusal on as it is, with nothing left open', async () => {
    const denied = Object.assign(new Error('no'), { name: 'NotAllowedError' });
    getUserMedia.mockRejectedValue(denied);
    await expect(startRecording()).rejects.toBe(denied);
  });

  it('keeps the last, unfinished sample the resampler holds', async () => {
    const rec = await startRecording();
    // 4 input samples at 48 kHz: one whole output sample and one third of the next.
    FakeContext.last.processor.onaudioprocess!(block(0.5, 4));
    expect((await rec.stop()).length).toBe(4);
  });

  it('does not wait for a suspended context that never resumes', async () => {
    vi.useFakeTimers();
    class Stuck extends FakeContext {
      state = 'suspended';
      resume = vi.fn(() => new Promise<void>(() => undefined));
    }
    vi.stubGlobal('AudioContext', Stuck);
    Object.assign(window, { AudioContext: Stuck });
    const started = startRecording();
    await vi.advanceTimersByTimeAsync(2500);
    await expect(started).resolves.toBeDefined();
    vi.useRealTimers();
  });

  it('asks the worklet for what it holds on stop, and goes on after a moment if it does not answer', async () => {
    const posted: unknown[] = [];
    let port: { onmessage: ((e: { data: unknown }) => void) | null } = { onmessage: null };
    let answer = true;
    class FakeWorkletNode extends FakeNode {
      port = (port = {
        onmessage: null,
        postMessage: (m: unknown) => {
          posted.push(m);
          if (m === 'flush' && answer) {
            port.onmessage?.({ data: new Float32Array(30).fill(0.5) });
            port.onmessage?.({ data: 'flushed' });
          }
        },
      } as typeof port);
    }
    class WorkletContext extends FakeContext {
      audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
    }
    vi.stubGlobal('AudioContext', WorkletContext);
    Object.assign(window, { AudioContext: WorkletContext });
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
    const rec = await startRecording();
    port.onmessage?.({ data: new Float32Array(300).fill(0.5) });
    const pcm = await rec.stop();
    expect(posted).toEqual(['flush']);
    // 330 input samples at 48 kHz: 110 output samples, 220 bytes.
    expect(pcm.length).toBe(220);

    answer = false;
    vi.useFakeTimers();
    const rec2 = await startRecording();
    const stopped = rec2.stop();
    await vi.advanceTimersByTimeAsync(400);
    await expect(stopped).resolves.toBeDefined();
    vi.useRealTimers();
  });

  it('lets the microphone go when the audio context cannot be made', async () => {
    vi.stubGlobal('AudioContext', undefined);
    Object.assign(window, { AudioContext: undefined, webkitAudioContext: undefined });
    await expect(startRecording()).rejects.toThrow();
    expect(track.stop).toHaveBeenCalled();
  });
});
