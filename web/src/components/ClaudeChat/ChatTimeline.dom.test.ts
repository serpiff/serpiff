// @vitest-environment happy-dom
//
// Links in a user's message (docs/design.md §47 "発言の中のリンク"): a sent message is the server's
// HTML (Issue #1433); a message without `html` (a sub-agent's prompt) and one waiting in the queue
// are plain text whose URL becomes an <a href> without the punctuation around it, and a
// click goes through the external-link route. An api_error is a plain warning line (Issue #1148): no
// bubble, no copy or rewind button, no link.

import { act, createElement, type MutableRefObject } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initialChatState, type ChatState } from '../../lib/claudeChat';
import { ChatTimeline, type ChatTimelineHandle, type ScrollMemory } from './ChatTimeline';

const openExternal = vi.fn<(href: string, isApp: boolean) => unknown>();
vi.mock('../../lib/externalLink', () => ({
  openExternal: (href: string, isApp: boolean) => openExternal(href, isApp),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  openExternal.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (over: Partial<ChatState>) => {
  const state: ChatState = { ...initialChatState(), ready: true, running: true, ...over };
  act(() => root.render(createElement(ChatTimeline, { state, onAnswer: vi.fn() })));
};

describe('links in a user message as plain text', () => {
  it('links the URL of a message without html and leaves the punctuation outside', () => {
    render({ items: [{ kind: 'user', id: 1, text: 'See https://example.com/a。\nwww.example.com', attachments: [] }] });
    const as = container.querySelectorAll('a');
    expect(as).toHaveLength(1);
    expect(as[0].getAttribute('href')).toBe('https://example.com/a');
    expect(as[0].textContent).toBe('https://example.com/a');
    expect(as[0].getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.querySelector('div[class*=userText]')?.textContent).toBe('See https://example.com/a。\nwww.example.com');
  });

  it('links the URL of a queued message', () => {
    render({ queued: [{ text: 'then (https://example.com/b).', attachments: [] }] });
    const a = container.querySelector('a');
    expect(a?.getAttribute('href')).toBe('https://example.com/b');
  });

  it('opens a clicked link through openExternal', () => {
    render({ items: [{ kind: 'user', id: 1, text: 'https://example.com/a', attachments: [] }] });
    act(() => {
      container.querySelector('a')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a', false);
  });

  it('opens a middle-clicked link through openExternal', () => {
    render({ items: [{ kind: 'user', id: 1, text: 'https://example.com/a', attachments: [] }] });
    act(() => {
      container.querySelector('a')?.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a', false);
  });
});

describe('a sent user message (Issue #1433)', () => {
  const html = '<p>See <strong>this</strong> and <a href="https://example.com/a">https://example.com/a</a></p>';

  it("draws the server's HTML, link included", () => {
    render({ items: [{ kind: 'user', id: 1, text: 'See **this** and https://example.com/a', html, attachments: [] }] });
    expect(container.querySelector('strong')?.textContent).toBe('this');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a');
    expect(container.querySelector('div[class*=userText]')).toBeNull();
  });

  it('opens a link of the HTML through openExternal', () => {
    render({ items: [{ kind: 'user', id: 1, text: 'x', html, attachments: [] }] });
    act(() => {
      container.querySelector('a')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a', false);
  });

  it('falls back to the typed text when the HTML is blank', () => {
    render({ items: [{ kind: 'user', id: 1, text: '[a]: https://x.com', html: '', attachments: [] }] });
    expect(container.querySelector('div[class*=userText]')?.textContent).toBe('[a]: https://x.com');
  });

  it('shows the attachment chips above the text', () => {
    render({
      items: [{ kind: 'user', id: 1, text: 'x', html: '<p><strong>x</strong></p>', attachments: [{ name: 'a.png', kind: 'image', size: 3, thumbnail: null }] }],
    });
    const bubble = container.querySelector('[data-chat-bubble="user"]') as HTMLElement;
    expect(bubble.textContent).toContain('a.png');
    expect(bubble.querySelector('strong')).not.toBeNull();
  });

  it('copies what was typed, not the HTML', async () => {
    const writeText = vi.fn<(t: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render({ items: [{ kind: 'user', id: 1, text: 'See **this**', html: '<p>See <strong>this</strong></p>', attachments: [] }] });
    const btn = container.querySelector('[data-chat-bubble="user"] button[aria-label]') as HTMLButtonElement;
    await act(async () => btn.click());
    expect(writeText).toHaveBeenCalledWith('See **this**');
  });

  it('keeps a queued message as typed', () => {
    render({ queued: [{ text: '**x**', attachments: [] }] });
    expect(container.querySelector('strong')).toBeNull();
    expect(container.textContent).toContain('**x**');
  });
});

describe('links in a Claude message', () => {
  it('opens a clicked link through openExternal', () => {
    render({
      items: [{ kind: 'assistant', id: 1, markdown: '[x](https://example.com/c)', html: '<p><a href="https://example.com/c">x</a></p>' }],
    });
    act(() => {
      container.querySelector('a')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(openExternal).toHaveBeenCalledWith('https://example.com/c', false);
  });
});

const renderWithRewind = (items: ChatState['items']) => {
  const state: ChatState = { ...initialChatState(), ready: true, items };
  act(() => root.render(createElement(ChatTimeline, { state, onAnswer: vi.fn(), onRewind: vi.fn() })));
};

describe('ChatTimeline api_error', () => {
  it('words an empty message', () => {
    renderWithRewind([{ kind: 'api_error', id: 1, error: 'unknown', message: '' }]);
    expect(container.querySelector('[data-chat-api-error]')?.textContent).toBe('The request to Claude failed (unknown).');
  });

  it('offers rewind on the user messages around it and not on it', () => {
    const user = (id: number, uuid: string) => ({ kind: 'user' as const, id, text: `m${id}`, uuid, attachments: [] });
    renderWithRewind([user(1, 'a'), { kind: 'api_error', id: 2, error: 'x', message: 'boom' }, user(3, 'b')]);
    expect(container.querySelectorAll('[data-chat-bubble="user"] button[aria-label*="ewind"], [data-chat-bubble="user"] button[title*="ewind"]').length).toBe(2);
    expect(container.querySelector('[data-chat-api-error] button')).toBeNull();
  });

  it('draws the message as a line without a bubble, buttons or links', () => {
    renderWithRewind([{ kind: 'api_error', id: 1, error: 'authentication_failed', message: 'Not logged in · see https://example.com/login' }]);
    const line = container.querySelector('[data-chat-api-error]');
    expect(line?.textContent).toBe('Not logged in · see https://example.com/login');
    expect(line?.getAttribute('data-chat-api-error')).toBe('authentication_failed');
    expect(container.querySelector('[data-chat-bubble]')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(line?.querySelector('a')).toBeNull();
  });
});

// Keeping the bottom edge when the viewport's height changes (docs/design.md §47, Issue #1344).
// happy-dom has no layout, so `scrollTop` / `clientHeight` / `scrollHeight` and ResizeObserver are fakes:
// `scrollTop` is clamped to [0, scrollHeight - clientHeight] on every write (as a browser does).
describe('keeping the bottom edge on a height change', () => {
  let content = 1000;
  let h = 200;
  let tops: WeakMap<Element, number>;
  let roCallbacks: Array<() => void>;
  let observed: Array<{ cb: () => void; el: Element }>;
  const protoDescs: Record<string, PropertyDescriptor | undefined> = {};
  const origRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  const KEYS = ['scrollTop', 'scrollHeight', 'clientHeight'];
  // happy-dom defines `clientHeight` on HTMLElement.prototype, the others on Element.prototype.
  const protoOf = (k: string) => (k === 'clientHeight' ? HTMLElement.prototype : Element.prototype);

  const log = () => container.querySelector('[data-chat-timeline]') as HTMLElement;
  const maxTop = () => Math.max(0, content - h);
  const stateWith = (items = 1): ChatState => ({
    ...initialChatState(),
    ready: true,
    items: Array.from({ length: items }, (_, i) => ({ kind: 'user' as const, id: i + 1, text: `m${i}`, attachments: [] })),
  });
  const draw = (state: ChatState = stateWith(), scrollMemory?: MutableRefObject<ScrollMemory | null>) =>
    act(() => root.render(createElement(ChatTimeline, { state, onAnswer: vi.fn(), scrollMemory })));
  const scrollTo = (top: number) =>
    act(() => {
      log().scrollTop = top;
      log().dispatchEvent(new Event('scroll', { bubbles: true }));
    });
  const fireRO = () => act(() => roCallbacks.forEach((cb) => cb()));
  /** Only the observer of the content's wrapper fires (the content changed its height, the viewport did not). */
  const fireContentRO = () => act(() => observed.filter((o) => o.el === log().firstElementChild).forEach((o) => o.cb()));
  /** The browser's side of a height change: clamp `scrollTop`, fire `scroll` (if it moved), then the observer. */
  const resize = (next: number, order: 'scroll-first' | 'ro-first' = 'scroll-first') =>
    act(() => {
      const before = tops.get(log()) ?? 0;
      h = next;
      const clamped = Math.min(before, maxTop());
      tops.set(log(), clamped);
      const fireScroll = () => {
        if (clamped !== before) log().dispatchEvent(new Event('scroll', { bubbles: true }));
      };
      if (order === 'scroll-first') {
        fireScroll();
        roCallbacks.forEach((cb) => cb());
      } else {
        roCallbacks.forEach((cb) => cb());
        fireScroll();
      }
    });
  /** The `scroll` event the browser sends after our own `scrollTop` write. */
  const flushOwnScroll = () => act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));

  beforeEach(() => {
    h = 200;
    content = 1000;
    tops = new WeakMap();
    roCallbacks = [];
    observed = [];
    for (const k of KEYS) protoDescs[k] = Object.getOwnPropertyDescriptor(protoOf(k), k);
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get() {
        return h === 0 ? 0 : (tops.get(this as Element) ?? 0); // display: none reads 0
      },
      set(v: number) {
        if (h === 0) return;
        tops.set(this as Element, Math.min(Math.max(0, v), maxTop()));
      },
    });
    Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: () => (h === 0 ? 0 : content) }); // display: none reads 0
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => h });
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        roCallbacks.push(cb);
      }
      observe(el: Element) {
        observed.push({ cb: this.cb, el });
      }
      disconnect() {
        roCallbacks = roCallbacks.filter((c) => c !== this.cb);
        observed = observed.filter((o) => o.cb !== this.cb);
      }
      unobserve() {}
    };
  });
  afterEach(() => {
    act(() => root.unmount()); // before the fakes go: the observer is disconnected here
    root = createRoot(container);
    for (const k of KEYS) {
      if (protoDescs[k] !== undefined) Object.defineProperty(protoOf(k), k, protoDescs[k]);
      else delete (protoOf(k) as unknown as Record<string, unknown>)[k];
    }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = origRO;
  });

  /** Mounted (following the end), then scrolled to `top` by the reader. */
  const start = (top: number) => {
    draw();
    scrollTo(top);
  };

  it('keeps the bottom edge when shrinking, and returns when growing back (middle)', () => {
    start(300); // bottom edge 500
    resize(100);
    expect(log().scrollTop).toBe(400);
    resize(200);
    expect(log().scrollTop).toBe(300);
  });

  it('returns after shrinking from the very end, although following was on (no snapping to the end)', () => {
    start(800);
    resize(100);
    expect(log().scrollTop).toBe(900);
    resize(200);
    expect(log().scrollTop).toBe(800);
  });

  it('returns after shrinking from 50px above the end', () => {
    start(750);
    resize(100);
    expect(log().scrollTop).toBe(850);
    resize(200);
    expect(log().scrollTop).toBe(750);
  });

  it('survives the clamping scroll arriving before the ResizeObserver when growing near the end', () => {
    start(750);
    resize(100);
    resize(200, 'scroll-first');
    expect(log().scrollTop).toBe(750);
  });

  it('survives the ResizeObserver arriving first', () => {
    start(750);
    resize(100);
    resize(200, 'ro-first');
    expect(log().scrollTop).toBe(750);
  });

  it('takes the visible bottom edge as the next base when growth hits the top', () => {
    start(30); // bottom edge 230
    resize(100); // top 130
    resize(400); // wants -170 -> 0; bottom edge now 400
    expect(log().scrollTop).toBe(0);
    resize(200);
    expect(log().scrollTop).toBe(200);
  });

  it('does not change whether it follows: a reader away from the end is not pulled after shrink and grow', () => {
    start(300);
    resize(100);
    resize(200);
    flushOwnScroll();
    draw(stateWith(2)); // new content
    expect(log().scrollTop).toBe(300);
  });

  it('keeps a reader 50px from the end following after shrink and grow', () => {
    start(750);
    resize(100);
    resize(200);
    flushOwnScroll();
    draw(stateWith(2));
    expect(log().scrollTop).toBe(800); // followed to the end
  });

  it('does not start following because growth clamped the scroll to the end first', () => {
    start(700); // 100px from the end: not following
    resize(100);
    resize(400, 'scroll-first'); // clamped to 600 (the end) before the observer
    expect(log().scrollTop).toBe(500);
    draw(stateWith(2));
    expect(log().scrollTop).toBe(500);
  });

  it('still changes whether it follows on a normal scroll', () => {
    start(800);
    scrollTo(300);
    draw(stateWith(2));
    expect(log().scrollTop).toBe(300);
    scrollTo(790);
    scrollTo(300);
    scrollTo(760);
    draw(stateWith(3));
    expect(log().scrollTop).toBe(800);
  });

  it('is not broken by a stretch of height 0 (hidden)', () => {
    start(300);
    h = 0;
    fireRO();
    act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
    draw(stateWith(2));
    h = 100;
    fireRO();
    expect(log().scrollTop).toBe(400);
  });

  it('while following, handles a height change and new content arriving together by going to the end', () => {
    draw();
    expect(log().scrollTop).toBe(800);
    h = 100;
    draw(stateWith(2));
    expect(log().scrollTop).toBe(900);
    fireRO();
    expect(log().scrollTop).toBe(900);
  });

  it('while not following, leaves a height change that arrives with new content to the observer', () => {
    start(300);
    h = 100;
    draw(stateWith(2));
    expect(log().scrollTop).toBe(300);
    fireRO();
    expect(log().scrollTop).toBe(400);
  });

  it('returns to following when growth makes everything visible (nothing left to scroll)', () => {
    content = 400;
    h = 100;
    start(100); // 200px from the end: not following
    resize(400); // clamped to 0; the whole conversation fits
    expect(log().scrollTop).toBe(0);
    content = 600;
    draw(stateWith(2));
    expect(log().scrollTop).toBe(200);
  });

  it('does not return to following when growth leaves room to scroll', () => {
    content = 600;
    h = 100;
    start(100);
    resize(200);
    content = 800;
    draw(stateWith(2));
    expect(log().scrollTop).toBe(0 + 100 + 100 - 200 + 0);
  });

  it('places a hidden mount with a saved position at the saved bottom edge, at the same height', () => {
    h = 0;
    draw(stateWith(), { current: { top: 300, height: 200, stuck: false } });
    h = 200;
    fireRO();
    expect(log().scrollTop).toBe(300);
  });

  it('places a hidden mount with a saved position against the height it becomes visible at', () => {
    h = 0;
    draw(stateWith(), { current: { top: 300, height: 200, stuck: false } });
    h = 100;
    fireRO();
    expect(log().scrollTop).toBe(400);
  });

  it('places a hidden following mount at the end when it becomes visible', () => {
    h = 0;
    draw(stateWith(), { current: { top: 800, height: 200, stuck: true } });
    h = 100;
    fireRO();
    expect(log().scrollTop).toBe(900);
  });

  it('places a hidden mount when the clamping scroll arrives before the observer, without touching stuck', () => {
    h = 0;
    draw(stateWith(), { current: { top: 300, height: 200, stuck: false } });
    h = 100;
    act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(log().scrollTop).toBe(400);
    fireRO();
    draw(stateWith(2));
    expect(log().scrollTop).toBe(400); // still not following
  });

  it('returns to following when a visible mount with a saved position finds everything fits at a larger height', () => {
    content = 400;
    h = 400;
    draw(stateWith(), { current: { top: 100, height: 100, stuck: false } });
    content = 600;
    draw(stateWith(2), { current: { top: 100, height: 100, stuck: false } });
    expect(log().scrollTop).toBe(200);
  });

  it('returns to following when a hidden mount with a saved position finds everything fits at a larger height', () => {
    content = 400;
    h = 0;
    draw(stateWith(), { current: { top: 100, height: 100, stuck: false } });
    h = 400;
    fireRO();
    content = 600;
    draw(stateWith(2), { current: { top: 100, height: 100, stuck: false } });
    expect(log().scrollTop).toBe(200);
  });

  it('does not start following when everything fits at the same height as saved', () => {
    content = 150;
    h = 200;
    const mem = { current: { top: 0, height: 200, stuck: false } };
    draw(stateWith(), mem);
    expect(mem.current.stuck).toBe(false);
    content = 600;
    draw(stateWith(2), mem);
    expect(log().scrollTop).toBe(0);
  });

  it('records a hidden mount without a saved position when it becomes visible', () => {
    h = 0;
    draw();
    h = 200;
    fireRO();
    expect(log().scrollTop).toBe(800);
    scrollTo(300);
    resize(100);
    expect(log().scrollTop).toBe(400);
  });

  it('keeps following through a scroll event fired while hidden', () => {
    draw(); // following, at the end
    h = 0;
    act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
    h = 200;
    fireRO();
    content = 1100;
    draw(stateWith(2));
    expect(log().scrollTop).toBe(900);
  });

  it('does not stop following when content grows by more than 80px before the own scroll arrives', () => {
    start(750); // following, 50px from the end
    resize(100);
    expect(log().scrollTop).toBe(850);
    content = 1100; // grew before the scroll of the correction was delivered
    flushOwnScroll();
    draw(stateWith(2));
    expect(log().scrollTop).toBe(1000); // still following
  });

  // The scroll-to-bottom button (docs/design.md §47, Issue #1343).
  const button = () => container.querySelector<HTMLButtonElement>('[data-chat-to-bottom]');

  it('is not focusable by itself', () => {
    start(300);
    expect(log().hasAttribute('tabindex')).toBe(false);
  });

  it('measures again after a draw alone (no observer, no scroll), in both directions', () => {
    start(700); // 100px, not following
    expect(button()).not.toBeNull();
    content = 900; // 0px
    draw(stateWith(2));
    expect(button()).toBeNull();
    content = 1200; // 300px
    draw(stateWith(3));
    expect(button()).not.toBeNull();
  });

  it('keeps measuring from the recorded bottom edge until a height change is corrected (no flicker)', () => {
    start(700); // bottom edge 900, 100px from the end
    h = 300; // grown, nothing handled yet: measured by the new height alone it would read 0px
    draw(stateWith(2));
    expect(button()).not.toBeNull();
    fireRO();
    expect(log().scrollTop).toBe(600);
    expect(button()).not.toBeNull();
  });

  it('does not flash the button when the height shrank near the end and a draw comes before the observer', () => {
    const state = stateWith();
    draw(state);
    scrollTo(750); // bottom edge 950, 50px from the end
    h = 100; // shrunk, nothing handled yet: measured by the new height alone it would read 150px
    draw({ ...state, model: 'other' }); // the same items (and `busy`): nothing follows
    expect(button()).toBeNull();
    fireRO();
    expect(log().scrollTop).toBe(850);
    expect(button()).toBeNull();
  });

  it('does not measure while a placement waits', () => {
    h = 0;
    draw(stateWith(), { current: { top: 300, height: 200, stuck: false } });
    h = 200;
    draw(stateWith(2), { current: { top: 300, height: 200, stuck: false } }); // visible, not placed yet: scrollTop reads 0
    expect(button()).toBeNull();
    fireRO();
    expect(log().scrollTop).toBe(300);
    expect(button()).not.toBeNull();
  });

  it('shows the button only beyond 80px from the end (80 does not, 81 does)', () => {
    start(720); // 80px
    expect(button()).toBeNull();
    scrollTo(719); // 81px
    expect(button()).not.toBeNull();
    scrollTo(720);
    expect(button()).toBeNull();
  });

  it('labels the button and keeps it outside the log', () => {
    start(300);
    const b = button()!;
    expect(b.getAttribute('aria-label')).toBe('Scroll to bottom');
    expect(b.title).toBe('Scroll to bottom');
    expect(log().contains(b)).toBe(false);
  });

  it('shows it by distance, not by following: 50px from the end follows and shows nothing, 150px does not follow', () => {
    start(750);
    expect(button()).toBeNull();
    scrollTo(650);
    expect(button()).not.toBeNull();
  });

  it('observes both the scrolling element and the wrapper of its content', () => {
    draw();
    const els = observed.map((o) => o.el);
    expect(els).toContain(log());
    expect(els).toContain(log().firstElementChild);
    expect(log().firstElementChild).not.toBe(log());
  });

  it('measures again when only the content grows or shrinks, without touching scrollTop or following', () => {
    start(750); // following, 50px
    content = 1100; // 150px, no draw
    fireContentRO();
    expect(button()).not.toBeNull();
    expect(log().scrollTop).toBe(750);
    content = 1000;
    fireContentRO();
    expect(button()).toBeNull();
    content = 1100;
    fireContentRO();
    draw(stateWith(2)); // still following: goes to the end
    expect(log().scrollTop).toBe(900);
    expect(button()).toBeNull();
  });

  it('does not start following when only the content changes for a reader far from the end', () => {
    start(300);
    content = 1200;
    fireContentRO();
    expect(log().scrollTop).toBe(300);
    draw(stateWith(2));
    expect(log().scrollTop).toBe(300);
    expect(button()).not.toBeNull();
  });

  it('measures again after a height change', () => {
    start(100); // bottom edge 300
    expect(button()).not.toBeNull();
    resize(1000); // the whole conversation fits
    expect(log().scrollTop).toBe(0);
    expect(button()).toBeNull();
    resize(200);
    expect(button()).toBeNull(); // the bottom edge (1000) is kept
  });

  it('does not measure while hidden', () => {
    start(300);
    h = 0;
    fireRO();
    act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(button()).not.toBeNull();
  });

  it('goes to the end when pressed, follows again, and hides', () => {
    start(300);
    act(() => button()!.click());
    expect(log().scrollTop).toBe(800);
    expect(button()).toBeNull();
    flushOwnScroll();
    content = 1100;
    draw(stateWith(2));
    expect(log().scrollTop).toBe(900);
  });

  it('follows again after a press, also for a reader who had scrolled up (stuck was false)', () => {
    start(300);
    draw(stateWith(2));
    expect(log().scrollTop).toBe(300); // not following
    act(() => button()!.click());
    flushOwnScroll();
    content = 1300;
    draw(stateWith(3));
    expect(log().scrollTop).toBe(1100);
  });

  it('keeps the focus where it is on a mouse press, and moves it to the log on the keyboard', () => {
    start(300);
    const outside = document.createElement('textarea');
    document.body.appendChild(outside);
    outside.focus();
    const b = button()!;
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    b.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    act(() => b.click());
    expect(document.activeElement).toBe(outside);
    expect(log().hasAttribute('tabindex')).toBe(false);

    start(300);
    scrollTo(300);
    const k = button()!;
    k.focus();
    expect(document.activeElement).toBe(k);
    const focus = vi.spyOn(log(), 'focus');
    act(() => k.click());
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(log());
    expect(log().getAttribute('tabindex')).toBe('-1');
    act(() => log().blur());
    expect(log().hasAttribute('tabindex')).toBe(false);
    outside.remove();
  });

  it('puts a request to go to the end while hidden at the end once it is visible', () => {
    const handle: { current: ChatTimelineHandle | null } = { current: null };
    act(() => root.render(createElement(ChatTimeline, { ref: handle, state: stateWith(), onAnswer: vi.fn() })));
    scrollTo(300); // the reader is away from the end
    h = 0;
    act(() => handle.current!.toEnd());
    h = 100;
    fireRO();
    expect(log().scrollTop).toBe(900);
    expect(button()).toBeNull();
  });

  it('puts a request while hidden at the end although the remembered position said otherwise', () => {
    const handle: { current: ChatTimelineHandle | null } = { current: null };
    const mem = { current: { top: 300, height: 200, stuck: false } as ScrollMemory | null };
    h = 0;
    act(() => root.render(createElement(ChatTimeline, { ref: handle, state: stateWith(), onAnswer: vi.fn(), scrollMemory: mem })));
    act(() => handle.current!.toEnd());
    expect(mem.current?.stuck).toBe(true);
    h = 200;
    fireRO();
    expect(log().scrollTop).toBe(800);
    expect(button()).toBeNull();
  });

  // Hidden while following (docs/design.md §47, Issue #1352): `scrollTop` cannot be set, so the end is taken when visible, if it grew.
  describe('following the end after being hidden', () => {
    const hide = () => {
      h = 0;
      fireRO();
    };
    /** Hidden, `content` grew and `items` changed, then visible at `next`. */
    const grownAndShown = (next: number, order: 'ro' | 'scroll-first' | 'ro-first' = 'ro') => {
      hide();
      content = 1100;
      draw(stateWith(2));
      h = next;
      if (order === 'ro') fireRO();
      else if (order === 'scroll-first') {
        act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
        fireRO();
      } else {
        fireRO();
        act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
      }
    };

    it('goes to the end when it grew and is visible at the same height', () => {
      draw();
      grownAndShown(200);
      expect(log().scrollTop).toBe(900);
    });

    it('goes to the end from 50px above it too', () => {
      start(750);
      grownAndShown(200);
      expect(log().scrollTop).toBe(900);
    });

    it.each([
      [100, 'ro'],
      [100, 'scroll-first'],
      [100, 'ro-first'],
      [300, 'ro'],
      [300, 'scroll-first'],
      [300, 'ro-first'],
    ] as const)('goes to the end when it grew and is visible at height %i (%s)', (next, order) => {
      draw();
      grownAndShown(next, order);
      expect(log().scrollTop).toBe(1100 - next);
    });

    it('stays where it was when it did not grow, although items changed', () => {
      start(750);
      hide();
      draw(stateWith()); // a new `items` reference, the same content
      h = 200;
      fireRO();
      expect(log().scrollTop).toBe(750);
    });

    it('stays where it was when it did not grow and an own scroll arrives first', () => {
      start(750);
      hide();
      draw(stateWith());
      h = 200;
      act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
      expect(log().scrollTop).toBe(750);
      fireRO();
      expect(log().scrollTop).toBe(750);
    });

    it('keeps the bottom edge when the height changed without growth', () => {
      start(750);
      hide();
      draw(stateWith());
      h = 100;
      fireRO();
      expect(log().scrollTop).toBe(850);
    });

    it('goes to the end after several redraws while hidden', () => {
      draw();
      hide();
      content = 1100;
      draw(stateWith(2));
      content = 1200;
      draw(stateWith(3));
      h = 200;
      fireRO();
      expect(log().scrollTop).toBe(1000);
    });

    it.each(['scroll-first', 'ro-first'] as const)('keeps the bottom edge when shown taller without growth, after the browser clamped scrollTop (%s)', (order) => {
      start(750);
      resize(100); // top 850, bottom edge 950
      hide();
      draw(stateWith());
      h = 200;
      tops.set(log(), 800); // clamped by the browser
      const scroll = () => act(() => void log().dispatchEvent(new Event('scroll', { bubbles: true })));
      if (order === 'scroll-first') {
        scroll();
        fireRO();
      } else {
        fireRO();
        scroll();
      }
      expect(log().scrollTop).toBe(750);
    });

    it('does not take a shrunk content for the base of the next hiding', () => {
      draw();
      hide();
      content = 900; // shrank while hidden
      draw(stateWith(2));
      h = 200;
      tops.set(log(), Math.min(tops.get(log()) ?? 0, maxTop())); // the browser clamps (no scroll event)
      fireRO();
      expect(log().scrollTop).toBe(700);
      hide();
      content = 950; // more than the shrunk 900, less than the first 1000
      draw(stateWith(3));
      h = 200;
      fireRO();
      expect(log().scrollTop).toBe(750);
    });

    it('leaves nothing pending once visible: the reader can scroll away', () => {
      draw();
      grownAndShown(200);
      scrollTo(300);
      draw(stateWith(3));
      expect(log().scrollTop).toBe(300);
    });

    it('leaves nothing pending after an unchanged show either', () => {
      start(750);
      hide();
      draw(stateWith());
      h = 200;
      fireRO();
      content = 1300;
      scrollTo(300);
      draw(stateWith(2));
      expect(log().scrollTop).toBe(300);
    });

    it('does not move a reader who was not following when content grew', () => {
      start(300);
      grownAndShown(200);
      expect(log().scrollTop).toBe(300);
    });

    it('keeps the bottom edge of a reader who was not following when the height differs too', () => {
      start(300);
      grownAndShown(100);
      expect(log().scrollTop).toBe(400);
    });

    it('keeps following in the usual way once visible again', () => {
      draw();
      grownAndShown(200);
      content = 1300;
      draw(stateWith(3));
      expect(log().scrollTop).toBe(1100);
    });

    it('keeps the result for a hidden mount with a saved following position redrawn while hidden', () => {
      h = 0;
      draw(stateWith(), { current: { top: 800, height: 200, stuck: true } });
      content = 1100;
      draw(stateWith(2), { current: { top: 800, height: 200, stuck: true } });
      h = 100;
      fireRO();
      expect(log().scrollTop).toBe(1000);
    });

    it('keeps the result for a hidden mount with a saved reading position redrawn while hidden', () => {
      h = 0;
      draw(stateWith(), { current: { top: 300, height: 200, stuck: false } });
      content = 1100;
      draw(stateWith(2), { current: { top: 300, height: 200, stuck: false } });
      h = 100;
      fireRO();
      expect(log().scrollTop).toBe(400);
    });

    it('keeps the result for a hidden mount without a saved position redrawn while hidden', () => {
      h = 0;
      draw();
      content = 1100;
      draw(stateWith(2));
      h = 200;
      fireRO();
      expect(log().scrollTop).toBe(900);
    });

    it('leaves the scroll memory as it was before hiding when unmounted while hidden', () => {
      const mem: MutableRefObject<ScrollMemory | null> = { current: null };
      draw(stateWith(), mem);
      const before = { ...mem.current! };
      expect(before).toEqual({ top: 800, height: 200, stuck: true });
      hide();
      content = 1100;
      draw(stateWith(2), mem);
      act(() => root.unmount());
      root = createRoot(container);
      expect(mem.current).toEqual(before);
    });

    it('goes to the end on a request while hidden, although nothing grew after a redraw (#1343)', () => {
      const handle: { current: ChatTimelineHandle | null } = { current: null };
      const drawWith = () => act(() => root.render(createElement(ChatTimeline, { ref: handle, state: stateWith(), onAnswer: vi.fn() })));
      drawWith();
      scrollTo(750); // following
      hide();
      drawWith(); // waits for growth
      act(() => handle.current!.toEnd());
      drawWith(); // must not go back to waiting for growth
      h = 200;
      fireRO();
      expect(log().scrollTop).toBe(800);
      expect(button()).toBeNull();
    });

    it('does not show the scroll-to-bottom button once it followed the growth', () => {
      start(750);
      grownAndShown(200);
      expect(button()).toBeNull();
    });
  });
});
