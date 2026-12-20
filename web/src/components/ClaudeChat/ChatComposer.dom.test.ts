// @vitest-environment happy-dom
//
// The message box (docs/design.md §47 "画面"): Enter and ⌘+Enter send, Shift+Enter and the Enter that
// confirms an IME composition do not; with the send key set to ⌘+Enter only ⌘+Enter sends; while a turn runs the button is Stop.

import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ChatCommands, initialChatState } from '../../lib/claudeChat';
import { readDraft, resetDrafts, writeDraft } from '../../lib/chatDrafts';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import { useAppStore } from '../../store';
import { ChatComposer } from './ChatComposer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SELECTS = { chat: initialChatState(), model: 'opus' as const, effort: 'medium' as const, mode: 'auto' as const, onModel: vi.fn(), onEffort: vi.fn(), onMode: vi.fn() };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  resetDrafts();
  useAppStore.setState({ chatCmdEnterToSend: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: { onListCommands?: () => void; commands?: ChatCommands; draftFallbackKey?: string; busy?: boolean; ready?: boolean; taken?: boolean; dropped?: { seq: number; files: File[] } | null; draftKey?: string; onFilledChange?: (filled: boolean) => void }) {
  const { taken = true, ...rest } = props;
  const onSend = vi.fn(() => taken);
  const onInterrupt = vi.fn();
  const { commands, ...others } = rest;
  const chat = commands === undefined ? SELECTS.chat : { ...SELECTS.chat, commands };
  act(() => root.render(createElement(ChatComposer, { ...SELECTS, chat, busy: false, ready: true, ...others, onSend, onInterrupt })));
  return { onSend, onInterrupt };
}

function type(text: string) {
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return textarea;
}

function change(sel: HTMLSelectElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(sel, value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function press(textarea: HTMLTextAreaElement, init: KeyboardEventInit) {
  act(() => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });
}

describe('ChatComposer', () => {
  it('sends on ⌘+Enter and empties the box', () => {
    const { onSend } = render({});
    const ta = type('hello');
    press(ta, { key: 'Enter', metaKey: true });
    expect(onSend).toHaveBeenCalledWith('hello', []);
    expect(ta.value).toBe('');
  });

  it('keeps the text when the message was not taken (the connection is gone)', () => {
    const { onSend } = render({ taken: false });
    const ta = type('hello');
    press(ta, { key: 'Enter', metaKey: true });
    expect(onSend).toHaveBeenCalled();
    expect(ta.value).toBe('hello');
  });

  it('puts restored text back in front of what is typed', () => {
    const onSend = vi.fn(() => true);
    const base = { ...SELECTS, busy: false, ready: true, onSend, onInterrupt: vi.fn() };
    act(() => root.render(createElement(ChatComposer, { ...base, restored: null })));
    const ta = type('typed');
    act(() => root.render(createElement(ChatComposer, { ...base, restored: { seq: 1, text: 'queued' } })));
    expect(ta.value).toBe('queued\n\ntyped');
    act(() => root.render(createElement(ChatComposer, { ...base, restored: { seq: 1, text: 'queued' } })));
    expect(ta.value).toBe('queued\n\ntyped');
  });

  it('replaces what is typed with the prefill, focuses the box and tells whether it is filled', () => {
    const onFilled = vi.fn();
    const base = { ...SELECTS, busy: false, ready: true, onSend: vi.fn(() => true), onInterrupt: vi.fn(), onFilledChange: onFilled };
    act(() => root.render(createElement(ChatComposer, { ...base, prefill: null })));
    const ta = type('typed');
    expect(onFilled).toHaveBeenLastCalledWith(true);
    act(() => root.render(createElement(ChatComposer, { ...base, prefill: { seq: 1, text: 'rewound' } })));
    expect(ta.value).toBe('rewound');
    expect(document.activeElement).toBe(ta);
    type('rewound and edited');
    act(() => root.render(createElement(ChatComposer, { ...base, prefill: { seq: 1, text: 'rewound' } })));
    expect(ta.value).toBe('rewound and edited');
    act(() => root.render(createElement(ChatComposer, { ...base, prefill: { seq: 2, text: 'again' } })));
    expect(ta.value).toBe('again');
  });

  it('sends on a plain Enter by default, but not on Shift+Enter, in a composition, or when empty', () => {
    const { onSend } = render({});
    const ta = type('hello');
    press(ta, { key: 'Enter', shiftKey: true });
    press(ta, { key: 'Enter', isComposing: true });
    press(ta, { key: 'Enter', keyCode: 229 });
    press(ta, { key: 'Enter', metaKey: true, isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(ta.value).toBe('hello');
    const blank = type('  ');
    press(blank, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    const ta2 = type('hello');
    press(ta2, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('hello', []);
  });

  it('with the send key select on ⌘+Enter, only ⌘+Enter sends and the placeholder follows', () => {
    const { onSend } = render({});
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.placeholder).toContain('Enter to send, Shift+Enter');
    const sel = container.querySelector('select[aria-label="Send key"]') as HTMLSelectElement;
    expect([...sel.options].map((o) => o.textContent)).toEqual(['Enter to send', expect.stringMatching(/^(⌘|Ctrl)\+Enter to send$/)]);
    expect(sel.value).toBe('enter');
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    change(sel, 'cmd');
    expect(useAppStore.getState().chatCmdEnterToSend).toBe(true);
    expect(sel.value).toBe('cmd');
    expect(ta.placeholder).toContain('to send, Enter for a new line');
    type('hello');
    press(ta, { key: 'Enter' });
    press(ta, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    press(ta, { key: 'Enter', metaKey: true });
    expect(onSend).toHaveBeenCalledWith('hello', []);
    change(sel, 'enter');
    expect(useAppStore.getState().chatCmdEnterToSend).toBe(false);
    expect(ta.placeholder).toContain('Shift+Enter');
  });

  it('sends on a plain Enter while a turn runs too (the message is queued)', () => {
    const { onSend } = render({ busy: true });
    const ta = type('next');
    press(ta, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('next', []);
  });

  it('keeps the text until the server state is known', () => {
    const { onSend } = render({ ready: false });
    const ta = type('hello');
    press(ta, { key: 'Enter', metaKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(ta.value).toBe('hello');
  });

  it('is Stop while a turn runs: a round button named Stop whose title says it is working', () => {
    const { onInterrupt } = render({ busy: true });
    const stop = container.querySelector('button[aria-label="Stop"]') as HTMLButtonElement;
    expect(stop).not.toBeNull();
    expect(stop.title).toContain('Claude is working');
    expect(stop.title).toContain('Stop the current answer');
    expect(container.querySelector('button[aria-label="Send"]')).toBeNull();
    act(() => stop.click());
    expect(onInterrupt).toHaveBeenCalled();
  });

  it('grows the text area to its content up to 160px and shrinks back', () => {
    render({});
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    let height = 300;
    Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => height });
    type('a\nb\nc');
    expect(ta.style.height).toBe('160px');
    height = 60;
    type('a');
    expect(ta.style.height).toBe('60px');
  });

  describe('measuring the text area height (docs/design.md §47)', () => {
    const box = () => container.querySelector('[class*=composerBox]') as HTMLElement;

    it('holds the surrounding box at its current height while measuring, and releases it after', () => {
      render({});
      const ta = container.querySelector('textarea') as HTMLTextAreaElement;
      box().getBoundingClientRect = () => ({ height: 123.5 }) as DOMRect;
      const seen: Array<{ min: string; height: string }> = [];
      Object.defineProperty(ta, 'scrollHeight', {
        configurable: true,
        get: () => {
          seen.push({ min: box().style.minHeight, height: ta.style.height });
          return 60;
        },
      });
      type('a');
      expect(seen).toEqual([{ min: '123.5px', height: 'auto' }]);
      expect(box().style.minHeight).toBe('');
      expect(ta.style.height).toBe('60px');
    });

    it('releases the box even when reading scrollHeight throws', () => {
      render({});
      const ta = container.querySelector('textarea') as HTMLTextAreaElement;
      const b = box(); // the tree is torn down by the throw
      b.getBoundingClientRect = () => ({ height: 90 }) as DOMRect;
      Object.defineProperty(ta, 'scrollHeight', {
        configurable: true,
        get: () => {
          throw new Error('boom');
        },
      });
      expect(() => type('a')).toThrow();
      expect(b.style.minHeight).toBe('');
    });

    it('keeps the previous height while hidden (scrollHeight 0), and fits once visible', () => {
      let observed: (() => void) | null = null;
      const original = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
        constructor(cb: () => void) {
          observed = cb;
        }
        observe() {}
        disconnect() {}
      };
      try {
        render({});
        const ta = container.querySelector('textarea') as HTMLTextAreaElement;
        let height = 60;
        let width = 300;
        Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => height });
        Object.defineProperty(ta, 'clientWidth', { configurable: true, get: () => width });
        type('a');
        expect(ta.style.height).toBe('60px');
        height = 0; // display: none
        width = 0;
        type('a\nb\nc');
        expect(ta.style.height).toBe('60px');
        height = 100; // visible again, the width is back
        width = 300;
        act(() => observed?.());
        expect(ta.style.height).toBe('100px');
      } finally {
        (globalThis as { ResizeObserver?: unknown }).ResizeObserver = original;
      }
    });
  });

  it('draws the chosen text for each foot select (the width follows it, not the longest option)', () => {
    render({});
    const labels = [...container.querySelectorAll('span[aria-hidden="true"]')].map((e) => e.textContent).filter((t) => t !== '');
    expect(labels).toEqual(expect.arrayContaining(['Opus', 'Auto', 'Enter to send']));
  });

  it('the send button is disabled while there is nothing to send', () => {
    render({});
    const send = container.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    type('hi');
    expect(send.disabled).toBe(false);
  });

  describe('effort in the foot', () => {
    const select = (label: string) => container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null;
    const models = [
      { value: 'opus', resolved_model: 'claude-opus-4-8', effort_levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'sonnet', resolved_model: 'claude-sonnet-5-5', effort_levels: ['low', 'medium', 'high', 'max'] },
      { value: 'haiku', resolved_model: 'claude-haiku-4-5', effort_levels: [] },
    ];
    const withChat = (chat: Partial<ReturnType<typeof initialChatState>>, extra: { model?: 'opus' | 'sonnet' | 'haiku'; effort?: 'low' | 'medium' | 'xhigh' } = {}) => {
      const onEffort = vi.fn();
      act(() => root.render(createElement(ChatComposer, { ...SELECTS, chat: { ...initialChatState(), models, ...chat }, model: extra.model ?? 'opus', effort: extra.effort ?? 'medium', onEffort, busy: false, ready: true, onSend: vi.fn(), onInterrupt: vi.fn() })));
      return { onEffort };
    };

    it('sits right of the model, before the mode and the send key, and reports a change', () => {
      const { onEffort } = withChat({});
      const labels = [...container.querySelectorAll('select')].map((s) => s.getAttribute('aria-label'));
      expect(labels).toEqual(['Model', 'Effort', 'Mode', 'Send key']);
      expect(select('Effort')!.value).toBe('medium');
      expect([...select('Effort')!.options].map((o) => o.textContent)).toEqual(['Low', 'Medium', 'High', 'xHigh', 'Max']);
      change(select('Effort')!, 'high');
      expect(onEffort).toHaveBeenCalledWith('high');
    });

    it('is not drawn for a model without effort, but is for one the list does not know', () => {
      withChat({}, { model: 'haiku' });
      expect(select('Effort')).toBeNull();
      withChat({ models: null });
      expect(select('Effort')).not.toBeNull();
    });

    it('leaves out a level the model lacks and shows the saved one rounded down', () => {
      withChat({}, { model: 'sonnet', effort: 'xhigh' });
      expect([...select('Effort')!.options].map((o) => o.value)).toEqual(['low', 'medium', 'high', 'max']);
      expect(select('Effort')!.value).toBe('high');
      expect(select('Effort')!.parentElement!.querySelector('[aria-hidden]')!.textContent).toBe('High');
    });

    it('shows the conversation\'s effort and the reported model\'s levels while a process runs', () => {
      withChat({ running: true, model: 'claude-sonnet-5-5', effort: 'low' }, { effort: 'xhigh' });
      expect(select('Effort')!.value).toBe('low');
      withChat({ running: true, model: 'claude-haiku-4-5', effort: 'low' });
      expect(select('Effort')).toBeNull();
      // Not one of the aliases and not listed: the saved choice (haiku) says nothing about it.
      withChat({ running: true, model: 'custom-model', effort: 'low' }, { model: 'haiku' });
      expect(select('Effort')).not.toBeNull();
    });
  });

  describe('model and mode in the foot', () => {
    const select = (label: string) => container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
    const withChat = (chat: Partial<ReturnType<typeof initialChatState>>, extra: { model?: 'opus' | 'sonnet'; mode?: 'auto' | 'bypass' } = {}) => {
      const onModel = vi.fn();
      const onMode = vi.fn();
      act(() => root.render(createElement(ChatComposer, { ...SELECTS, chat: { ...initialChatState(), ...chat }, model: extra.model ?? 'opus', mode: extra.mode ?? 'auto', onModel, onMode, busy: false, ready: true, onSend: vi.fn(), onInterrupt: vi.fn() })));
      return { onModel, onMode };
    };

    it('shows the saved choices without a process and reports changes', () => {
      const { onModel, onMode } = withChat({});
      expect(select('Model').value).toBe('opus');
      expect(select('Mode').value).toBe('auto');
      change(select('Model'), 'sonnet');
      expect(onModel).toHaveBeenCalledWith('sonnet');
      change(select('Mode'), 'plan');
      expect(onMode).toHaveBeenCalledWith('plan');
    });

    it('lets what claude reported win while a process runs, and disables Bypass then', () => {
      withChat({ running: true, model: 'claude-sonnet-4-6', mode: 'default' });
      expect(select('Model').value).toBe('sonnet');
      expect(select('Mode').value).toBe('manual');
      expect(select('Model').parentElement!.querySelector('[aria-hidden]')!.textContent).toBe('Sonnet');
      expect(select('Mode').parentElement!.querySelector('[aria-hidden]')!.textContent).toBe('Manual');
      const bypass = [...select('Mode').options].find((o) => o.value === 'bypass')!;
      expect(bypass.disabled).toBe(true);
      expect(bypass.title).toContain('Bypass');
    });

    it('keeps Bypass enabled without a process, or in a process that runs in it', () => {
      withChat({});
      expect([...select('Mode').options].find((o) => o.value === 'bypass')!.disabled).toBe(false);
      withChat({ running: true, mode: 'bypassPermissions' });
      expect(select('Mode').value).toBe('bypass');
      expect([...select('Mode').options].find((o) => o.value === 'bypass')!.disabled).toBe(false);
    });
  });

  it('puts the attachments, the notice, the text area and the foot in one frame', () => {
    render({});
    const box = container.querySelector('textarea')!.parentElement!;
    expect(box.querySelector('[role="status"]')).not.toBeNull();
    expect(box.querySelector('button[aria-label="Attach files"]')).not.toBeNull();
    expect(box.querySelectorAll('select')).toHaveLength(4);
  });

  describe('attachments (docs/design.md §63)', () => {
    // Waits for the reading chip (data-attachment-reading) to clear instead of a fixed sleep: the
    // chain of FileReader reads (chatAttachments.ts `readAttachments`) takes real wall-clock time
    // that varies a lot by machine, so a fixed wait is either flaky (too short) or slow (too long).
    const settle = async () => {
      const deadline = Date.now() + 10_000;
      while (container.querySelector('[data-attachment-reading]') !== null && Date.now() < deadline) {
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      }
    };
    const png = () => new File([new Uint8Array([137, 80, 78, 71])], 'a.png', { type: 'image/png' });
    const txt = (name = 'notes.txt', body = 'hello') => new File([body], name, { type: 'text/plain' });

    async function attach(files: File[]) {
      const input = container.querySelector('input[type=file]') as HTMLInputElement;
      Object.defineProperty(input, 'files', { value: files, configurable: true });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await settle();
    }
    const names = () => Array.from(container.querySelectorAll('[data-attachment]')).map((e) => e.getAttribute('title'));
    const line = () => container.querySelector('[role=status]')?.textContent ?? null;

    it('lists what is attached above the box, and removes one with its ×', async () => {
      render({});
      await attach([png(), txt()]);
      expect(names()).toEqual(['a.png', 'notes.txt']);
      const remove = container.querySelector('button[aria-label$="a.pngを外す"], button[aria-label$="Remove a.png"]') as HTMLButtonElement;
      act(() => remove.click());
      expect(names()).toEqual(['notes.txt']);
    });

    it('turns away a file with a NUL and says so in one line, which the next attach clears', async () => {
      render({});
      await attach([new File([new Uint8Array([0, 1])], 'bin.dat')]);
      expect(names()).toEqual([]);
      expect(line()).toContain('bin.dat');
      await attach([txt()]);
      expect(line()).toBe('');
      expect(names()).toEqual(['notes.txt']);
    });

    it('refuses a 21st file and a file over its limit', async () => {
      render({});
      await attach(Array.from({ length: 21 }, (_, i) => txt(`f${i}.txt`)));
      expect(names()).toHaveLength(20);
      expect(line()).toContain('20');
      await attach([new File([new Uint8Array(513 * 1024).fill(65)], 'big.txt')]);
      expect(line()).toContain('big.txt');
    });

    it('sends with the files and then empties the row; files alone are enough', async () => {
      const { onSend } = render({});
      await attach([txt()]);
      const send = Array.from(container.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === 'Send' || b.getAttribute('aria-label') === '送信') as HTMLButtonElement;
      expect(send.disabled).toBe(false);
      act(() => send.click());
      expect(onSend).toHaveBeenCalledTimes(1);
      const [text, files] = onSend.mock.calls[0] as unknown as [string, { name: string; media_type: string; data: string }[]];
      expect(text).toBe('');
      expect(files).toMatchObject([{ name: 'notes.txt', media_type: 'text/plain', data: btoa('hello') }]);
      expect(names()).toEqual([]);
    });

    it('keeps the files when the message was not taken', async () => {
      render({ taken: false });
      await attach([txt()]);
      const ta = type('x');
      press(ta, { key: 'Enter', metaKey: true });
      expect(names()).toEqual(['notes.txt']);
    });

    it('takes files from a paste instead of text, and leaves a plain paste alone', async () => {
      render({});
      const ta = container.querySelector('textarea') as HTMLTextAreaElement;
      const paste = (files: File[]) => {
        const ev = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', { value: { files } });
        act(() => {
          ta.dispatchEvent(ev);
        });
        return ev;
      };
      expect(paste([]).defaultPrevented).toBe(false);
      expect(paste([png()]).defaultPrevented).toBe(true);
      await settle();
      expect(names()).toEqual(['a.png']);
    });

    it('takes the files of a drop', async () => {
      render({ dropped: { seq: 1, files: [txt('d.txt')] } });
      await settle();
      expect(names()).toEqual(['d.txt']);
    });

    it('does not send while files are being read, and sends them with the message once read', async () => {
      const { onSend } = render({});
      const ta = type('go');
      const input = container.querySelector('input[type=file]') as HTMLInputElement;
      Object.defineProperty(input, 'files', { value: [txt()], configurable: true });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(container.querySelector('[data-attachment-reading]')).not.toBeNull();
      press(ta, { key: 'Enter', metaKey: true });
      expect(onSend).not.toHaveBeenCalled();
      await settle();
      expect(container.querySelector('[data-attachment-reading]')).toBeNull();
      press(ta, { key: 'Enter', metaKey: true });
      expect(onSend).toHaveBeenCalledTimes(1);
      expect((onSend.mock.calls[0] as unknown as [string, unknown[]])[1]).toHaveLength(1);
    });

    it('sends blank text as empty text', async () => {
      const { onSend } = render({});
      await attach([txt()]);
      type('  \n');
      const send = Array.from(container.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === 'Send' || b.getAttribute('aria-label') === '送信') as HTMLButtonElement;
      act(() => send.click());
      expect((onSend.mock.calls[0] as unknown as [string])[0]).toBe('');
    });

    it('keeps the status line in place and says tooMany when a restored queue and the row pass the limit', () => {
      const onSend = vi.fn(() => true);
      const onRestoredTaken = vi.fn();
      const file = (i: number) => ({ name: `f${i}`, kind: 'text' as const, size: 1, media_type: 'text/plain', data: 'eA==', thumbnail: null });
      const base = { ...SELECTS, busy: false, ready: true, onSend, onInterrupt: vi.fn(), onRestoredTaken };
      act(() => root.render(createElement(ChatComposer, { ...base, restored: null })));
      expect(container.querySelector('[role=status]')?.textContent).toBe('');
      act(() => root.render(createElement(ChatComposer, { ...base, restored: { seq: 1, text: '', attachments: Array.from({ length: 21 }, (_, i) => file(i)) } })));
      expect(names()).toHaveLength(21);
      expect(onRestoredTaken).toHaveBeenCalled();
      const send = Array.from(container.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === 'Send' || b.getAttribute('aria-label') === '送信') as HTMLButtonElement;
      act(() => send.click());
      expect(onSend).not.toHaveBeenCalled();
      expect(line()).toContain('20');
    });

    it('counts a second attach that starts before the first has finished', async () => {
      render({});
      const input = container.querySelector('input[type=file]') as HTMLInputElement;
      const change = (files: File[]) => {
        Object.defineProperty(input, 'files', { value: files, configurable: true });
        act(() => {
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
      };
      change(Array.from({ length: 15 }, (_, i) => txt(`a${i}.txt`)));
      change(Array.from({ length: 15 }, (_, i) => txt(`b${i}.txt`)));
      await settle();
      expect(names()).toHaveLength(20);
      expect(line()).toContain('20');
    });

    it('calls onRestoredTaken once per restore, and marks Send busy while reading', async () => {
      const onSend = vi.fn(() => true);
      const onRestoredTaken = vi.fn();
      const file = { name: 'f', kind: 'text' as const, size: 1, media_type: 'text/plain', data: 'eA==', thumbnail: null };
      const base = { ...SELECTS, busy: false, ready: true, onSend, onInterrupt: vi.fn(), onRestoredTaken };
      act(() => root.render(createElement(ChatComposer, { ...base, restored: null })));
      act(() => root.render(createElement(ChatComposer, { ...base, restored: { seq: 1, text: 'a', attachments: [] } })));
      expect(onRestoredTaken).not.toHaveBeenCalled();
      act(() => root.render(createElement(ChatComposer, { ...base, restored: { seq: 2, text: '', attachments: [file] } })));
      act(() => root.render(createElement(ChatComposer, { ...base, restored: { seq: 2, text: '', attachments: [file] } })));
      expect(onRestoredTaken).toHaveBeenCalledTimes(1);
    });

    it('does not double the restored files under StrictMode', () => {
      const file = { name: 'f', kind: 'text' as const, size: 1, media_type: 'text/plain', data: 'eA==', thumbnail: null };
      const base = { ...SELECTS, busy: false, ready: true, onSend: vi.fn(() => true), onInterrupt: vi.fn() };
      act(() => root.render(createElement(StrictMode, null, createElement(ChatComposer, { ...base, restored: null }))));
      act(() => root.render(createElement(StrictMode, null, createElement(ChatComposer, { ...base, restored: { seq: 1, text: '', attachments: [file] } }))));
      expect(names()).toEqual(['f']);
    });
  });

  describe('kept drafts (docs/design.md §66)', () => {
    const txt = () => new File(['hello'], 'notes.txt', { type: 'text/plain' });
    // See the same helper in "attachments" above: waits for the reading chip to clear instead of a
    // fixed sleep, since the FileReader chain's real time varies a lot by machine.
    async function attach(files: File[]) {
      const input = container.querySelector('input[type=file]') as HTMLInputElement;
      Object.defineProperty(input, 'files', { value: files, configurable: true });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const deadline = Date.now() + 10_000;
      while (container.querySelector('[data-attachment-reading]') !== null && Date.now() < deadline) {
        await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      }
    }
    const names = () => Array.from(container.querySelectorAll('[data-attachment]')).map((e) => e.getAttribute('title'));
    const box = () => (container.querySelector('textarea') as HTMLTextAreaElement).value;
    const remount = (props: Parameters<typeof render>[0]) => {
      act(() => root.render(null));
      return render(props);
    };

    it('brings the text and the files back when the box is made again under the same key', async () => {
      render({ draftKey: '1:' });
      type('draft');
      await attach([txt()]);
      remount({ draftKey: '1:' });
      expect(box()).toBe('draft');
      expect(names()).toEqual(['notes.txt']);
    });

    it('starts empty under another key, and keeps nothing without a key', () => {
      render({ draftKey: '1:' });
      type('draft');
      remount({ draftKey: '1:2' });
      expect(box()).toBe('');
      render({});
      type('no key');
      remount({});
      expect(box()).toBe('');
    });

    it('is emptied by a send that was taken, not by one that was not', () => {
      render({ draftKey: '1:', taken: false });
      type('draft');
      press(container.querySelector('textarea') as HTMLTextAreaElement, { key: 'Enter', metaKey: true });
      remount({ draftKey: '1:' });
      expect(box()).toBe('draft');
      press(container.querySelector('textarea') as HTMLTextAreaElement, { key: 'Enter', metaKey: true });
      remount({ draftKey: '1:' });
      expect(box()).toBe('');
    });

    it('tells that the box is filled when it is made again with a kept text', () => {
      render({ draftKey: '1:' });
      type('draft');
      const onFilledChange = vi.fn();
      remount({ draftKey: '1:', onFilledChange });
      expect(onFilledChange).toHaveBeenLastCalledWith(true);
    });

    it('keeps what a restore put in the box, once, when the box is made again', async () => {
      const back = { name: 'q.txt', kind: 'text' as const, size: 1, thumbnail: null, media_type: 'text/plain', data: 'YQ==' };
      render({ draftKey: '1:' });
      act(() => root.render(createElement(ChatComposer, { ...SELECTS, busy: false, ready: true, onSend: vi.fn(), onInterrupt: vi.fn(), draftKey: '1:', restored: { seq: 1, text: 'queued', attachments: [back] } })));
      expect(box()).toBe('queued');
      remount({ draftKey: '1:' });
      expect(box()).toBe('queued');
      expect(names()).toEqual(['q.txt']);
    });

    it('keeps the text a prefill wrote when the box is made again', () => {
      render({ draftKey: '1:' });
      type('typed');
      act(() => root.render(createElement(ChatComposer, { ...SELECTS, busy: false, ready: true, onSend: vi.fn(), onInterrupt: vi.fn(), draftKey: '1:', prefill: { seq: 1, text: 'rewound' } })));
      expect(box()).toBe('rewound');
      remount({ draftKey: '1:' });
      expect(box()).toBe('rewound');
    });

    it('moves what is in the box to the new key when the key changes, and empties the old key', async () => {
      render({ draftKey: '1:' });
      type('typed');
      await attach([txt()]);
      render({ draftKey: '1:5' });
      expect(box()).toBe('typed');
      expect(names()).toEqual(['notes.txt']);
      remount({ draftKey: '1:' });
      expect(box()).toBe('');
      expect(names()).toEqual([]);
      remount({ draftKey: '1:5' });
      expect(box()).toBe('typed');
      expect(names()).toEqual(['notes.txt']);
    });

    const kept = (name: string) => ({ name, kind: 'text' as const, size: 1, thumbnail: null, media_type: 'text/plain', data: 'YQ==' });

    it('puts what is kept under the new key into an empty box when the key changes', () => {
      render({ draftKey: '1:' });
      writeDraft('1:5', 'earlier', [kept('e.txt')]);
      render({ draftKey: '1:5' });
      expect(box()).toBe('earlier');
      expect(names()).toEqual(['e.txt']);
      expect(readDraft('1:')).toBeUndefined();
    });

    it('puts what is kept under the new key before what is in the box when both have something', () => {
      render({ draftKey: '1:' });
      writeDraft('1:5', 'earlier', [kept('e.txt')]);
      type('typed');
      render({ draftKey: '1:5' });
      expect(box()).toBe('earlier\n\ntyped');
      expect(readDraft('1:5')?.text).toBe('earlier\n\ntyped');
      expect(readDraft('1:')).toBeUndefined();
    });

    it('takes the fallback key in when it is made, and empties it', () => {
      writeDraft('1:', 'before the row', [kept('f.txt')]);
      render({ draftKey: '1:5', draftFallbackKey: '1:' });
      expect(box()).toBe('before the row');
      expect(names()).toEqual(['f.txt']);
      expect(readDraft('1:')).toBeUndefined();
      expect(readDraft('1:5')?.text).toBe('before the row');
    });

    it('puts the fallback key and the key together, the older first', () => {
      const now = vi.spyOn(Date, 'now');
      now.mockReturnValue(1000);
      writeDraft('1:5', 'own', []);
      now.mockReturnValue(2000);
      writeDraft('1:', 'fallback', []);
      render({ draftKey: '1:5', draftFallbackKey: '1:' });
      expect(box()).toBe('own\n\nfallback');
      act(() => root.render(null));
      now.mockReturnValue(3000);
      writeDraft('1:5', 'own', []);
      now.mockReturnValue(2500);
      writeDraft('1:', 'older fallback', []);
      now.mockReturnValue(2600);
      writeDraft('1:5', 'own again', []);
      now.mockReturnValue(2000);
      writeDraft('1:', 'oldest fallback', []);
      render({ draftKey: '1:5', draftFallbackKey: '1:' });
      expect(box()).toBe('oldest fallback\n\nown again');
      now.mockRestore();
    });

    it('takes the fallback key in when the key changes, but not the old key it is the same as', () => {
      render({ draftKey: '1:', draftFallbackKey: undefined });
      type('typed');
      render({ draftKey: '1:5', draftFallbackKey: '1:' });
      expect(box()).toBe('typed');
      expect(readDraft('1:')).toBeUndefined();
      expect(readDraft('1:5')?.text).toBe('typed');
    });

    it('is empty under both keys when a send is taken, at once (before the effect would clear them)', () => {
      writeDraft('1:', 'fallback', []);
      render({ draftKey: '1:5', draftFallbackKey: '1:' });
      expect(box()).toBe('fallback');
      writeDraft('1:', 'written again', []);
      const ta = container.querySelector('textarea') as HTMLTextAreaElement;
      // The send and what follows it are one batch; the check is made inside it, before any effect runs.
      let after: [unknown, unknown] | null = null;
      act(() => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', metaKey: true }));
        after = [readDraft('1:5'), readDraft('1:')];
      });
      expect(after).toEqual([undefined, undefined]);
    });

    it('takes the fallback key in when only the fallback key appears (the chat became the first one)', () => {
      render({ draftKey: '1:12' });
      writeDraft('1:', 'x', []);
      render({ draftKey: '1:12', draftFallbackKey: '1:' });
      expect(box()).toBe('x');
      expect(readDraft('1:')).toBeUndefined();
      expect(readDraft('1:12')?.text).toBe('x');
    });

    it('puts a fallback key that appears in front of what is typed, without doubling the box', () => {
      render({ draftKey: '1:12' });
      type('typed');
      writeDraft('1:', 'x', []);
      render({ draftKey: '1:12', draftFallbackKey: '1:' });
      expect(box()).toBe('x\n\ntyped');
      expect(readDraft('1:12')?.text).toBe('x\n\ntyped');
    });

    it('does not double a restored file when the key changes in the same commit', async () => {
      const back = kept('q.txt');
      render({ draftKey: '1:' });
      writeDraft('1:5', 'earlier', [kept('e.txt')]);
      act(() => root.render(createElement(ChatComposer, { ...SELECTS, busy: false, ready: true, onSend: vi.fn(), onInterrupt: vi.fn(), draftKey: '1:5', restored: { seq: 1, text: '', attachments: [back] } })));
      expect(names()).toEqual(['q.txt', 'e.txt']);
      // The next attach is judged against a row of exactly these two (21 files would pass the limit of 20 only if doubled).
      await attach(Array.from({ length: 18 }, (_, i) => new File(['a'], `f${i}.txt`, { type: 'text/plain' })));
      expect(names()).toHaveLength(20);
      expect(container.querySelector('[role=status]')?.textContent).toBe('');
    });

    it('does not keep the refusal line', async () => {
      render({ draftKey: '1:' });
      await attach([new File([new Uint8Array([0, 1])], 'bin.dat')]);
      expect(container.querySelector('[role=status]')?.textContent).not.toBe('');
      remount({ draftKey: '1:' });
      expect(container.querySelector('[role=status]')?.textContent).toBe('');
    });

    it('does not keep a file that was still being read when the box went', async () => {
      render({ draftKey: '1:' });
      const input = container.querySelector('input[type=file]') as HTMLInputElement;
      Object.defineProperty(input, 'files', { value: [txt()], configurable: true });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      act(() => root.render(null));
      await act(async () => { await new Promise((r) => setTimeout(r, 500)); });
      render({ draftKey: '1:' });
      expect(names()).toEqual([]);
    });
  });

  describe('skill completion (§73)', () => {
    const list = [
      { name: 'code-review', description: 'Review a change (user)', argument_hint: '[level]', aliases: ['review'] },
      { name: 'rewind', description: 'Rewind\nsecond line', argument_hint: '', aliases: [] },
      { name: 'anthropic-skills:docx', description: 'Word', argument_hint: '', aliases: [] },
    ];
    const ready: ChatCommands = { status: 'ready', list };
    // The completion is for a box the reader is in.
    const focus = () => act(() => (container.querySelector('textarea') as HTMLTextAreaElement).focus());
    const open = (props: Parameters<typeof render>[0]) => {
      const r = render(props);
      focus();
      return r;
    };
    const rows = () => Array.from(container.querySelectorAll('[role="option"]')).map((o) => o.textContent ?? '');
    const selected = () => container.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? null;

    it('asks for the list once when a `/` starts the text', () => {
      const onListCommands = vi.fn();
      open({ onListCommands, commands: { status: 'loading' } });
      type('/');
      type('/r');
      type('/re');
      expect(onListCommands).toHaveBeenCalledTimes(1);
      type('');
      type('/');
      expect(onListCommands).toHaveBeenCalledTimes(2);
    });

    it('does not ask when the text does not start with a slash or the connection is not ready', () => {
      const onListCommands = vi.fn();
      open({ onListCommands, commands: { status: 'none' } });
      type('hello /');
      expect(onListCommands).not.toHaveBeenCalled();
      open({ onListCommands, commands: { status: 'none' }, ready: false });
      type('/');
      expect(onListCommands).not.toHaveBeenCalled();
    });

    it('lists, filters (aliases and parts too) and shows the matching alias', () => {
      open({ commands: ready });
      type('/');
      expect(rows()).toHaveLength(3);
      expect(rows()[0]).toBe('/anthropic-skills:docx' + 'Word');
      type('/re');
      expect(rows()).toEqual(['/rewindRewind', '/code-review(/review)[level]Review a change(user)']);
      type('/docx');
      expect(rows()).toEqual(['/anthropic-skills:docxWord']);
      type('/zzz');
      expect(rows()).toEqual([]);
      expect(container.querySelector('[role="listbox"]')).toBeNull();
    });

    it('is not shown while loading text, shows one line then, and nothing after a failure', () => {
      open({ commands: { status: 'loading' } });
      type('/');
      expect(container.querySelector('[role="status"]:not(p)')?.textContent).toBe('Loading…');
      open({ commands: { status: 'failed' } });
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      expect(container.textContent).not.toContain('Loading…');
    });

    it('selects with the arrows (stopping at the ends) and takes with Tab', () => {
      open({ commands: ready });
      const ta = type('/');
      expect(selected()).toContain('anthropic-skills:docx');
      press(ta, { key: 'ArrowUp' });
      expect(selected()).toContain('anthropic-skills:docx');
      press(ta, { key: 'ArrowDown' });
      press(ta, { key: 'ArrowDown' });
      press(ta, { key: 'ArrowDown' });
      expect(selected()).toContain('rewind');
      expect(ta.getAttribute('aria-activedescendant')).toBe(container.querySelector('[aria-selected="true"]')!.id);
      expect(ta.getAttribute('aria-expanded')).toBe('true');
      press(ta, { key: 'Tab' });
      expect(ta.value).toBe('/rewind ');
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      expect(ta.getAttribute('aria-expanded')).toBe('false');
    });

    it('takes with Enter instead of sending, even when Enter is a new line', () => {
      const { onSend } = open({ commands: ready });
      const ta = type('/code');
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      act(() => void ta.dispatchEvent(ev));
      expect(ev.defaultPrevented).toBe(true);
      expect(ta.value).toBe('/code-review ');
      expect(onSend).not.toHaveBeenCalled();
      useAppStore.setState({ chatCmdEnterToSend: true });
      type('/rew');
      press(ta, { key: 'Enter' });
      expect(ta.value).toBe('/rewind ');
      expect(onSend).not.toHaveBeenCalled();
    });

    it('sends with ⌘+Enter, closing the list', () => {
      const { onSend } = open({ commands: ready });
      const ta = type('/rew');
      press(ta, { key: 'Enter', metaKey: true });
      expect(onSend).toHaveBeenCalledWith('/rew', []);
      expect(container.querySelector('[role="listbox"]')).toBeNull();
    });

    it('closes on Esc without letting it out, and stays closed while the word goes on', () => {
      open({ commands: ready });
      const ta = type('/re');
      const outside = vi.fn();
      document.addEventListener('keydown', outside);
      press(ta, { key: 'Escape' });
      document.removeEventListener('keydown', outside);
      expect(outside).not.toHaveBeenCalled();
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      type('/rev');
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      type('');
      type('/');
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    });

    it('lets Esc out when nothing is open', () => {
      open({ commands: ready });
      const ta = type('hello');
      const outside = vi.fn();
      document.addEventListener('keydown', outside);
      press(ta, { key: 'Escape' });
      document.removeEventListener('keydown', outside);
      expect(outside).toHaveBeenCalled();
    });

    it('takes a row by a click, which leaves the focus in the box', () => {
      open({ commands: ready });
      const ta = type('/');
      ta.focus();
      const list = container.querySelector('[role="listbox"]')!;
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      act(() => void list.dispatchEvent(down));
      // The mouse goes up too (else React keeps its `mouseDown` and no `onSelect` is heard in the tests after).
      act(() => void ta.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));
      expect(down.defaultPrevented).toBe(true);
      const second = container.querySelectorAll('[role="option"]')[1] as HTMLElement;
      act(() => second.click());
      expect(ta.value).toBe('/code-review ');
      expect(document.activeElement).toBe(ta);
    });

    it('leaves the keys to an IME composition', () => {
      const { onSend } = open({ commands: ready });
      const ta = type('/re');
      press(ta, { key: 'Enter', isComposing: true });
      press(ta, { key: 'Enter', keyCode: 229 });
      press(ta, { key: 'Escape', isComposing: true });
      expect(ta.value).toBe('/re');
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
      expect(onSend).not.toHaveBeenCalled();
    });

    it('does not open after a space', () => {
      open({ commands: ready });
      type('/code-review ');
      expect(container.querySelector('[role="listbox"]')).toBeNull();
    });

    it('does not ask or open for a draft that starts with a slash until the box is focused', () => {
      const onListCommands = vi.fn();
      render({ onListCommands, commands: ready, draftKey: '1:' + 'x' });
      writeDraft('1:y', '/re', []);
      render({ onListCommands, commands: ready, draftKey: '1:y' });
      expect(onListCommands).not.toHaveBeenCalled();
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      focus();
      expect(onListCommands).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    });

    it('closes when the box loses the focus', () => {
      open({ commands: ready });
      const ta = type('/re');
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
      act(() => ta.blur());
      expect(container.querySelector('[role="listbox"]')).toBeNull();
    });

    it('closes when the caret leaves the word, and stays closed after Esc even if it comes back', () => {
      open({ commands: ready });
      const ta = type('/re arg');
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      ta.setSelectionRange(2, 2);
      act(() => void ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })));
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
      ta.setSelectionRange(6, 6);
      act(() => void ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })));
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      ta.setSelectionRange(2, 2);
      act(() => void ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })));
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
      press(ta, { key: 'Escape' });
      ta.setSelectionRange(6, 6);
      act(() => void ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })));
      ta.setSelectionRange(2, 2);
      act(() => void ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })));
      expect(container.querySelector('[role="listbox"]')).toBeNull();
    });

    it('asks when the connection becomes ready while the caret is in a slash word', () => {
      const onListCommands = vi.fn();
      open({ onListCommands, commands: { status: 'none' }, ready: false });
      type('/re');
      expect(onListCommands).not.toHaveBeenCalled();
      render({ onListCommands, commands: { status: 'none' }, ready: true });
      expect(onListCommands).toHaveBeenCalledTimes(1);
    });

    it('treats Shift+Enter as a new line: it is typed and the list closes', () => {
      const { onSend } = open({ commands: ready });
      const ta = type('/re');
      const ev = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
      act(() => void ta.dispatchEvent(ev));
      expect(ev.defaultPrevented).toBe(false);
      type('/re\n');
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      expect(onSend).not.toHaveBeenCalled();
    });

    it('asks again after a failure only when the slash word starts anew, not on each focus', () => {
      const onListCommands = vi.fn();
      open({ onListCommands, commands: { status: 'failed' } });
      const ta = type('/');
      expect(onListCommands).toHaveBeenLastCalledWith(true);
      onListCommands.mockClear();
      act(() => ta.blur());
      focus();
      expect(onListCommands).toHaveBeenCalledTimes(1);
      expect(onListCommands).toHaveBeenLastCalledWith(false);
      type('');
      onListCommands.mockClear();
      type('/');
      expect(onListCommands).toHaveBeenLastCalledWith(true);
    });

    it('opens again when a whole text is replaced by a slash after Esc', () => {
      open({ commands: ready });
      const ta = type('/re');
      press(ta, { key: 'Escape' });
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      type('/');
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    });

    it('sends on Enter while only the loading line shows', () => {
      const { onSend } = open({ commands: { status: 'loading' } });
      const ta = type('/re');
      expect(container.querySelector('[role="status"]:not(p)')).not.toBeNull();
      press(ta, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('/re', []);
    });
  });
});

// docs/design.md §77: the server refuses a change of model, effort or mode while a scheduled run goes.
describe('during a scheduled run', () => {
  it('disables the model, effort and mode selects, with the reason as their title', () => {
    const run = { trigger: 'schedule' as const, scheduleId: 1, due: '2026-11-28 09:00', manual: false };
    act(() => root.render(createElement(ChatComposer, { ...SELECTS, chat: { ...SELECTS.chat, running: true, scheduledRun: run }, busy: true, ready: true, onSend: vi.fn(() => true), onInterrupt: vi.fn() })));
    const selects = [...container.querySelectorAll('select')];
    expect(selects.length).toBeGreaterThanOrEqual(3);
    for (const name of ['Model', 'Mode']) {
      const sel = container.querySelector(`select[aria-label="${name}"]`) as HTMLSelectElement;
      expect(sel.disabled).toBe(true);
      expect(sel.title).toBe("Can't be changed during a scheduled run");
    }
    // The send key choice is the web's own and stays.
    expect((container.querySelector('select[aria-label="Send key"]') as HTMLSelectElement | null)?.disabled ?? false).toBe(false);
  });

  it('leaves them alone otherwise', () => {
    render({});
    expect((container.querySelector('select[aria-label="Model"]') as HTMLSelectElement).disabled).toBe(false);
  });
});

// docs/design.md §98: attachments and voice input are not offered from outside.
describe('ChatComposer from outside', () => {
  let undo: () => void;
  beforeEach(() => {
    undo = overrideRemoteModeForStory(true);
  });
  afterEach(() => undo());

  it('has no clip, no microphone and no file input', () => {
    render({});
    expect(container.querySelector('button[aria-label="Attach files"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Voice input"]')).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Send"]')).not.toBeNull();
  });

  it('attaches nothing from a drop or a paste, and still sends text', () => {
    const { onSend } = render({ dropped: { seq: 1, files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } });
    expect(container.querySelector('[data-attachment]')).toBeNull();
    const ta = type('hello');
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData?: unknown };
    paste.clipboardData = { files: [new File(['x'], 'b.txt')] };
    act(() => void ta.dispatchEvent(paste));
    expect(paste.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-attachment]')).toBeNull();
    press(ta, { key: 'Enter', metaKey: true });
    expect(onSend).toHaveBeenCalledWith('hello', []);
  });
});

// The narrow screen (docs/design.md §98): Enter is a new line and Send is the button, no send key choice; model, mode and effort are one row above the
// text when the box is wide enough (400px), else behind one `Settings` button that opens a sheet.
describe('ChatComposer on the narrow screen', () => {
  const widthBefore = window.innerWidth;
  afterEach(() => {
    useAppStore.setState({ windowWidth: 1280 });
    window.innerWidth = widthBefore;
  });
  function narrowRender(width: number) {
    window.innerWidth = width;
    useAppStore.setState({ windowWidth: width });
    return render({});
  }

  it('makes Enter a new line, sends with the button and with ⌘+Enter, and has no send key select', () => {
    const { onSend } = narrowRender(390);
    const ta = type('hello');
    press(ta, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(container.querySelector('select[aria-label="Send key"]')).toBeNull();
    act(() => (container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSend).toHaveBeenCalledWith('hello', []);
    // The saved choice is untouched.
    expect(useAppStore.getState().chatCmdEnterToSend).toBe(false);
  });

  it('puts model, mode and effort in one row above the text from 400px', () => {
    narrowRender(430);
    const row = container.querySelector('[data-chat-settings-row]')!;
    expect(row.querySelectorAll('select').length).toBe(3);
    expect(container.querySelector('button[aria-haspopup="dialog"]')).toBeNull();
    expect(container.querySelector('[data-chat-settings-row]')!.compareDocumentPosition(container.querySelector('textarea')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('under 400px has one Settings button, and the sheet holds the three', () => {
    narrowRender(390);
    expect(container.querySelector('[data-chat-settings-row]')).toBeNull();
    expect(container.querySelectorAll('select').length).toBe(0);
    const open = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Settings')!;
    act(() => open.click());
    const sheet = container.querySelector('[role="dialog"][aria-label="Settings"]')!;
    expect(sheet.querySelectorAll('select').length).toBe(3);
    change(sheet.querySelector('select[aria-label="Mode"]') as HTMLSelectElement, 'plan');
    expect(SELECTS.onMode).toHaveBeenCalledWith('plan');
    act(() => (sheet.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('has a placeholder that does not name the send key', () => {
    narrowRender(390);
    expect((container.querySelector('textarea') as HTMLTextAreaElement).placeholder).toBe('Message Claude');
  });

  it('the Settings sheet is modal, takes the focus on its first select, gives it back to the button, and goes when the width reaches the row\'s', () => {
    // The stubs are in before the first render, so the box observes its own width in the same mount.
    const callbacks: (() => void)[] = [];
    const RO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    let width = 390;
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width }) as DOMRect);
    try {
      narrowRender(390);
      const open = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Settings') as HTMLButtonElement;
      act(() => open.click());
      const sheet = container.querySelector('[role="dialog"]')!;
      expect(sheet.getAttribute('aria-modal')).toBe('true');
      expect(document.activeElement).toBe(sheet.querySelector('select'));
      // Tab goes round inside the sheet.
      const close = sheet.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
      const selects = sheet.querySelectorAll('select');
      selects[selects.length - 1]!.focus();
      act(() => {
        sheet.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(close);
      act(() => close.click());
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(open);
      // Open again; the same box then grows to 420px: the row replaces the sheet.
      act(() => open.click());
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      width = 420;
      act(() => callbacks.forEach((cb) => cb()));
      expect(container.querySelector('[data-chat-settings-row]')).not.toBeNull();
      expect(container.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      rect.mockRestore();
      globalThis.ResizeObserver = RO;
    }
  });
});

// docs/design.md §110: the Up key goes back through what was sent in this conversation.
describe('going back through earlier input (§110)', () => {
  const LIST = ['one', 'two\nlines', '/skill'];
  const ready: ChatCommands = { status: 'ready', list: [{ name: 'skill', description: 'A skill', argument_hint: '', aliases: [] }] };
  type Extra = Partial<Parameters<typeof ChatComposer>[0]>;
  let history: () => readonly string[];
  let onSend: ReturnType<typeof vi.fn>;
  const ta = () => container.querySelector('textarea') as HTMLTextAreaElement;
  function mount(extra: Extra = {}, strict = false) {
    const props = { ...SELECTS, chat: { ...SELECTS.chat, commands: ready }, busy: false, ready: true, onSend, onInterrupt: vi.fn(), history, ...extra } as Parameters<typeof ChatComposer>[0];
    const el = createElement(ChatComposer, props);
    act(() => root.render(strict ? createElement(StrictMode, null, el) : el));
  }
  function rerender(extra: Extra, strict = false) {
    mount(extra, strict);
  }
  const key = (k: string, init: KeyboardEventInit = {}) => {
    const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    act(() => {
      ta().dispatchEvent(ev);
    });
    // The key's up and the select that a real browser sends afterwards (the box's own caret must not count as a move).
    act(() => {
      ta().dispatchEvent(new KeyboardEvent('keyup', { key: k, bubbles: true }));
      document.dispatchEvent(new Event('selectionchange'));
    });
    return ev;
  };
  const up = (init?: KeyboardEventInit) => key('ArrowUp', init);
  const down = (init?: KeyboardEventInit) => key('ArrowDown', init);
  /** The caret moved by hand: the way it moves (keys, a click, a selection) is told by the events. */
  function moveCaret(from: number, to = from, via: 'select' | 'click' | 'keyup' = 'select') {
    act(() => {
      ta().focus();
      ta().setSelectionRange(from, to);
      // React hears `select` through the document's `selectionchange` (and the keys and the mouse).
      if (via === 'select') document.dispatchEvent(new Event('selectionchange'));
      else ta().dispatchEvent(via === 'keyup' ? new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }) : new Event(via, { bubbles: true }));
    });
  }
  const caretAtEnd = () => ta().selectionStart === ta().value.length && ta().selectionEnd === ta().value.length;
  const rows = () => container.querySelectorAll('[role="option"]').length;
  const focus = () => act(() => ta().focus());

  beforeEach(() => {
    history = () => LIST;
    onSend = vi.fn(() => true);
  });

  it('does nothing without history: the key is not taken', () => {
    history = () => [];
    mount();
    expect(up().defaultPrevented).toBe(false);
    expect(ta().value).toBe('');
    mount({ history: undefined });
    expect(up().defaultPrevented).toBe(false);
  });

  it('starts with Up on an empty box and goes to older messages, stopping at the oldest', () => {
    mount();
    expect(up().defaultPrevented).toBe(true);
    expect(ta().value).toBe('/skill');
    expect(caretAtEnd()).toBe(true);
    up();
    expect(ta().value).toBe('two\nlines');
    up();
    expect(ta().value).toBe('one');
    expect(up().defaultPrevented).toBe(true);
    expect(ta().value).toBe('one');
  });

  it('does not start with a selection, with the caret not at the start, or with a modifier', () => {
    mount();
    type('draft');
    moveCaret(0, 3);
    expect(up().defaultPrevented).toBe(false);
    moveCaret(2);
    expect(up().defaultPrevented).toBe(false);
    moveCaret(0);
    for (const init of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(up(init).defaultPrevented).toBe(false);
      expect(ta().value).toBe('draft');
    }
    expect(down().defaultPrevented).toBe(false);
    expect(ta().value).toBe('draft');
    expect(up().defaultPrevented).toBe(true);
    expect(ta().value).toBe('/skill');
  });

  it('does not take the keys of an IME composition', () => {
    mount();
    expect(up({ isComposing: true }).defaultPrevented).toBe(false);
    expect(up({ keyCode: 229 }).defaultPrevented).toBe(false);
    expect(ta().value).toBe('');
    up();
    expect(down({ isComposing: true }).defaultPrevented).toBe(false);
    expect(ta().value).toBe('/skill');
  });

  it('comes back with Down to the draft, with the caret at its start, and ends there', () => {
    mount();
    type('first\nsecond');
    moveCaret(0);
    up();
    up();
    expect(ta().value).toBe('two\nlines');
    down();
    expect(ta().value).toBe('/skill');
    expect(down().defaultPrevented).toBe(true);
    expect(ta().value).toBe('first\nsecond');
    expect(ta().selectionStart).toBe(0);
    expect(ta().selectionEnd).toBe(0);
    // Not going back any more: Down is the browser's.
    expect(down().defaultPrevented).toBe(false);
    // And Up starts again from the newest.
    up();
    expect(ta().value).toBe('/skill');
    down();
    expect(ta().value).toBe('first\nsecond');
  });

  it('puts the caret at the end of a message with several lines and goes on with Up from there', () => {
    mount();
    up();
    up();
    expect(ta().value).toBe('two\nlines');
    expect(caretAtEnd()).toBe(true);
    // The caret is still the one this box put there: Up goes on although the text has two lines.
    expect(up().defaultPrevented).toBe(true);
    expect(ta().value).toBe('one');
  });

  it('puts the caret at the end also when the message is the one that was in the box', () => {
    history = () => ['same'];
    mount();
    type('same');
    moveCaret(0);
    up();
    expect(ta().value).toBe('same');
    expect(caretAtEnd()).toBe(true);
  });

  it('brings the start of a long draft into view when it comes back', () => {
    history = () => ['long'];
    mount();
    type('a long\ndraft');
    moveCaret(0);
    up();
    expect(ta().scrollTop).toBe(0);
    Object.defineProperty(ta(), 'scrollHeight', { value: 500, configurable: true });
    act(() => {
      ta().scrollTop = 300;
    });
    down();
    expect(ta().value).toBe('a long\ndraft');
    expect(ta().scrollTop).toBe(0);
  });

  it.each(['select first', 'key first'])('is not thrown off by a move of the caret that comes in the same batch as the key (%s)', (order) => {
    mount();
    type('d');
    moveCaret(0);
    up();
    up();
    expect(ta().value).toBe('two\nlines');
    // Home and Up without a render between: the box hears a `select` (with the old state) and the key together.
    act(() => {
      ta().focus();
      ta().setSelectionRange(0, 0);
      const keydown = () => ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const select = () => document.dispatchEvent(new Event('selectionchange'));
      if (order === 'select first') {
        select();
        keydown();
      } else {
        keydown();
        select();
      }
    });
    expect(ta().value).toBe('one');
    expect(caretAtEnd()).toBe(true);
    down();
    expect(ta().value).toBe('two\nlines');
  });

  it('brings the end of a long message into view', () => {
    history = () => ['long'];
    mount();
    Object.defineProperty(ta(), 'scrollHeight', { value: 500, configurable: true });
    up();
    expect(ta().scrollTop).toBe(500);
  });

  it.each(['select', 'click', 'keyup'] as const)('goes back to the browser\'s own Up / Down once the caret was moved by hand (%s)', (via) => {
    mount();
    up();
    up();
    expect(ta().value).toBe('two\nlines');
    moveCaret(2, 2, via);
    expect(up().defaultPrevented).toBe(false);
    expect(down().defaultPrevented).toBe(false);
    expect(ta().value).toBe('two\nlines');
    // Back at the end by hand: still a move, Up is the browser's; Down is the box's again at the end.
    moveCaret(ta().value.length, ta().value.length, via);
    expect(up().defaultPrevented).toBe(false);
    expect(ta().value).toBe('two\nlines');
    // At the start Up goes back again, with a new message the caret is the box's again.
    moveCaret(0, 0, via);
    expect(up().defaultPrevented).toBe(true);
    expect(ta().value).toBe('one');
    expect(caretAtEnd()).toBe(true);
    expect(up().defaultPrevented).toBe(true);
  });

  it('takes Down at the end after the caret was moved and brought back', () => {
    mount();
    up();
    moveCaret(2);
    moveCaret(ta().value.length);
    expect(down().defaultPrevented).toBe(true);
    expect(ta().value).toBe('');
  });

  it('counts a selection made after the message came as a move', () => {
    mount();
    up();
    moveCaret(0, ta().value.length);
    expect(up().defaultPrevented).toBe(false);
    expect(ta().value).toBe('/skill');
  });

  it('works under StrictMode', () => {
    mount({}, true);
    type('d');
    moveCaret(0);
    up();
    up();
    expect(ta().value).toBe('two\nlines');
    down();
    down();
    expect(ta().value).toBe('d');
  });

  it('uses the order of when it started, whatever is added meanwhile, and asks only at the start', () => {
    let list: readonly string[] = ['a', 'b'];
    const asked = vi.fn(() => list);
    mount({ history: asked });
    up();
    list = ['a', 'b', 'c'];
    rerender({ history: asked });
    up();
    expect(ta().value).toBe('a');
    down();
    expect(ta().value).toBe('b');
    expect(asked).toHaveBeenCalledTimes(1);
    down();
    down();
    up();
    expect(ta().value).toBe('c');
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('does not ask for the history while it renders', () => {
    const asked = vi.fn(() => LIST);
    mount({ history: asked });
    type('abc');
    expect(asked).not.toHaveBeenCalled();
  });

  describe('ending', () => {
    // Typing, a paste and a cut are all input events; voice input is in ChatComposer.voice.dom.test.ts.
    it('ends by an edit and drops the draft', () => {
      mount({ draftKey: '1:' });
      type('draft');
      moveCaret(0);
      up();
      type('edited');
      expect(readDraft('1:')?.text).toBe('edited');
      expect(down().defaultPrevented).toBe(false);
      expect(ta().value).toBe('edited');
      // A new going back has the edited text as its draft.
      moveCaret(0);
      up();
      down();
      expect(ta().value).not.toBe('draft');
    });

    it('ends by a sent message and then starts over from the newest', () => {
      mount();
      type('draft');
      moveCaret(0);
      up();
      press(ta(), { key: 'Enter', metaKey: true });
      expect(onSend).toHaveBeenCalledWith('/skill', []);
      expect(ta().value).toBe('');
      expect(down().defaultPrevented).toBe(false);
      up();
      expect(ta().value).toBe('/skill');
      down();
      expect(ta().value).toBe('');
    });

    it('stays where it was when the message was not taken', () => {
      onSend = vi.fn(() => false);
      mount();
      type('draft');
      moveCaret(0);
      up();
      up();
      press(ta(), { key: 'Enter', metaKey: true });
      expect(onSend).toHaveBeenCalledWith('two\nlines', []);
      expect(ta().value).toBe('two\nlines');
      down();
      down();
      expect(ta().value).toBe('draft');
    });

    it('ends by the prefill and by the fill, which replace the box', () => {
      for (const which of ['prefill', 'fill'] as const) {
        mount();
        type('draft');
        moveCaret(0);
        up();
        rerender({ [which]: { seq: 1, text: 'replaced' } });
        expect(ta().value).toBe('replaced');
        expect(down().defaultPrevented).toBe(false);
        expect(ta().value).toBe('replaced');
        act(() => root.render(null));
      }
    });

    it('goes back to the draft when a restore comes, and puts the restored text in front of it', () => {
      mount({ draftKey: '1:' });
      type('draft');
      moveCaret(0);
      up();
      rerender({ draftKey: '1:', restored: { seq: 1, text: 'queued' } });
      expect(ta().value).toBe('queued\n\ndraft');
      expect(down().defaultPrevented).toBe(false);
      expect(readDraft('1:')?.text).toBe('queued\n\ndraft');
    });

    it('goes back to the draft when the key changes, and merges what is kept under the new key', () => {
      writeDraft('2:', 'kept', []);
      mount({ draftKey: '1:' });
      type('draft');
      moveCaret(0);
      up();
      rerender({ draftKey: '2:' });
      expect(ta().value).toBe('kept\n\ndraft');
      expect(readDraft('2:')?.text).toBe('kept\n\ndraft');
      expect(readDraft('1:')).toBeUndefined();
      expect(down().defaultPrevented).toBe(false);
    });

    it('moves the draft, not the message, to a new key that has nothing kept', () => {
      mount({ draftKey: '1:' });
      type('draft');
      moveCaret(0);
      up();
      rerender({ draftKey: '2:' });
      expect(ta().value).toBe('draft');
      expect(readDraft('2:')?.text).toBe('draft');
    });

    it('keeps the draft when a key change and a restore come in the same render', () => {
      writeDraft('2:', 'kept', []);
      mount({ draftKey: '1:' });
      type('draft');
      moveCaret(0);
      up();
      rerender({ draftKey: '2:', restored: { seq: 1, text: 'queued' } });
      expect(ta().value).toBe('queued\n\nkept\n\ndraft');
      expect(ta().value).not.toContain('/skill');
    });

    it('puts the draft back with the caret at the start when only the fallback key changes, and asks for no list for a `/` draft', () => {
      const onListCommands = vi.fn();
      mount({ draftKey: '1:', draftFallbackKey: '1:a', onListCommands });
      focus();
      type('/sk');
      moveCaret(0, 0, 'click');
      up();
      onListCommands.mockClear();
      act(() => {
        ta().scrollTop = 300;
      });
      rerender({ draftKey: '1:', draftFallbackKey: '1:b', onListCommands });
      expect(ta().scrollTop).toBe(0);
      expect(ta().value).toBe('/sk');
      expect(ta().selectionStart).toBe(0);
      expect(ta().selectionEnd).toBe(0);
      expect(rows()).toBe(0);
      expect(onListCommands).not.toHaveBeenCalled();
      expect(down().defaultPrevented).toBe(false);
    });

    it('keeps the draft caret at the start for a blank restored text, and asks for no list', () => {
      const onListCommands = vi.fn();
      mount({ draftKey: '1:', onListCommands });
      focus();
      type('/sk');
      moveCaret(0, 0, 'click');
      up();
      onListCommands.mockClear();
      act(() => {
        ta().scrollTop = 300;
      });
      rerender({ draftKey: '1:', onListCommands, restored: { seq: 1, text: '' } });
      expect(ta().value).toBe('/sk');
      expect(ta().selectionStart).toBe(0);
      expect(ta().scrollTop).toBe(0);
      expect(rows()).toBe(0);
      expect(onListCommands).not.toHaveBeenCalled();
    });

    it('keeps the draft caret at the start when what is kept under the new key is attachments only', () => {
      const onListCommands = vi.fn();
      writeDraft('2:', '', [{ id: 1, name: 'a.txt', mediaType: 'text/plain', kind: 'text', data: 'x' } as never]);
      mount({ draftKey: '1:', onListCommands });
      focus();
      type('/sk');
      moveCaret(0, 0, 'click');
      up();
      onListCommands.mockClear();
      rerender({ draftKey: '2:', onListCommands });
      expect(ta().value).toBe('/sk');
      expect(ta().selectionStart).toBe(0);
      expect(rows()).toBe(0);
      expect(onListCommands).not.toHaveBeenCalled();
    });

    it('keeps the draft when a key change and a restore come in the same render under StrictMode', () => {
      writeDraft('2:', 'kept', []);
      mount({ draftKey: '1:' }, true);
      type('draft');
      moveCaret(0);
      up();
      rerender({ draftKey: '2:', restored: { seq: 1, text: 'queued' } }, true);
      expect(ta().value).toBe('queued\n\nkept\n\ndraft');
      expect(down().defaultPrevented).toBe(false);
    });

    it('does not change the attachments', async () => {
      const file = { id: 1, name: 'a.txt', mediaType: 'text/plain', kind: 'text', data: 'x' } as unknown as Parameters<NonNullable<Extra['initialAttachments']>['map']>[0];
      mount({ initialAttachments: [file as never], draftKey: '1:' });
      up();
      expect(container.querySelectorAll('[data-attachment]')).toHaveLength(1);
      down();
      expect(container.querySelectorAll('[data-attachment]')).toHaveLength(1);
      expect(readDraft('1:')?.attachments).toHaveLength(1);
    });
  });

  describe('the kept draft (§66)', () => {
    it('keeps the draft while a message is shown, and not the message', () => {
      mount({ draftKey: '1:' });
      type('draft');
      moveCaret(0);
      up();
      expect(ta().value).toBe('/skill');
      expect(readDraft('1:')?.text).toBe('draft');
      const at = readDraft('1:')?.at;
      down();
      up();
      expect(readDraft('1:')?.at).toBe(at);
    });

    it('brings the draft back when the box is made again while a message is shown', () => {
      mount({ draftKey: '1:' });
      type('draft');
      moveCaret(0);
      up();
      act(() => root.render(null));
      mount({ draftKey: '1:' });
      expect(ta().value).toBe('draft');
    });

    it('keeps nothing for an empty draft', () => {
      mount({ draftKey: '1:' });
      up();
      expect(readDraft('1:')).toBeUndefined();
    });
  });

  describe('the skill completion (§73)', () => {
    it('lets Up / Down choose a candidate while the list is open, and does not go back then', () => {
      mount();
      focus();
      type('/');
      expect(rows()).toBe(1);
      expect(up().defaultPrevented).toBe(true);
      expect(ta().value).toBe('/');
      expect(down().defaultPrevented).toBe(true);
      expect(ta().value).toBe('/');
      // Closed (the caret is out of the word): Up starts going back.
      moveCaret(0, 0, 'click');
      expect(rows()).toBe(0);
      expect(up().defaultPrevented).toBe(true);
      expect(ta().value).toBe('/skill');
    });

    it('does not open the list nor ask for it for a message that starts with a slash, and does when it is edited', () => {
      const onListCommands = vi.fn();
      mount({ onListCommands });
      focus();
      up();
      expect(ta().value).toBe('/skill');
      expect(rows()).toBe(0);
      expect(container.querySelector('[role="status"]:not(p)')).toBeNull();
      expect(onListCommands).not.toHaveBeenCalled();
      type('/skil');
      expect(rows()).toBe(1);
      expect(onListCommands).toHaveBeenCalledTimes(1);
      expect(onListCommands).toHaveBeenLastCalledWith(true);
    });

    it('asks nothing when the connection comes back while a `/` message is shown', () => {
      const onListCommands = vi.fn();
      mount({ onListCommands, ready: false });
      focus();
      up();
      expect(ta().value).toBe('/skill');
      rerender({ onListCommands, ready: true });
      expect(onListCommands).not.toHaveBeenCalled();
      expect(rows()).toBe(0);
    });

    it('shows no loading line for a message that starts with a slash', () => {
      mount({ chat: { ...SELECTS.chat, commands: { status: 'loading' } } });
      focus();
      up();
      expect(container.querySelector('[role="status"]:not(p)')).toBeNull();
    });

    it('asks nothing while going back and nothing more for coming back to the draft', () => {
      const onListCommands = vi.fn();
      mount({ onListCommands, chat: { ...SELECTS.chat, commands: { status: 'failed' } } });
      focus();
      type('/dr');
      expect(onListCommands).toHaveBeenCalledTimes(1);
      moveCaret(0);
      // The list is not open (failed): Up goes back.
      up();
      up();
      down();
      down();
      expect(ta().value).toBe('/dr');
      expect(onListCommands).toHaveBeenCalledTimes(1);
    });

    it('keeps an Esc that closed the list of the draft through going back, and opens an edited message whatever Esc did', () => {
      mount();
      focus();
      type('/sk');
      expect(rows()).toBe(1);
      press(ta(), { key: 'Escape' });
      expect(rows()).toBe(0);
      moveCaret(0);
      up();
      up();
      expect(ta().value).toBe('two\nlines');
      down();
      down();
      expect(ta().value).toBe('/sk');
      expect(rows()).toBe(0);
      // The caret into the word again: Esc still holds.
      moveCaret(3, 3, 'click');
      expect(rows()).toBe(0);
      // A message that starts with a slash is gone back to and edited: the list opens although Esc closed the draft's.
      moveCaret(0, 0, 'click');
      up();
      type('/skil');
      expect(rows()).toBe(1);
    });
  });
});
