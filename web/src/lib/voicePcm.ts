// The audio conversion of chat voice input (docs/design.md §82 「作りの分担」): what the microphone gives
// (32-bit float at the device's rate, 44.1 / 48 kHz and the like) becomes what `POST /api/voice/transcribe`
// takes: 16 kHz, mono, signed 16-bit little endian, no header. Pure, so it can be tested without a browser.

/** The rate the server takes. */
export const VOICE_SAMPLE_RATE = 16000;
/** The recording stops (and is turned into text) at this length, in seconds (§82 「入力欄での操作」). */
export const VOICE_MAX_SECONDS = 180;
/** The most samples a recording keeps: the 3 minutes. The server takes up to 190 seconds (6,080,000 bytes). */
export const VOICE_MAX_SAMPLES = VOICE_MAX_SECONDS * VOICE_SAMPLE_RATE;

/**
 * Turns a stream of float samples at `inputRate` into one at `outputRate`, a chunk at a time. Each output sample
 * is the average of the input over its own span (a box filter, with the fractional edges weighted): a plain
 * decimation would fold everything above 8 kHz back into the speech band. The state carries over between
 * `push` calls, so the chunk boundaries do not show.
 */
export class Resampler {
  private readonly ratio: number;
  private sum = 0;
  private filled = 0;

  constructor(inputRate: number, outputRate: number = VOICE_SAMPLE_RATE) {
    if (!(inputRate > 0) || !(outputRate > 0)) throw new RangeError('sample rates must be positive');
    this.ratio = inputRate / outputRate;
  }

  /** The output samples that `input` completed (the unfinished one waits for the next chunk). */
  push(input: Float32Array): Float32Array {
    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
      const x = input[i]!;
      let remaining = 1;
      while (remaining > 1e-9) {
        const take = Math.min(remaining, this.ratio - this.filled);
        this.sum += x * take;
        this.filled += take;
        remaining -= take;
        if (this.filled >= this.ratio - 1e-9) {
          out.push(this.sum / this.ratio);
          this.sum = 0;
          this.filled = 0;
        }
      }
    }
    return Float32Array.from(out);
  }

  /** The unfinished output sample, averaged over what it has (so the last moment of a recording is not lost); nothing when there is none. */
  flush(): Float32Array {
    if (this.filled < 1e-9) return new Float32Array(0);
    const out = Float32Array.of(this.sum / this.filled);
    this.sum = 0;
    this.filled = 0;
    return out;
  }
}

/** Float samples (−1 … 1) as signed 16-bit; what is outside the range is clipped. */
export function floatToS16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = Math.round(x < 0 ? x * 0x8000 : x * 0x7fff);
  }
  return out;
}

/** The chunks as one little-endian byte string (the body of `transcribe`), whatever the machine's own byte order. */
export function s16leBytes(chunks: Int16Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const bytes = new Uint8Array(total * 2);
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      view.setInt16(at, c[i]!, true);
      at += 2;
    }
  }
  return bytes;
}

/** The loudness of a chunk for the meter, 0 … 1: the RMS on a square-root scale (speech is far quieter than full scale). */
export function meterLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length)) * 1.5);
}

/** `m:ss` of a number of seconds (the recording's clock). */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
