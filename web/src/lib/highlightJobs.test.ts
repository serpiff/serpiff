import { describe, expect, it } from 'vitest';

import type { ShikiLine } from './diffText';
import {
  HighlightScheduler,
  TokenBatcher,
  chunkCount,
  chunkText,
  splitTextLines,
  type HighlightJob,
} from './highlightJobs';
import type { HighlightError, HighlightProgress } from './highlightProtocol';

describe('splitTextLines / chunkCount / chunkText', () => {
  it('splits on \\n and \\r\\n only, like Shiki', () => {
    expect(splitTextLines('a\r\nb\nc\rd')).toEqual(['a', 'b', 'c\rd']);
  });

  it('keeps a trailing newline as a trailing empty line, and empty text as one line', () => {
    expect(splitTextLines('a\n')).toEqual(['a', '']);
    expect(splitTextLines('')).toEqual(['']);
  });

  it('counts chunks, at least one', () => {
    expect(chunkCount(1, 200)).toBe(1);
    expect(chunkCount(200, 200)).toBe(1);
    expect(chunkCount(201, 200)).toBe(2);
    expect(chunkCount(0, 200)).toBe(1);
  });

  it('cuts every line into exactly one chunk', () => {
    const lines = Array.from({ length: 7 }, (_, i) => `l${i}`);
    expect(chunkText(lines, 0, 3)).toBe('l0\r\nl1\r\nl2');
    expect(chunkText(lines, 2, 3)).toBe('l6');
    const all = [0, 1, 2].flatMap((i) => chunkText(lines, i, 3).split('\r\n'));
    expect(all).toEqual(lines);
  });
});

const line = (s: string): ShikiLine => [{ content: s }];

describe('TokenBatcher', () => {
  it('holds lines until the interval has passed, then sends them all', () => {
    const b = new TokenBatcher(100);
    b.add([], 0, false); // first chunk: sent at once (see below)
    expect(b.add([line('a')], 50, false)).toBeNull();
    expect(b.add([line('b')], 100, false)).toEqual({ start: 0, tokens: [line('a'), line('b')], done: false });
    expect(b.add([line('c')], 150, false)).toBeNull();
    expect(b.add([line('d')], 210, false)).toEqual({ start: 2, tokens: [line('c'), line('d')], done: false });
  });

  it('sends the first chunk immediately, whatever the clock says', () => {
    const b = new TokenBatcher(100);
    expect(b.add([line('a')], 5, false)).toEqual({ start: 0, tokens: [line('a')], done: false });
    expect(b.add([line('b')], 6, false)).toBeNull();
  });

  it('always sends on done, with the right start', () => {
    const b = new TokenBatcher(100);
    b.add([line('a')], 100, false);
    expect(b.add([line('b')], 101, true)).toEqual({ start: 1, tokens: [line('b')], done: true });
  });
});

/** A fake job: chunk i yields `chunkLines` lines named `${id}:${line number}`. */
function fakeJob(id: number, lineCount: number, chunkLines: number, log: string[], failAt = -1): HighlightJob {
  return {
    id,
    chunkCount: chunkCount(lineCount, chunkLines),
    runChunk(index) {
      log.push(`${id}:${index}`);
      if (index === failAt) throw new Error('boom');
      const from = index * chunkLines;
      const to = Math.min(lineCount, from + chunkLines);
      return Array.from({ length: to - from }, (_, k) => line(`${id}:${from + k}`));
    },
  };
}

function makeScheduler(intervalMs = 0) {
  const out: (HighlightProgress | HighlightError)[] = [];
  let t = 0;
  const scheduler = new HighlightScheduler({
    post: (m) => out.push(m),
    now: () => t,
    flushIntervalMs: intervalMs,
  });
  const runAll = () => {
    while (scheduler.hasWork()) {
      t += 10;
      scheduler.runOne();
    }
  };
  return { scheduler, out, runAll };
}

describe('HighlightScheduler', () => {
  it('advances jobs one chunk at a time, round robin, newest first', () => {
    const { scheduler, runAll } = makeScheduler();
    const log: string[] = [];
    scheduler.add(fakeJob(1, 6, 2, log));
    scheduler.add(fakeJob(2, 4, 2, log));
    runAll();
    expect(log).toEqual(['2:0', '1:0', '2:1', '1:1', '1:2']);
  });

  it('lets a small job finish while a big one is still going', () => {
    const { scheduler, out } = makeScheduler();
    const log: string[] = [];
    scheduler.add(fakeJob(1, 20, 2, log));
    scheduler.runOne();
    scheduler.add(fakeJob(2, 2, 2, log));
    scheduler.runOne(); // the new job's first chunk goes before the big job's next one
    expect(log).toEqual(['1:0', '2:0']);
    expect(out.filter((m) => m.id === 2)).toHaveLength(1);
    scheduler.runOne();
    const small = out.filter((m) => m.id === 2);
    expect(small).toHaveLength(1);
    expect(small[0]).toMatchObject({ start: 0, done: true });
    expect(scheduler.hasWork()).toBe(true);
  });

  it('batches progress and sends the rest on done', () => {
    const { scheduler, out, runAll } = makeScheduler(25);
    scheduler.add(fakeJob(1, 10, 2, []));
    runAll();
    // now() advances 10 ms per chunk: the first chunk is sent at once, the
    // next two wait for 25 ms to pass (chunk 4 at 40 ms), then done at chunk 5.
    expect(out.map((m) => ('error' in m ? -1 : [m.start, m.tokens.length, m.done]))).toEqual([
      [0, 2, false],
      [2, 6, false],
      [8, 2, true],
    ]);
  });

  it('drops a cancelled job before its next chunk and sends nothing for it', () => {
    const { scheduler, out, runAll } = makeScheduler();
    const log: string[] = [];
    scheduler.add(fakeJob(2, 6, 2, log));
    scheduler.add(fakeJob(1, 6, 2, log));
    scheduler.runOne(); // 1:0 (newest first)
    scheduler.cancel(1);
    runAll();
    expect(log).toEqual(['1:0', '2:0', '2:1', '2:2']);
    expect(out.filter((m) => m.id === 1).length).toBe(1); // only the chunk sent before the cancel
  });

  it('ignores cancel of an unknown or finished id', () => {
    const { scheduler, runAll } = makeScheduler();
    scheduler.add(fakeJob(1, 2, 2, []));
    runAll();
    expect(() => scheduler.cancel(1)).not.toThrow();
    expect(() => scheduler.cancel(99)).not.toThrow();
    expect(scheduler.hasWork()).toBe(false);
  });

  it('turns a throwing job into an error message and keeps the others going', () => {
    const { scheduler, out, runAll } = makeScheduler();
    scheduler.add(fakeJob(1, 6, 2, [], 1));
    scheduler.add(fakeJob(2, 4, 2, []));
    runAll();
    expect(out.filter((m) => m.id === 1).at(-1)).toEqual({ id: 1, error: 'boom' });
    expect(out.filter((m) => m.id === 2).at(-1)).toMatchObject({ done: true });
  });
});
