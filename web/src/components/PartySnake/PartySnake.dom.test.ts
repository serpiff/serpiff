// @vitest-environment happy-dom
//
// Which file `PartySnake`'s `<img>` points at: the animated SVG, or its `-still.svg` variant under
// `prefers-reduced-motion: reduce` (docs/design.md §16 "Party Snake"). `useThemedSvgSrc` is stubbed to
// "not ready", so the `<img>` shows the raw path. Raw `createRoot` like `ThreadCard.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { PartySnakeEvent } from '../../api/types';
import { setInputBlocked } from '../../lib/inputBlock';
import { useAppStore } from '../../store';
import { PartySnake } from './PartySnake';

vi.mock('../../lib/themedSvg', () => ({ useThemedSvgSrc: () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FILES: [PartySnakeEvent, string][] = [
  ['approve', 'approve-confetti'],
  ['merge', 'approve-confetti'],
  ['comment', 'comment'],
  ['request_changes', 'change-request'],
];

// `PartySnake` reads the sidebar's shape, which asks the Setup query whether the sidebar is shown.
const qc = new QueryClient();
const snake = (event: PartySnakeEvent, onDone: () => void = () => {}) =>
  createElement(QueryClientProvider, { client: qc }, createElement(PartySnake, { event, onDone }));

let container: HTMLDivElement;
let root: Root;

function imgSrc(event: PartySnakeEvent): string | null {
  act(() => {
    root.render(snake(event));
  });
  return container.querySelector('img')!.getAttribute('src');
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('PartySnake image', () => {
  for (const [event, file] of FILES) {
    it(`${event}: the still variant under reduced motion`, () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)' }));
      expect(imgSrc(event)).toBe(`/reactions/${file}-still.svg`);
    });
    it(`${event}: the animated one otherwise`, () => {
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      expect(imgSrc(event)).toBe(`/reactions/${file}.svg`);
    });
  }

  it('keeps its src when matchMedia flips after mount and it re-renders', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    expect(imgSrc('comment')).toBe('/reactions/comment.svg');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(imgSrc('comment')).toBe('/reactions/comment.svg');
  });

  it('the animated one when matchMedia does not exist', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(imgSrc('comment')).toBe('/reactions/comment.svg');
  });
});

describe('PartySnake position (docs/design.md §13)', () => {
  // The scrim is the window; the stage inside it is what sits on the diff pane.
  const scrim = () => container.firstElementChild as HTMLElement;
  const left = () => (scrim().firstElementChild as HTMLElement).style.left;
  function leftFor(windowWidth: number, over: Record<string, unknown>): string {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    act(() => {
      useAppStore.setState({ selectedSessionId: 1, sidebarWidth: 320, windowWidth, sidebarPanel: 'files', view: 'changes', commitGraphWidth: 240, diffLayout: 'split', columnDragCanDock: null, ...over });
      root.render(snake('approve'));
    });
    return left();
  }
  it('grays the whole window: the scrim has no left offset, the snake\'s stage keeps its own', () => {
    expect(leftFor(1600, {})).toBe('360px');
    expect(scrim().style.left).toBe('');
    expect(scrim().className).toContain('scrim');
  });
  it('always adds the left rail (40px); adds the panel width only while the panel is docked', () => {
    expect(leftFor(1600, {})).toBe('360px'); // docked: rail + panel
    expect(leftFor(1600, { sidebarPanel: null })).toBe('40px'); // closed: the rail only
    expect(leftFor(800, { sidebarWidth: 600 })).toBe('40px'); // too narrow: a card floating over the diff, right of the rail
  });
  it('on Commits adds the graph column too, whatever the sidebar\'s shape', () => {
    expect(leftFor(1600, { view: 'commits' })).toBe('600px'); // docked: rail + panel + graph
    expect(leftFor(1000, { view: 'commits' })).toBe('280px'); // card: rail + graph
    expect(leftFor(1600, { view: 'commits', sidebarPanel: null })).toBe('280px'); // closed: rail + graph
  });
  const right = () => (scrim().firstElementChild as HTMLElement).style.right;
  it('keeps the right rail (40px) and, while the right panel is open, its drawn width clear of the stage', () => {
    leftFor(1600, { rightPanelDrawnWidth: 0 });
    expect(right()).toBe('40px'); // closed: the rail only
    leftFor(1600, { rightPanelDrawnWidth: 420 });
    expect(right()).toBe('460px'); // open: rail + the panel
    leftFor(1600, { rightPanelDrawnWidth: 540 }); // a narrow row cut it
    expect(right()).toBe('580px');
  });
  it('has no right offset without a session (no rails)', () => {
    leftFor(1600, { selectedSessionId: null, rightPanelDrawnWidth: 420 });
    expect(right()).toBe('0px');
  });
  it('adds no graph column on Commits without a selected session', () => {
    expect(leftFor(1600, { view: 'commits', selectedSessionId: null })).toBe('0px'); // no session: no rail either
  });
});

describe('PartySnake scrim and keys (docs/design.md §16 "Party Snake")', () => {
  let onDone: Mock<(...a: any[]) => void>;
  let underClick: Mock<(...a: any[]) => void>;
  let docCapture: Mock<(...a: any[]) => void>;
  let docBubble: Mock<(...a: any[]) => void>;
  let winBubble: Mock<(...a: any[]) => void>;
  let below: HTMLButtonElement;

  beforeEach(() => {
    // Fake timers for the whole describe: the close guards (400ms / 1s) live on `window` past unmount and
    // would otherwise leak into the next test.
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    onDone = vi.fn();
    underClick = vi.fn();
    docCapture = vi.fn();
    docBubble = vi.fn();
    winBubble = vi.fn();
    below = document.createElement('button');
    below.addEventListener('click', underClick);
    document.body.appendChild(below);
    document.addEventListener('keydown', docCapture, true);
    document.addEventListener('keydown', docBubble);
    window.addEventListener('keydown', winBubble);
    act(() => root.render(snake('approve', onDone)));
  });
  afterEach(() => {
    document.removeEventListener('keydown', docCapture, true);
    document.removeEventListener('keydown', docBubble);
    window.removeEventListener('keydown', winBubble);
    below.remove();
    act(() => void vi.runOnlyPendingTimers());
    vi.useRealTimers();
  });

  const key = (k: string, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    act(() => void document.body.dispatchEvent(e));
    return e;
  };

  // happy-dom does no hit-testing, so "a real click on a button under the scrim lands on the scrim, not the
  // button" cannot be tested here; that is checked by hand in the app. What follows covers what the scrim
  // and the guards do with events that DO reach them.
  const scrimEl = () => container.firstElementChild as HTMLElement;

  it('a click on the scrim closes it, and cancels the mousedown so the focus stays put', () => {
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => void scrimEl().dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    act(() => scrimEl().click());
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  // A mouse click (`detail` 1), as opposed to `el.click()` / a keyboard activation (`detail` 0).
  const mouseClick = (el: Element, detail = 1) =>
    act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail })));
  // Each of these gets a freshly mounted snake (beforeEach), so a pointer event cannot be swallowed by an
  // earlier close's guard: that is what made one combined test pass without checking `stopPropagation`.
  function reachesDocument(type: string, dispatch: () => void): number {
    const seen = vi.fn();
    document.addEventListener(type, seen);
    act(dispatch);
    document.removeEventListener(type, seen);
    return seen.mock.calls.length;
  }
  it('scrim pointerdown does not reach document bubble listeners', () => {
    expect(reachesDocument('pointerdown', () => void scrimEl().dispatchEvent(new Event('pointerdown', { bubbles: true })))).toBe(0);
  });
  it('scrim mousedown does not reach document bubble listeners', () => {
    expect(reachesDocument('mousedown', () => void scrimEl().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })))).toBe(0);
  });
  it('scrim click does not reach document bubble listeners', () => {
    expect(reachesDocument('click', () => void scrimEl().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))).toBe(0);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
  it('scrim contextmenu does not reach document bubble listeners', () => {
    expect(reachesDocument('contextmenu', () => void scrimEl().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))).toBe(0);
  });

  it('right-click on the scrim closes it, cancels the menu, and arms the pointer guard', () => {
    const ctx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => void scrimEl().dispatchEvent(ctx));
    expect(ctx.defaultPrevented).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
    mouseClick(below);
    expect(underClick).not.toHaveBeenCalled();
  });

  it('middle-click on the scrim closes it, stops there, and arms the pointer guard', () => {
    const seen = vi.fn();
    document.addEventListener('auxclick', seen);
    act(() => void scrimEl().dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })));
    document.removeEventListener('auxclick', seen);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(seen).not.toHaveBeenCalled();
    mouseClick(below);
    expect(underClick).not.toHaveBeenCalled();
    const aux = vi.fn();
    below.addEventListener('auxclick', aux);
    const middle = () => act(() => void below.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })));
    middle();
    expect(aux).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(400));
    middle();
    expect(aux).toHaveBeenCalledTimes(1);
  });

  it('after a click closes it, clicks / double-clicks on the window are swallowed until the guard runs out', () => {
    const dbl = vi.fn();
    below.addEventListener('dblclick', dbl);
    mouseClick(scrimEl());
    mouseClick(below);
    act(() => void below.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 })));
    expect(underClick).not.toHaveBeenCalled();
    expect(dbl).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(400));
    mouseClick(below);
    expect(underClick).toHaveBeenCalledTimes(1);
  });

  it('the pointer guard lets a click with detail 0 (keyboard activation, el.click()) through; detail 1 is swallowed', () => {
    mouseClick(scrimEl());
    mouseClick(below, 0);
    expect(underClick).toHaveBeenCalledTimes(1);
    mouseClick(below, 1);
    expect(underClick).toHaveBeenCalledTimes(1);
  });

  it('no longer watches clicks on the window: a click elsewhere does not close it', () => {
    mouseClick(below);
    expect(underClick).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
  });

  /** Esc closes the snake (and the host unmounts it), leaving the held-Esc guard armed. */
  function closeByEsc() {
    key('Escape');
    act(() => root.render(createElement('div')));
    docCapture.mockClear();
  }
  const keyup = () => act(() => void document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true })));

  it('after Esc closes it, repeats are swallowed until keyup; a fresh Esc then goes through', () => {
    closeByEsc();
    key('Escape', { repeat: true });
    expect(docCapture).not.toHaveBeenCalled();
    keyup();
    key('Escape');
    expect(docCapture).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('the held-Esc guard keeps swallowing past 1s while repeats continue', () => {
    closeByEsc();
    for (let i = 0; i < 5; i++) {
      act(() => void vi.advanceTimersByTime(600));
      key('Escape', { repeat: true });
    }
    expect(docCapture).not.toHaveBeenCalled();
  });

  it('the held-Esc guard gives up 1s after the repeats stop', () => {
    closeByEsc();
    key('Escape', { repeat: true });
    act(() => void vi.advanceTimersByTime(999));
    key('Escape', { repeat: true });
    expect(docCapture).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1000));
    key('Escape', { repeat: true });
    expect(docCapture).toHaveBeenCalledTimes(1);
  });

  it('the held-Esc guard gives up when the window loses focus', () => {
    closeByEsc();
    act(() => void window.dispatchEvent(new Event('blur')));
    key('Escape', { repeat: true });
    expect(docCapture).toHaveBeenCalledTimes(1);
  });

  it('under LoadingOverlay (input blocked) Esc is left alone', () => {
    setInputBlocked(true);
    try {
      key('Escape');
    } finally {
      setInputBlocked(false);
    }
    expect(onDone).not.toHaveBeenCalled();
    expect(docCapture).toHaveBeenCalledTimes(1);
  });

  it('Esc closes it and reaches no other keydown listener', () => {
    const e = key('Escape');
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    expect(docCapture).not.toHaveBeenCalled();
    expect(docBubble).not.toHaveBeenCalled();
    expect(winBubble).not.toHaveBeenCalled();
  });

  it('Esc during IME composition is left alone', () => {
    key('Escape', { isComposing: true });
    expect(onDone).not.toHaveBeenCalled();
    expect(docCapture).toHaveBeenCalledTimes(1);
  });

  it('other keys pass through and do not close it', () => {
    const e = key('a');
    expect(onDone).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
    expect(docCapture).toHaveBeenCalledTimes(1);
    expect(docBubble).toHaveBeenCalledTimes(1);
    expect(winBubble).toHaveBeenCalledTimes(1);
  });

  it('stops listening for Esc once unmounted', () => {
    act(() => root.render(createElement('div')));
    key('Escape');
    expect(onDone).not.toHaveBeenCalled();
    expect(docCapture).toHaveBeenCalledTimes(1);
  });
});
