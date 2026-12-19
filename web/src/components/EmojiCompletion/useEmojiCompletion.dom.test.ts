// @vitest-environment happy-dom
//
// Emoji shortcode completion on a textarea (Issue #785, docs/design.md §19 「絵文字ショートコード」「補完」),
// through a bare controlled textarea wired the way the real input boxes are.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadEmojis, resetEmojisForTest } from '../../api/emojis';
import { EmojiCompletionTestHarness } from './EmojiCompletionTestHarness';

const getEmojis = vi.fn<() => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getEmojis: () => getEmojis(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DICTIONARY = {
  emojis: [
    { emoji: '😄', shortcodes: ['smile'] },
    { emoji: '😸', shortcodes: ['smile_cat'] },
    { emoji: '🎉', shortcodes: ['tada'] },
    { emoji: '👍', shortcodes: ['+1', 'thumbsup'] },
  ],
};

let container: HTMLDivElement;
let root: Root;
let submitted = 0;
let otherKeys: string[] = [];

function onKey(e: { key: string; ctrlKey: boolean; metaKey: boolean }) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submitted++;
  else otherKeys.push(e.key);
}

beforeEach(() => {
  resetEmojisForTest();
  getEmojis.mockReset().mockResolvedValue(DICTIONARY);
  submitted = 0;
  otherKeys = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function mount(preload = true, show = true) {
  if (preload) await loadEmojis();
  await act(async () => {
    root.render(createElement(EmojiCompletionTestHarness, { onKey, show }));
  });
  const ta = container.querySelector('textarea') as HTMLTextAreaElement;
  ta?.focus();
  return ta;
}

/** Moves the caret the way a browser does (the selection, then `selectionchange`). */
async function moveCaret(ta: HTMLTextAreaElement, pos: number) {
  await act(async () => {
    ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); // React's `onSelect` follows the focused element
    ta.setSelectionRange(pos, pos);
    document.dispatchEvent(new Event('selectionchange'));
    ta.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); // happy-dom: what makes React look at the selection
  });
}

const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;

async function type(ta: HTMLTextAreaElement, text: string) {
  await act(async () => {
    nativeValue.call(ta, text);
    ta.setSelectionRange(text.length, text.length);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(ta: HTMLTextAreaElement, key: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    ta.dispatchEvent(e);
  });
  return e;
}

function textarea() {
  return container.querySelector('textarea') as HTMLTextAreaElement;
}

function options(): string[] {
  return [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent ?? '');
}

function activeOption(): string | null {
  return document.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? null;
}

describe('useEmojiCompletion', () => {
  it('lists candidates for :tad with the listbox ARIA wiring', async () => {
    const ta = await mount();
    await type(ta, 'nice :tad');
    expect(options()).toEqual(['🎉:tada:']);
    const listbox = document.querySelector('[role="listbox"]') as HTMLElement;
    expect(ta.hasAttribute('aria-expanded')).toBe(false);
    expect(ta.hasAttribute('data-emoji-completion-open')).toBe(true);
    expect(ta.getAttribute('aria-autocomplete')).toBe('list');
    expect(ta.getAttribute('aria-controls')).toBe(listbox.id);
    expect(ta.getAttribute('aria-activedescendant')).toBe(document.querySelector('[role="option"]')!.id);
  });

  it('fetches the dictionary when the box is first used', async () => {
    const ta = await mount(false);
    await type(ta, ':tad');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(getEmojis).toHaveBeenCalledTimes(1);
    await type(ta, ':tada');
    expect(options()).toEqual(['🎉:tada:']);
    expect(getEmojis).toHaveBeenCalledTimes(1);
  });

  it('retries the fetch after a failure', async () => {
    getEmojis.mockRejectedValueOnce(new Error('down'));
    const ta = await mount(false); // the focus fetch fails
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await type(ta, ':tad'); // the next use fetches again
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(getEmojis).toHaveBeenCalledTimes(2);
    await type(ta, ':tada');
    expect(options()).toEqual(['🎉:tada:']);
  });

  it('offers nothing for 10:30 or a lone colon', async () => {
    const ta = await mount();
    await type(ta, 'at 10:30');
    expect(options()).toEqual([]);
    await type(ta, 'a:s');
    expect(options()).toEqual([]);
  });

  it('moves with the arrow keys, wrapping at both ends', async () => {
    const ta = await mount();
    await type(ta, ':smi');
    expect(options()).toEqual(['😄:smile:', '😸:smile_cat:']);
    expect(activeOption()).toBe('😄:smile:');
    const down = await press(ta, 'ArrowDown');
    expect(down.defaultPrevented).toBe(true);
    expect(activeOption()).toBe('😸:smile_cat:');
    await press(ta, 'ArrowDown');
    expect(activeOption()).toBe('😄:smile:');
    await press(ta, 'ArrowUp');
    expect(activeOption()).toBe('😸:smile_cat:');
    expect(otherKeys).toEqual([]);
  });

  it('chooses with Enter and with Tab without a newline or a trailing space', async () => {
    const ta = await mount();
    await type(ta, 'go :tad');
    const enter = await press(ta, 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(textarea().value).toBe('go 🎉');
    expect(ta.selectionStart).toBe('go 🎉'.length);
    expect(options()).toEqual([]);
    expect(otherKeys).toEqual([]);

    await type(ta, ':smi');
    await press(ta, 'ArrowDown');
    const tab = await press(ta, 'Tab');
    expect(tab.defaultPrevented).toBe(true);
    expect(textarea().value).toBe('😸');
  });

  it('puts the choice into the native undo history through execCommand', async () => {
    const ta = await mount();
    const exec = vi.fn((_cmd: string, _ui?: boolean, _value?: string) => {
      // What the browser does: replaces the selection and fires `input`.
      nativeValue.call(ta, ta.value.slice(0, ta.selectionStart) + _value + ta.value.slice(ta.selectionEnd));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    });
    document.execCommand = exec;
    try {
      await type(ta, 'x :tad');
      await press(ta, 'Enter');
    } finally {
      delete (document as { execCommand?: unknown }).execCommand; // happy-dom has none
    }
    expect(exec).toHaveBeenCalledWith('insertText', false, '🎉');
    expect(textarea().value).toBe('x 🎉');
  });

  it('closes only the list on Esc and does not offer it again for the same word', async () => {
    const ta = await mount();
    await type(ta, 'a :tad');
    const esc = await press(ta, 'Escape');
    expect(esc.defaultPrevented).toBe(true);
    expect(options()).toEqual([]);
    await type(ta, 'a :tada');
    expect(options()).toEqual([]);
    // Another word brings it back.
    await type(ta, 'a :tada :smi');
    expect(options()).toEqual(['😄:smile:', '😸:smile_cat:']);
    // With the list closed, keys are not taken.
    await press(ta, 'Escape');
    const enter = await press(ta, 'Enter');
    expect(enter.defaultPrevented).toBe(false);
    expect(otherKeys).toEqual(['Enter']);
  });

  it('stops Esc before it bubbles to an ancestor', async () => {
    const ta = await mount();
    const seen = vi.fn();
    document.body.addEventListener('keydown', seen);
    document.addEventListener('keydown', seen);
    await type(ta, ':tad');
    await press(ta, 'Escape');
    expect(seen).not.toHaveBeenCalled();
    await press(ta, 'Escape'); // closed now: passes through
    expect(seen).toHaveBeenCalled();
  });

  it('leaves Cmd/Ctrl+Enter to the box and does not take keys during IME composition', async () => {
    const ta = await mount();
    await type(ta, ':tad');
    const meta = await press(ta, 'Enter', { metaKey: true });
    expect(meta.defaultPrevented).toBe(false);
    await press(ta, 'Enter', { ctrlKey: true });
    expect(submitted).toBe(2);

    const composing = await press(ta, 'Enter', { isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    const legacy = await press(ta, 'Enter', { keyCode: 229 });
    expect(legacy.defaultPrevented).toBe(false);
    expect(textarea().value).toBe(':tad');
  });

  it('chooses by click without taking the focus', async () => {
    const ta = await mount();
    await type(ta, ':smi');
    const row = document.querySelectorAll('[role="option"]')[1] as HTMLElement;
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    row.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    await act(async () => {
      row.click();
    });
    expect(textarea().value).toBe('😸');
    expect(document.activeElement).toBe(ta);
  });

  it('closes on blur and re-checks after the caret moves', async () => {
    const ta = await mount();
    await type(ta, ':tad and more');
    expect(options()).toEqual([]);
    await moveCaret(ta, 4);
    expect(options()).toEqual(['🎉:tada:']);
    await act(async () => {
      ta.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      ta.blur();
    });
    expect(options()).toEqual([]);
  });

  it('fetches and completes in a textarea that appears after the hook mounted', async () => {
    await mount(false, false);
    expect(getEmojis).not.toHaveBeenCalled();
    await act(async () => {
      root.render(createElement(EmojiCompletionTestHarness, { onKey, show: true }));
    });
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    ta.focus();
    await type(ta, ':tad');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(options()).toEqual(['🎉:tada:']);
    await press(ta, 'Enter');
    expect(ta.value).toBe('🎉');
  });

  it('does not insert once the caret has left the query, even if no event told us', async () => {
    const ta = await mount();
    await type(ta, ':smi');
    ta.setSelectionRange(0, 0); // ⌘←, a script...: nothing announced it yet
    const enter = await press(ta, 'Enter');
    expect(enter.defaultPrevented).toBe(false);
    expect(ta.value).toBe(':smi');
    expect(options()).toEqual([]); // and the list closed
    expect(otherKeys).toEqual(['Enter']);
  });

  it('closes when the caret moves to the line start, and a later Enter is a plain Enter', async () => {
    const ta = await mount();
    await type(ta, ':smi');
    await moveCaret(ta, 0);
    expect(options()).toEqual([]);
    await press(ta, 'Enter');
    expect(ta.value).toBe(':smi');
  });

  it('closes while a range is selected', async () => {
    const ta = await mount();
    await type(ta, ':smi');
    await act(async () => {
      ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      ta.setSelectionRange(0, 4);
      document.dispatchEvent(new Event('selectionchange'));
      ta.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(options()).toEqual([]);
    const enter = await press(ta, 'Enter');
    expect(enter.defaultPrevented).toBe(false);
  });

  it('offers nothing during an IME conversion and looks again when it ends', async () => {
    const ta = await mount();
    await act(async () => {
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    await type(ta, ':smi');
    expect(options()).toEqual([]);
    await moveCaret(ta, 4); // selection events fire during a conversion too
    expect(options()).toEqual([]);
    await act(async () => {
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    expect(options()).toEqual(['😄:smile:', '😸:smile_cat:']);
  });
});
