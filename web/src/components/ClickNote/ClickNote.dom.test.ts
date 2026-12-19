// @vitest-environment happy-dom
//
// `ClickNote` and the store's click note (docs/design.md §8 「出ない理由を見せる」 ピーク): drawn at the click
// point, one at a time, gone on the pointer moving away / mousedown / keydown / scroll / blur / 6 s
// (`info`), and a scrolled-away click's later texts go to a toast.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTO_DISMISS_MS } from '../../lib/toasts';
import { nextDefinitionClick } from '../../lib/lspStartingText';
import { startClickTrack } from '../../lib/clickTrack';
import { useAppStore } from '../../store';
import { ClickNote } from './ClickNote';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const POINT = { x: 100, y: 100 };

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(createElement(ClickNote)));
  useAppStore.setState({ clickNote: null, toasts: [] });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

let cell: HTMLElement;
let scroller: HTMLElement;
let unrelated: HTMLElement;

beforeEach(() => {
  scroller = document.createElement('div');
  cell = document.createElement('span');
  scroller.appendChild(cell);
  unrelated = document.createElement('div');
  document.body.append(scroller, unrelated);
});
afterEach(() => {
  scroller.remove();
  unrelated.remove();
});

/** A click is made (tracked, numbered) and then its text is shown, like `beginIdentifierClick` + a step. */
const click = () => {
  const seq = nextDefinitionClick();
  startClickTrack(seq, POINT, cell);
  return seq;
};
const showFor = (seq: number, text = 'why', tone: 'info' | 'danger' = 'info', busy = false) =>
  act(() => useAppStore.getState().showClickNote(seq, POINT, text, tone, busy));
const show = (text = 'why', tone: 'info' | 'danger' = 'info', busy = false) => {
  const seq = click();
  showFor(seq, text, tone, busy);
  return seq;
};
const visual = () => document.body.querySelector('[data-hover-reason]');
const live = () => document.body.querySelector('[role="status"]');
const fire = (target: EventTarget, e: Event) => act(() => void target.dispatchEvent(e));
const toastTexts = () => useAppStore.getState().toasts.map((t) => t.text);

describe('ClickNote', () => {
  it('shows the text at the click point, and announces it through a permanently mounted live region', () => {
    expect(live()?.textContent).toBe('');
    show('Language server error');
    expect(visual()?.textContent).toBe('Language server error');
    expect(visual()?.getAttribute('aria-hidden')).toBe('true');
    expect(live()?.textContent).toBe('Language server error');
    expect(document.body.querySelectorAll('[role="status"]')).toHaveLength(1);
  });

  it('wears the spinner while busy', () => {
    show('starting', 'info', true);
    expect(visual()?.querySelector('svg')).not.toBeNull();
    show('plain');
    expect(visual()?.querySelector('svg')).toBeNull();
  });

  it('keeps one at a time: a new text replaces the old one', () => {
    show('first');
    show('second');
    expect(document.body.querySelectorAll('[data-hover-reason]')).toHaveLength(1);
    expect(visual()?.textContent).toBe('second');
  });

  it('ignores a click that is no longer the newest', () => {
    const old = click();
    nextDefinitionClick();
    showFor(old, 'stale');
    expect(visual()).toBeNull();
  });

  it('goes when the pointer moves more than 32px away, not before', () => {
    show();
    fire(window, new MouseEvent('mousemove', { clientX: 120, clientY: 110 }));
    expect(visual()).not.toBeNull();
    fire(window, new MouseEvent('mousemove', { clientX: 140, clientY: 125 }));
    expect(visual()).toBeNull();
  });

  it.each([
    ['mousedown', () => new MouseEvent('mousedown', { bubbles: true })],
    ['keydown', () => new KeyboardEvent('keydown', { key: 'a', bubbles: true })],
    ['blur', () => new Event('blur')],
  ])('goes on %s', (_n, make) => {
    show();
    fire(window, make());
    expect(visual()).toBeNull();
  });

  it.each(['Shift', 'Control', 'Alt', 'Meta'])('a bare %s keydown does not dismiss', (key) => {
    show();
    fire(window, new KeyboardEvent('keydown', { key, bubbles: true }));
    expect(visual()).not.toBeNull();
  });

  it('goes on a scroll of an element holding the clicked cell, and on wheel over it', () => {
    show();
    fire(scroller, new Event('scroll'));
    expect(visual()).toBeNull();
    show();
    fire(cell, new Event('wheel', { bubbles: true }));
    expect(visual()).toBeNull();
  });

  it('an unrelated element scrolling does not dismiss', () => {
    show();
    fire(unrelated, new Event('scroll'));
    fire(unrelated, new Event('wheel', { bubbles: true }));
    expect(visual()).not.toBeNull();
  });

  it('an info note times out; a danger one does not', () => {
    show('info');
    act(() => void vi.advanceTimersByTime(AUTO_DISMISS_MS.info! - 1));
    expect(visual()).not.toBeNull();
    act(() => void vi.advanceTimersByTime(2));
    expect(visual()).toBeNull();
    show('Failed to resolve definition: x', 'danger');
    act(() => void vi.advanceTimersByTime(60_000));
    expect(visual()?.textContent).toBe('Failed to resolve definition: x');
  });

  it('a replaced note of the same click gets its own full timeout', () => {
    const seq = show('starting', 'info', true);
    act(() => void vi.advanceTimersByTime(5500));
    showFor(seq, 'No definition found');
    act(() => void vi.advanceTimersByTime(1000));
    expect(visual()?.textContent).toBe('No definition found');
    act(() => void vi.advanceTimersByTime(5100));
    expect(visual()).toBeNull();
  });

  it('a new click leaves nothing of the old one behind: its timer does not end the new note early', () => {
    show('old');
    act(() => void vi.advanceTimersByTime(5000));
    show('new');
    act(() => void vi.advanceTimersByTime(2000));
    expect(visual()?.textContent).toBe('new');
    act(() => void vi.advanceTimersByTime(4100));
    expect(visual()).toBeNull();
  });

  describe('a click whose word has moved off the point sends its later texts to a toast', () => {
    it('a scroll while the note is visible', () => {
      const seq = show('starting', 'info', true);
      fire(scroller, new Event('scroll'));
      showFor(seq, 'gave up');
      expect(visual()).toBeNull();
      expect(toastTexts()).toEqual(['gave up']);
      show('next');
      expect(visual()?.textContent).toBe('next');
    });

    it('a scroll after the note went for another reason', () => {
      const seq = show('starting', 'info', true);
      fire(window, new MouseEvent('mousedown'));
      fire(scroller, new Event('scroll'));
      showFor(seq, 'gave up');
      expect(toastTexts()).toEqual(['gave up']);
    });

    it('a scroll before any note appeared (a keyboard or scrollbar scroll)', () => {
      const seq = click();
      fire(scroller, new Event('scroll'));
      showFor(seq, 'No definition found');
      expect(visual()).toBeNull();
      expect(toastTexts()).toEqual(['No definition found']);
    });

    it('the document scrolling counts', () => {
      const seq = click();
      fire(document, new Event('scroll'));
      showFor(seq, 'late');
      expect(toastTexts()).toEqual(['late']);
    });

    it('the pointer wandered off before the first text', () => {
      const seq = click();
      fire(window, new MouseEvent('mousemove', { clientX: 300, clientY: 300 }));
      showFor(seq, 'late reason');
      expect(visual()).toBeNull();
      expect(toastTexts()).toEqual(['late reason']);
    });

    it('an unrelated scroller or a small pointer move does not', () => {
      const seq = click();
      fire(unrelated, new Event('scroll'));
      fire(window, new MouseEvent('mousemove', { clientX: 110, clientY: 110 }));
      showFor(seq, 'here');
      expect(visual()?.textContent).toBe('here');
      expect(toastTexts()).toEqual([]);
    });
  });

  it('a mousedown alone does not send later texts to a toast', () => {
    const seq = show('starting', 'info', true);
    fire(window, new MouseEvent('mousedown'));
    showFor(seq, 'later');
    expect(visual()?.textContent).toBe('later');
  });

  it('endBusyClickNote clears only the starting note of that click', () => {
    const seq = show('starting', 'info', true);
    act(() => useAppStore.getState().endBusyClickNote(seq + 1));
    expect(visual()).not.toBeNull();
    act(() => useAppStore.getState().endBusyClickNote(seq));
    expect(visual()).toBeNull();
    const seq2 = show('reason');
    act(() => useAppStore.getState().endBusyClickNote(seq2));
    expect(visual()?.textContent).toBe('reason');
  });
});
