// Keeps a multi-line prompt clean when the pane's width changes (docs/design.md
// §27 "タブと分割"). On a resize xterm rewraps the old lines, so a prompt line
// that no longer fits takes one more row; the shell then redraws its prompt by
// going up as many rows as it printed at the old width, lands inside the
// rewrapped line, and leaves the top of the old prompt behind. With the
// prompt's start known from OSC 133 (`A`, which fish 4 sends on its own), the
// cursor is moved back to the row the shell counts from, so its redraw starts
// on the prompt's first row again. Shells without OSC 133 are left as they are.

import type { IDisposable, IMarker, Terminal } from '@xterm/xterm';

/** OSC 133, the semantic prompt marks: `A` prompt start, `B` input start,
 * `C` command start, `D` command end. */
const OSC_SEMANTIC_PROMPT = 133;

/** What to write so the cursor is `before` rows below the prompt's start again,
 * when it is `after` rows below it now: up when rewrapping added rows, down
 * (line feeds, which scroll at the bottom) when it removed some. */
export function realignSequence(before: number, after: number): string {
  const diff = after - before;
  if (diff > 0) return `\x1b[${diff}A`;
  if (diff < 0) return '\n'.repeat(-diff);
  return '';
}

export interface PromptTracker extends IDisposable {
  /** Call right before the terminal's size changes. */
  beforeResize(): void;
  /** Call right after it changed (xterm has rewrapped), before the shell's
   * redraw arrives. */
  afterResize(): void;
}

export function trackPrompt(term: Terminal): PromptTracker {
  let start: IMarker | null = null;
  // Between `A`/`B` and `C`: the shell is at its prompt and redraws it on a resize.
  let atPrompt = false;
  let before: number | null = null;
  const cursorRow = () => term.buffer.active.baseY + term.buffer.active.cursorY;

  const osc = term.parser.registerOscHandler(OSC_SEMANTIC_PROMPT, (data) => {
    const mark = data[0];
    if (mark === 'A') {
      start?.dispose();
      start = term.registerMarker(0) ?? null;
      atPrompt = true;
    } else if (mark === 'B') {
      atPrompt = start !== null;
    } else {
      atPrompt = false;
    }
    return false; // not consumed: other handlers (none today) still see it
  });

  return {
    beforeResize() {
      before = atPrompt && start !== null && !start.isDisposed ? cursorRow() - start.line : null;
    },
    afterResize() {
      if (before === null || start === null || start.isDisposed) return;
      const seq = realignSequence(before, cursorRow() - start.line);
      before = null;
      if (seq !== '') term.write(seq);
    },
    dispose() {
      osc.dispose();
      start?.dispose();
    },
  };
}
