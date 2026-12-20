// The pure half of the chunked highlighter (§2 "ハイライト"): splitting text
// into chunks, batching finished lines, and the round-robin scheduler. Kept
// free of `self`, DOM and Shiki imports (Shiki is reached only through the
// structural `ChunkTokenizer` type) so it can be unit tested in node;
// `highlight.worker.ts` wires it to the real highlighter and the event loop.

import type { GrammarState, ThemedToken } from 'shiki/core';

import type { ShikiLine } from './diffText';
import type { HighlightError, HighlightProgress } from './highlightProtocol';
import { HIGHLIGHT_CHUNK_LINES, HIGHLIGHT_FLUSH_INTERVAL_MS, slimTokens } from './highlightProtocol';

/** Splits `text` into lines exactly as Shiki's `codeToTokensBase` does
 * (`splitLines`: on `\n` / `\r\n` only; a lone `\r` stays in its line; empty
 * text is one empty line; a trailing newline yields a trailing empty line),
 * so tokenizing chunks separately yields the same line count and numbering
 * as tokenizing `text` at once. */
export function splitTextLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** Number of chunks `lineCount` lines make (at least 1). */
export function chunkCount(lineCount: number, chunkLines = HIGHLIGHT_CHUNK_LINES): number {
  return Math.max(1, Math.ceil(lineCount / chunkLines));
}

/** The text of chunk `index`, lines joined with `\r\n`. Lines come from
 * splitting on `\r?\n`, so none contains `\n`; joining with `\r\n` makes
 * Shiki (which splits on `\r?\n`) cut exactly there and drop only the
 * separator, so a line that itself ends in `\r` keeps that `\r` as it would
 * in a whole-text call (joining with `\n` would turn `\r` + `\n` into one
 * `\r\n` and lose it). */
export function chunkText(lines: readonly string[], index: number, chunkLines = HIGHLIGHT_CHUNK_LINES): string {
  return lines.slice(index * chunkLines, (index + 1) * chunkLines).join('\r\n');
}

/** Collects finished lines and decides when to send them: the first chunk
 * right away (so the top of a file gets color without waiting), then at most
 * once per `intervalMs`, plus always when the job is done. */
export class TokenBatcher {
  private start = 0;
  private tokens: ShikiLine[] = [];
  private lastFlush = -Infinity;
  private readonly intervalMs: number;

  constructor(intervalMs = HIGHLIGHT_FLUSH_INTERVAL_MS) {
    this.intervalMs = intervalMs;
  }

  /** Adds newly finished lines; returns the message body to send now, or
   * `null` if it's too soon (and the job isn't done). */
  add(lines: ShikiLine[], now: number, done: boolean): Omit<HighlightProgress, 'id'> | null {
    for (const line of lines) this.tokens.push(line);
    if (!done && now - this.lastFlush < this.intervalMs) return null;
    const batch = { start: this.start, tokens: this.tokens, done };
    this.start += this.tokens.length;
    this.tokens = [];
    this.lastFlush = now;
    return batch;
  }
}

/** One request being tokenized. `runChunk` is called with 0, 1, ...,
 * `chunkCount - 1` in order, each at most once, and returns that chunk's
 * lines; the job keeps whatever state it needs between calls (the grammar
 * state). */
export interface HighlightJob {
  id: number;
  chunkCount: number;
  runChunk(index: number): ShikiLine[];
}

/** The slice of Shiki's `HighlighterCore` the chunk loop uses (type-only
 * imports: no Shiki code is loaded by this module). */
export interface ChunkTokenizer {
  codeToTokensBase(code: string, options: { lang: string; theme: string; grammarState?: GrammarState }): ThemedToken[][];
  getLastGrammarState(tokens: ThemedToken[][]): GrammarState | undefined;
}

/** Builds the job for `text`: each chunk is tokenized with the previous
 * chunk's grammar state, so multi-line comments / template strings carry
 * across chunk boundaries and the result equals a single whole-text call. */
export function createHighlightJob(
  id: number,
  text: string,
  lang: string,
  themeName: string,
  tokenizer: ChunkTokenizer,
): HighlightJob {
  const lines = splitTextLines(text);
  const total = chunkCount(lines.length);
  let grammarState: GrammarState | undefined;
  return {
    id,
    chunkCount: total,
    runChunk(index) {
      const tokens = tokenizer.codeToTokensBase(chunkText(lines, index), {
        lang,
        theme: themeName,
        grammarState,
      });
      // The state must come from the raw tokens (Shiki keeps it in a side
      // table keyed by that array), and the last chunk has no successor.
      if (index + 1 < total) grammarState = tokenizer.getLastGrammarState(tokens);
      return slimTokens(tokens);
    },
  };
}

export interface SchedulerOptions {
  /** Sends a message to the main thread. */
  post(message: HighlightProgress | HighlightError): void;
  /** Current time in ms (injected so tests control it). */
  now(): number;
  flushIntervalMs?: number;
}

interface ActiveJob {
  job: HighlightJob;
  next: number;
  batcher: TokenBatcher;
}

/** Round-robin over active jobs, one chunk per `runOne()`. A new job goes to
 * the FRONT, so its first chunk runs before the others' next ones (a hover
 * or a small file doesn't wait a whole round behind a few big files); from
 * its second chunk on it queues at the back like the rest, so older jobs are
 * delayed by one chunk, not starved. It never waits or
 * yields itself: the owner calls `runOne()` repeatedly while `hasWork()`,
 * giving up the thread (and handling incoming messages) between calls. */
export class HighlightScheduler {
  private readonly queue: ActiveJob[] = [];
  private readonly options: SchedulerOptions;

  constructor(options: SchedulerOptions) {
    this.options = options;
  }

  add(job: HighlightJob): void {
    this.queue.unshift({
      job,
      next: 0,
      batcher: new TokenBatcher(this.options.flushIntervalMs),
    });
  }

  /** Drops the job before its next chunk; nothing more is posted for it.
   * An unknown `id` is ignored. */
  cancel(id: number): void {
    const i = this.queue.findIndex((a) => a.job.id === id);
    if (i >= 0) this.queue.splice(i, 1);
  }

  hasWork(): boolean {
    return this.queue.length > 0;
  }

  /** Runs one chunk of the job at the head of the queue. A job that isn't
   * finished goes to the back; one that throws is dropped with an error
   * message (other jobs are unaffected). */
  runOne(): void {
    const active = this.queue.shift();
    if (!active) return;
    const { id } = active.job;
    try {
      const lines = active.job.runChunk(active.next);
      active.next += 1;
      const done = active.next >= active.job.chunkCount;
      const batch = active.batcher.add(lines, this.options.now(), done);
      if (batch) this.options.post({ id, ...batch });
      if (!done) this.queue.push(active);
    } catch (err) {
      this.options.post({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
