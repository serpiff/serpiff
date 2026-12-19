// Takes the microphone for chat voice input (docs/design.md §82 「作りの分担」): `getUserMedia`, an
// AudioWorklet (a ScriptProcessor where the worklet is not there or does not load), and `voicePcm`'s conversion to
// 16 kHz mono s16. Nothing is kept once `stop` / `cancel` returns: the tracks are stopped, which is what lets
// the microphone go (the indicator of the OS goes out), and the audio context is closed.

import { floatToS16, meterLevel, Resampler, s16leBytes, VOICE_MAX_SAMPLES, VOICE_SAMPLE_RATE } from './voicePcm';

export interface Recording {
  /** Ends the recording and gives what was heard (16 kHz mono s16le); the microphone is released first. */
  stop(): Promise<Uint8Array>;
  /** Ends it and throws the audio away. */
  cancel(): void;
}

export interface RecordingOptions {
  /** The loudness of the latest chunk, 0 … 1 (for the meter); about every 40 ms. */
  onLevel?: (level: number) => void;
}

/** Whether this page can ask for the microphone at all (`navigator.mediaDevices` is only there in a secure context). */
export function canRecord(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/** How long `AudioContext.resume()` is waited for (ms). */
const RESUME_WAIT_MS = 2000;
/** How long the worklet's last block is waited for on stop (ms). */
const FLUSH_WAIT_MS = 300;

/** The worklet's code: it hands the first channel over in blocks of 2048 samples (a render quantum is 128, too small to post). */
const WORKLET_SOURCE = `
class SerpiffVoiceTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.filled = 0;
    // 'flush': what is waiting in the buffer is handed over now, then 'flushed' says there is no more (the messages keep their order).
    this.port.onmessage = (e) => {
      if (e.data !== 'flush') return;
      if (this.filled > 0) this.port.postMessage(this.buffer.slice(0, this.filled));
      this.filled = 0;
      this.port.postMessage('flushed');
    };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer[this.filled++] = channel[i];
        if (this.filled === this.buffer.length) {
          this.port.postMessage(this.buffer.slice(0));
          this.filled = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('serpiff-voice-tap', SerpiffVoiceTap);
`;

type AudioContextCtor = typeof AudioContext;

function audioContextCtor(): AudioContextCtor {
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  const ctor = w.AudioContext ?? w.webkitAudioContext;
  if (ctor === undefined) throw new Error('AudioContext is not available');
  return ctor;
}

/**
 * Asks for the microphone and starts recording. Rejects with the `getUserMedia` error as it is (a `NotAllowedError` is a
 * refusal, a `NotFoundError` is no device); everything started before the failure is let go again.
 */
export async function startRecording(options: RecordingOptions = {}): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
  let context: AudioContext | null = null;
  let tap: { disconnect(): void } | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let closed = false;
  let resampler: Resampler | null = null;
  let flushWorklet: (() => Promise<void>) | null = null;
  const chunks: Int16Array[] = [];
  let samples = 0;
  const release = () => {
    if (closed) return;
    closed = true;
    for (const track of stream.getTracks()) track.stop();
    try {
      source?.disconnect();
      tap?.disconnect();
    } catch {
      // Already disconnected.
    }
    void context?.close().catch(() => undefined);
  };
  try {
    context = new (audioContextCtor())();
    // A context made outside a click can start suspended (autoplay rules); the shortcut's key press counts as a gesture, but resume anyway.
    // It may never answer (a stuck audio device): it is waited for a moment only, and the recording goes on from there.
    if (context.state === 'suspended') await Promise.race([context.resume().catch(() => undefined), new Promise((r) => setTimeout(r, RESUME_WAIT_MS))]);
    resampler = new Resampler(context.sampleRate, VOICE_SAMPLE_RATE);
    const rs = resampler;
    const take = (block: Float32Array) => {
      if (closed) return;
      options.onLevel?.(meterLevel(block));
      // Whatever passes the limit is dropped (the page stops the recording at the limit; this keeps the body under the server's).
      const room = VOICE_MAX_SAMPLES - samples;
      if (room <= 0) return;
      const converted = floatToS16(rs.push(block));
      const kept = converted.length > room ? converted.subarray(0, room) : converted;
      chunks.push(kept);
      samples += kept.length;
    };
    source = context.createMediaStreamSource(stream);
    // Pulled by the destination only: Safari does not run a node that leads nowhere. The gain keeps it silent.
    const mute = context.createGain();
    mute.gain.value = 0;
    mute.connect(context.destination);
    const worklet = await connectWorklet(context, source, mute, take);
    if (worklet !== null) {
      tap = mute;
      flushWorklet = worklet.flush;
    } else {
      const processor = context.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (e) => take(new Float32Array(e.inputBuffer.getChannelData(0)));
      source.connect(processor);
      processor.connect(mute);
      tap = { disconnect: () => { processor.onaudioprocess = null; processor.disconnect(); mute.disconnect(); } };
    }
  } catch (e) {
    release();
    throw e;
  }
  return {
    stop: async () => {
      if (!closed) {
        // What the worklet still holds (less than a block) and the resampler's last sample: the end of the last word is in them.
        await flushWorklet?.();
        const tail = resampler?.flush();
        if (tail !== undefined && tail.length > 0 && samples < VOICE_MAX_SAMPLES) {
          const kept = floatToS16(tail);
          chunks.push(kept);
          samples += kept.length;
        }
      }
      release();
      return s16leBytes(chunks);
    },
    cancel: () => {
      release();
      chunks.length = 0;
    },
  };
}

/** Tries the worklet: null (and nothing connected) when this context has none or the module does not load. `flush` asks it for what it holds. */
async function connectWorklet(context: AudioContext, source: MediaStreamAudioSourceNode, out: AudioNode, take: (block: Float32Array) => void): Promise<{ flush: () => Promise<void> } | null> {
  if (context.audioWorklet === undefined || typeof AudioWorkletNode === 'undefined') return null;
  const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
  try {
    await context.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(context, 'serpiff-voice-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    let flushed: (() => void) | null = null;
    node.port.onmessage = (e: MessageEvent<Float32Array | string>) => {
      if (e.data === 'flushed') flushed?.();
      else if (typeof e.data !== 'string') take(e.data);
    };
    source.connect(node);
    node.connect(out);
    return {
      flush: () =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, FLUSH_WAIT_MS);
          flushed = () => {
            clearTimeout(timer);
            resolve();
          };
          node.port.postMessage('flush');
        }),
    };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}
