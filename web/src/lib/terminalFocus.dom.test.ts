// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { isSelectionEscape } from './lineSelectionEscape';
import { isTerminalTarget, isTypingTarget } from './typingTarget';

// docs/design.md §27 "画面": xterm takes keystrokes through a hidden
// `<textarea class="xterm-helper-textarea">` inside `.xterm`, so the existing
// "typing target" check already stands the single-key shortcuts and the Esc
// handlers down while the terminal has focus; the panel carries
// `data-terminal` for the few chords that need to know it is the terminal.

function mountTerminal(): HTMLTextAreaElement {
  const panel = document.createElement('section');
  panel.setAttribute('data-terminal', '');
  const xterm = document.createElement('div');
  xterm.className = 'xterm';
  const textarea = document.createElement('textarea');
  textarea.className = 'xterm-helper-textarea';
  xterm.append(textarea);
  panel.append(xterm);
  document.body.append(panel);
  return textarea;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('the terminal as a keyboard target', () => {
  it("is a typing target, so j / v / ? and the diff's Esc handlers ignore it", () => {
    const textarea = mountTerminal();
    expect(isTypingTarget(textarea)).toBe(true);
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    textarea.dispatchEvent(esc);
    expect(isSelectionEscape(esc, false)).toBe(false);
  });

  it('is recognised as the terminal, and nothing else is', () => {
    const textarea = mountTerminal();
    expect(isTerminalTarget(textarea)).toBe(true);
    const other = document.createElement('textarea');
    document.body.append(other);
    expect(isTerminalTarget(other)).toBe(false);
    expect(isTerminalTarget(null)).toBe(false);
    expect(isTerminalTarget(document)).toBe(false);
  });
});
