import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadEmojis, loadedEmojis, primeEmojis, resetEmojisForTest } from './emojis';

const getEmojis = vi.fn<() => Promise<unknown>>();
vi.mock('./client', () => ({ getEmojis: () => getEmojis() }));

afterEach(() => {
  resetEmojisForTest();
  getEmojis.mockReset();
});

const entry = (emoji: string) => ({ emoji, shortcodes: ['x'] });

describe('emoji dictionary cache', () => {
  it('shares one request and keeps the result', async () => {
    getEmojis.mockResolvedValue({ emojis: [entry('a')] });
    const [x, y] = await Promise.all([loadEmojis(), loadEmojis()]);
    expect(x).toBe(y);
    expect(getEmojis).toHaveBeenCalledTimes(1);
    expect(loadedEmojis()).toBe(x);
  });

  it('does not let a response that was in flight overwrite a later prime', async () => {
    let answer!: (v: unknown) => void;
    getEmojis.mockReturnValue(new Promise((r) => (answer = r)));
    const inFlight = loadEmojis();
    const primed = [entry('p')];
    primeEmojis(primed);
    answer({ emojis: [entry('late')] });
    await inFlight;
    expect(loadedEmojis()).toBe(primed);
  });

  it('does not let it bring the dictionary back after a reset', async () => {
    let answer!: (v: unknown) => void;
    getEmojis.mockReturnValue(new Promise((r) => (answer = r)));
    const inFlight = loadEmojis();
    resetEmojisForTest();
    answer({ emojis: [entry('late')] });
    await inFlight;
    expect(loadedEmojis()).toBeNull();
  });
});
