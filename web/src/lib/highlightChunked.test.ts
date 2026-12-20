// Runs the real chunked pipeline (`createHighlightJob` + `HighlightScheduler`)
// against real Shiki in node, as the worker does, and checks it against a
// single whole-text `codeToTokensBase`.

import { createHighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { HighlightScheduler, createHighlightJob } from './highlightJobs';
import type { HighlightError, HighlightProgress } from './highlightProtocol';
import { HIGHLIGHT_CHUNK_LINES, slimTokens } from './highlightProtocol';

type Highlighter = Awaited<ReturnType<typeof createHighlighterCore>>;
let highlighter: Highlighter;

beforeAll(async () => {
  highlighter = await createHighlighterCore({
    themes: [import('@shikijs/themes/github-light')],
    langs: [import('@shikijs/langs/tsx')],
    engine: createJavaScriptRegexEngine(),
  });
});

// Shiki stops tokenizing a line after `tokenizeTimeLimit` (500 ms), measured with
// `Date.now`. On a busy machine a line can hit that limit, and then the chunked
// and whole-text readings differ (Issue #1297). Freeze `Date.now` so it never does.
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** ~`count` lines of TSX where block comments and template literals span
 * many lines, so some straddle every 200-line boundary. */
function makeSource(count: number): string {
  const out: string[] = [];
  let n = 0;
  while (out.length < count) {
    out.push(`export function f${n}(a: number) {`);
    out.push('  /*');
    for (let k = 0; k < 37; k++) out.push(`   * comment ${n} line ${k} const x = 1;`);
    out.push('   */');
    out.push('  const s = `template ${a}');
    for (let k = 0; k < 41; k++) out.push(`  still template ${n} ${k} "quoted" // not a comment`);
    out.push('  end`;');
    out.push('  return <div className="x">{s}</div>;');
    out.push('}');
    out.push('');
    n++;
  }
  return out.slice(0, count).join('\n');
}

function runToEnd(scheduler: HighlightScheduler) {
  while (scheduler.hasWork()) scheduler.runOne();
}

function collect(out: (HighlightProgress | HighlightError)[], id: number) {
  const lines: unknown[] = [];
  for (const m of out) {
    if (m.id !== id) continue;
    if ('error' in m) throw new Error(m.error);
    expect(m.start).toBe(lines.length);
    lines.push(...m.tokens);
  }
  return lines;
}

/** Fails if `chunked` and `whole` differ in length or in any line (`content`,
 * `color`, `fontStyle`). On a mismatch the message shows the first differing
 * line with both sides' tokens in full, and the two lines on each side as
 * `content` per token. Line numbers are 0-based. */
function expectSameLines(chunked: unknown[], whole: unknown[]) {
  const key = (line: unknown) => JSON.stringify(line);
  const total = Math.max(chunked.length, whole.length);
  let first = -1;
  for (let i = 0; i < total; i++) {
    if (key(chunked[i]) !== key(whole[i])) {
      first = i;
      break;
    }
  }
  if (first >= 0) {
    const contents = (line: unknown) =>
      Array.isArray(line) ? JSON.stringify(line.map((t: { content: string }) => t.content)) : String(line);
    const full = (line: unknown) => JSON.stringify(line) ?? 'undefined';
    const rows: string[] = [];
    for (let i = Math.max(0, first - 2); i <= Math.min(total - 1, first + 2); i++) {
      const show = i === first ? full : contents;
      rows.push(`${i === first ? '>' : ' '} line ${i} (0-based)`);
      rows.push(`    chunked: ${show(chunked[i])}`);
      rows.push(`    whole:   ${show(whole[i])}`);
    }
    expect.fail(
      `chunked and whole readings differ (chunked ${chunked.length} lines, whole ${whole.length} lines); ` +
        `first difference at line ${first}:\n${rows.join('\n')}`,
    );
  }
  expect(chunked.length).toBe(whole.length);
  expect(chunked).toEqual(whole);
}

describe('chunked tokenization with Shiki', () => {
  const theme = 'github-light';

  it('matches a whole-text codeToTokensBase on every line', () => {
    for (const eol of ['\n', '\r\n']) {
      const text = makeSource(HIGHLIGHT_CHUNK_LINES * 3 + 57).replaceAll('\n', eol) + eol;
      const out: (HighlightProgress | HighlightError)[] = [];
      const scheduler = new HighlightScheduler({ post: (m) => out.push(m), now: () => 0 });
      scheduler.add(createHighlightJob(1, text, 'tsx', theme, highlighter));
      runToEnd(scheduler);
      const whole = slimTokens(highlighter.codeToTokensBase(text, { lang: 'tsx', theme }));
      const chunked = collect(out, 1);
      expectSameLines(chunked, whole);
      expect(out.at(-1)).toMatchObject({ done: true });
    }
  });

  /** Runs `text` through the scheduler and returns the lines it produced. */
  function chunkedTokens(text: string) {
    const out: (HighlightProgress | HighlightError)[] = [];
    const scheduler = new HighlightScheduler({ post: (m) => out.push(m), now: () => 0 });
    scheduler.add(createHighlightJob(1, text, 'tsx', theme, highlighter));
    runToEnd(scheduler);
    return collect(out, 1);
  }
  const wholeTokens = (text: string) => slimTokens(highlighter.codeToTokensBase(text, { lang: 'tsx', theme }));

  it('keeps a line that ends in \\r (so the text has \\r\\r\\n) at chunk edges and in the middle', () => {
    const lines = makeSource(HIGHLIGHT_CHUNK_LINES * 2 + 5).split('\n');
    // last line of chunk 0, first of chunk 1, and one in the middle of chunk 0
    for (const i of [50, HIGHLIGHT_CHUNK_LINES - 1, HIGHLIGHT_CHUNK_LINES]) lines[i] += '\r';
    const text = lines.join('\r\n');
    expect(text).toContain('\r\r\n');
    expectSameLines(chunkedTokens(text), wholeTokens(text));
  });

  it('handles a multiple of the chunk size with a trailing newline (last chunk is just "")', () => {
    const text = makeSource(HIGHLIGHT_CHUNK_LINES * 2) + '\n';
    const chunked = chunkedTokens(text);
    expect(chunked.length).toBe(HIGHLIGHT_CHUNK_LINES * 2 + 1);
    expectSameLines(chunked, wholeTokens(text));
  });

  it('handles empty text as one empty line', () => {
    expectSameLines(chunkedTokens(''), wholeTokens(''));
    expect(chunkedTokens('')).toEqual([[]]);
  });

  it('actually carries state: a chunk starting inside a comment is colored as a comment', () => {
    const text = makeSource(HIGHLIGHT_CHUNK_LINES * 2);
    const without = slimTokens(
      highlighter.codeToTokensBase(text.split('\n').slice(HIGHLIGHT_CHUNK_LINES).join('\n'), { lang: 'tsx', theme }),
    );
    const whole = slimTokens(highlighter.codeToTokensBase(text, { lang: 'tsx', theme }));
    expect(whole.slice(HIGHLIGHT_CHUNK_LINES)).not.toEqual(without);
  });

  it('interleaves two jobs one chunk at a time', () => {
    const a = makeSource(HIGHLIGHT_CHUNK_LINES * 3);
    const b = makeSource(HIGHLIGHT_CHUNK_LINES * 2 + 10);
    const out: (HighlightProgress | HighlightError)[] = [];
    // interval 0: every chunk is posted, so the order of messages is the order of chunks
    const scheduler = new HighlightScheduler({ post: (m) => out.push(m), now: () => 0, flushIntervalMs: 0 });
    scheduler.add(createHighlightJob(1, a, 'tsx', theme, highlighter));
    scheduler.add(createHighlightJob(2, b, 'tsx', theme, highlighter));
    runToEnd(scheduler);
    expect(out.map((m) => m.id)).toEqual([2, 1, 2, 1, 2, 1]);
    expectSameLines(collect(out, 1), slimTokens(highlighter.codeToTokensBase(a, { lang: 'tsx', theme })));
    expectSameLines(collect(out, 2), slimTokens(highlighter.codeToTokensBase(b, { lang: 'tsx', theme })));
  });
});
