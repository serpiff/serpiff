// @vitest-environment happy-dom
//
// macOS の IME で次のキーの `input` が xterm に捨てられる不具合の回避（docs/design.md §27、#1150、
// xterm.js #5887）。本物の xterm にイベントの順序を流して確かめる。合成した `input` は textarea.value を
// 変えないので、`insertText` が値を足す。xterm は keydown（229）の後に値の差分も送る（`_handleAnyTextareaChanges`）。
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installOverlappingInputFix } from './xtermOverlappingInput';

const terms: Terminal[] = [];
type Core = { _keyDownSeen: boolean };
const coreOf = (t: Terminal) => (t as unknown as { _core: Core })._core;

function setup() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const term = new Terminal();
  terms.push(term);
  term.open(host);
  const sent: string[] = [];
  term.onData((d) => sent.push(d));
  const fix = installOverlappingInputFix(term);
  return { term, ta: term.textarea!, sent, fix };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const t of terms.splice(0)) t.dispose();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const key = (ta: HTMLElement, type: 'keydown' | 'keyup', k: string, keyCode: number) =>
  ta.dispatchEvent(new KeyboardEvent(type, { key: k, keyCode, bubbles: true, cancelable: true }));
const flush = () => vi.advanceTimersByTime(50);

// `beforeinput`, then the text lands in the textarea, then `input` (composed), as in a browser.
function insertText(ta: HTMLTextAreaElement, data: string) {
  const init = { data, inputType: 'insertText', isComposing: false, composed: true, bubbles: true, cancelable: true };
  ta.dispatchEvent(new InputEvent('beforeinput', init));
  ta.value += data;
  ta.dispatchEvent(new InputEvent('input', init));
}

describe('installOverlappingInputFix', () => {
  it('t1: WebKit order, the next key goes down before the previous one is released', () => {
    const { ta, sent } = setup();
    insertText(ta, 'a');
    key(ta, 'keydown', 'a', 229);
    flush();
    insertText(ta, 'b'); // 'a' is still down
    key(ta, 'keydown', 'b', 229);
    key(ta, 'keyup', 'a', 65);
    key(ta, 'keyup', 'b', 66);
    flush();
    expect(sent).toEqual(['a', 'b']);
  });

  it('t2: a key handled by keypress is sent once', () => {
    const { ta, sent } = setup();
    // xterm leaves A-Z to `keypress` (its caps-lock workaround).
    key(ta, 'keydown', 'A', 65);
    ta.dispatchEvent(
      new KeyboardEvent('keypress', { key: 'A', keyCode: 65, charCode: 65, which: 65, bubbles: true, cancelable: true }),
    );
    insertText(ta, 'A');
    key(ta, 'keyup', 'A', 65);
    flush();
    expect(sent).toEqual(['A']);
  });

  it('t3: IME order keydown(229) then input in the same task is sent once', () => {
    const { ta, sent } = setup();
    key(ta, 'keydown', 'a', 229);
    insertText(ta, 'a');
    key(ta, 'keyup', 'a', 65);
    flush();
    expect(sent).toEqual(['a']);
  });

  it('t4: input while Shift is held', () => {
    const { ta, sent } = setup();
    key(ta, 'keydown', 'Shift', 16);
    flush();
    insertText(ta, '「');
    key(ta, 'keydown', 'Unidentified', 229);
    key(ta, 'keyup', 'Shift', 16);
    flush();
    expect(sent).toEqual(['「']);
  });

  it('t5: does not release the flag while composing', () => {
    const { term, ta } = setup();
    ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    key(ta, 'keydown', 'a', 229);
    expect(coreOf(term)._keyDownSeen).toBe(true);
    flush();
    expect(coreOf(term)._keyDownSeen).toBe(true);
    ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    flush();
    key(ta, 'keydown', 'b', 229);
    flush();
    expect(coreOf(term)._keyDownSeen).toBe(false);
  });

  it('t7: Chrome IME order, input in a later task than both timers, is sent once', () => {
    const { ta, sent } = setup();
    key(ta, 'keydown', 'a', 229);
    flush(); // xterm's diff timer (empty), then ours
    insertText(ta, 'a');
    key(ta, 'keyup', 'a', 65);
    flush();
    expect(sent).toEqual(['a']);
  });

  it('t8: input between the two timers is dropped and the diff sends it once', () => {
    const { ta, sent } = setup();
    key(ta, 'keydown', 'a', 229);
    insertText(ta, 'a'); // before any timer
    vi.advanceTimersByTime(1); // the diff timer, then ours
    flush();
    expect(sent).toEqual(['a']);
  });

  it('t9: auto-repeat in the WebKit order sends every key', () => {
    const { ta, sent } = setup();
    for (let i = 0; i < 3; i++) {
      insertText(ta, 'a');
      key(ta, 'keydown', 'a', 229);
      flush();
    }
    key(ta, 'keyup', 'a', 65);
    flush();
    expect(sent).toEqual(['a', 'a', 'a']);
  });

  it('t10: does not release the flag while xterm is sending a finished composition', () => {
    const { term, ta } = setup();
    const helper = (term as unknown as { _core: { _compositionHelper: { _isSendingComposition: boolean } } })._core
      ._compositionHelper;
    key(ta, 'keydown', 'a', 229);
    helper._isSendingComposition = true;
    flush();
    expect(coreOf(term)._keyDownSeen).toBe(true);
    helper._isSendingComposition = false;
    key(ta, 'keydown', 'b', 229);
    flush();
    expect(coreOf(term)._keyDownSeen).toBe(false);
  });

  it('t6: does nothing without the internal flag or a textarea; dispose removes listener and timer', () => {
    expect(() => installOverlappingInputFix({} as Terminal).dispose()).not.toThrow();
    const ta = document.createElement('textarea');
    const core = {};
    const fix = installOverlappingInputFix({ textarea: ta, _core: core } as unknown as Terminal);
    ta.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 229 }));
    expect(() => flush()).not.toThrow();
    expect(core).toEqual({});
    fix.dispose();

    const { term, ta: real, fix: f2 } = setup();
    key(real, 'keydown', 'a', 229); // a timer is now pending
    f2.dispose();
    flush();
    expect(coreOf(term)._keyDownSeen).toBe(true); // the pending timer was cancelled
    key(real, 'keydown', 'b', 229);
    flush();
    expect(coreOf(term)._keyDownSeen).toBe(true); // and the listener is gone
  });
});
