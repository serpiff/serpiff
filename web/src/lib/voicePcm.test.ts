import { describe, expect, it } from 'vitest';

import { clock, floatToS16, meterLevel, Resampler, s16leBytes, VOICE_MAX_SAMPLES } from './voicePcm';

const sine = (rate: number, hz: number, seconds: number) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);

describe('Resampler', () => {
  it('turns 48 kHz into a third as many samples at 16 kHz', () => {
    const out = new Resampler(48000).push(new Float32Array(48000));
    expect(out.length).toBe(16000);
  });

  it('averages each span instead of dropping samples', () => {
    const out = new Resampler(48000).push(Float32Array.from([0.3, 0.6, 0.9, -1, 1, 0]));
    expect(out[0]).toBeCloseTo(0.6, 6);
    expect(out[1]).toBeCloseTo(0, 6);
  });

  it('keeps a tone in the speech band and damps one that would alias (dropping samples would pass it at full strength)', () => {
    const low = new Resampler(48000).push(sine(48000, 440, 0.5));
    expect(rms(low)).toBeGreaterThan(0.69);
    // 15 kHz is far above 8 kHz: taking every third sample would alias it to a full-strength 1 kHz tone.
    const high = new Resampler(48000).push(sine(48000, 15000, 0.5));
    expect(rms(high)).toBeLessThan(0.1);
  });

  it('gives the same samples whatever the chunk boundaries are', () => {
    const input = sine(44100, 300, 0.2);
    const whole = new Resampler(44100).push(input);
    const r = new Resampler(44100);
    const parts = [r.push(input.slice(0, 1000)), r.push(input.slice(1000, 1001)), r.push(input.slice(1001))];
    const joined = Float32Array.from(parts.flatMap((p) => [...p]));
    expect(joined.length).toBe(whole.length);
    for (let i = 0; i < whole.length; i++) expect(joined[i]).toBeCloseTo(whole[i]!, 5);
  });

  it('handles a rate that is not a multiple of 16 kHz', () => {
    const out = new Resampler(44100).push(new Float32Array(44100));
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(1);
  });

  it('passes 16 kHz through', () => {
    const input = Float32Array.from([0.1, -0.2, 0.3]);
    const out = new Resampler(16000).push(input);
    expect([...out]).toEqual([...input].map((x) => Math.fround(x)));
  });

  it('hands over the unfinished sample on flush, once', () => {
    const r = new Resampler(48000);
    expect(r.push(Float32Array.from([0.3, 0.6])).length).toBe(0);
    const tail = r.flush();
    expect(tail.length).toBe(1);
    expect(tail[0]).toBeCloseTo(0.45, 6);
    expect(r.flush().length).toBe(0);
  });

  it('rejects a rate that is not positive', () => {
    expect(() => new Resampler(0)).toThrow(RangeError);
  });
});

describe('floatToS16 / s16leBytes', () => {
  it('scales, rounds and clips', () => {
    expect([...floatToS16(Float32Array.from([0, 1, -1, 2, -2, 0.5]))]).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
  });

  it('writes little endian whatever the host order', () => {
    const bytes = s16leBytes([Int16Array.from([1, -2]), Int16Array.from([0x1234])]);
    expect([...bytes]).toEqual([0x01, 0x00, 0xfe, 0xff, 0x34, 0x12]);
  });

  it('is empty for no chunks', () => {
    expect(s16leBytes([]).length).toBe(0);
  });
});

describe('meterLevel / clock', () => {
  it('is 0 for silence and grows with loudness, up to 1', () => {
    expect(meterLevel(new Float32Array(100))).toBe(0);
    const quiet = meterLevel(new Float32Array(100).fill(0.01));
    const loud = meterLevel(new Float32Array(100).fill(0.5));
    expect(quiet).toBeGreaterThan(0);
    expect(loud).toBeGreaterThan(quiet);
    expect(meterLevel(new Float32Array(100).fill(1))).toBe(1);
    expect(meterLevel(new Float32Array(0))).toBe(0);
  });

  it('writes m:ss', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(12.9)).toBe('0:12');
    expect(clock(185)).toBe('3:05');
  });

  it('keeps three minutes of samples under the server limit', () => {
    expect(VOICE_MAX_SAMPLES * 2).toBeLessThanOrEqual(6_080_000);
  });
});
