// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { revealInPane, scrollIntoViewAfterKeyboard, trackVisualViewport, visibleBottom } from './narrowKeyboard';

class FakeViewport extends EventTarget {
  height = 800;
  offsetTop = 0;
}
let vv: FakeViewport;
let pane: HTMLDivElement;
let el: HTMLTextAreaElement;

function place(top: number, bottom: number, paneTop = 50) {
  el.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON() {} }) as DOMRect;
  pane.getBoundingClientRect = () => ({ top: paneTop, bottom: 800, left: 0, right: 100, width: 100, height: 800 - paneTop, x: 0, y: paneTop, toJSON() {} }) as DOMRect;
}

beforeEach(() => {
  vi.useFakeTimers();
  vv = new FakeViewport();
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
  pane = document.createElement('div');
  pane.setAttribute('data-diff-scroll', '');
  el = document.createElement('textarea');
  pane.appendChild(el);
  document.body.appendChild(pane);
});
afterEach(() => {
  vi.useRealTimers();
  pane.remove();
  document.documentElement.removeAttribute('style');
});

describe('revealInPane (docs/design.md §92)', () => {
  it('scrolls the pane, and only the pane, by what the keyboard hides below the field', () => {
    vv.height = 400; // the keyboard covers everything under y = 400
    place(300, 460);
    pane.scrollTop = 10;
    revealInPane(el);
    expect(pane.scrollTop).toBe(10 + (460 + 8 - 400));
  });
  it('scrolls back by what the pane\'s own top cuts off', () => {
    place(20, 120, 50);
    pane.scrollTop = 100;
    revealInPane(el);
    expect(pane.scrollTop).toBe(70);
  });
  it('moves nothing when the field is in view, and counts the visual viewport\'s offset', () => {
    place(200, 300);
    revealInPane(el);
    expect(pane.scrollTop).toBe(0);
    vv.offsetTop = 100;
    vv.height = 150; // visible bottom = 250
    expect(visibleBottom()).toBe(250);
  });
  it('counts the visual viewport\'s top as the top edge when the page is panned', () => {
    place(20, 120, 50);
    vv.offsetTop = 80;
    pane.scrollTop = 100;
    revealInPane(el);
    expect(pane.scrollTop).toBe(40); // 80 - 20
  });
  it('counts the pane\'s own bottom edge (the selection bar sits under it), and works in the Threads list\'s scroller', () => {
    vv.height = 800;
    place(250, 320);
    pane.getBoundingClientRect = () => ({ top: 50, bottom: 300, left: 0, right: 100, width: 100, height: 250, x: 0, y: 50, toJSON() {} }) as DOMRect;
    revealInPane(el);
    expect(pane.scrollTop).toBe(320 + 8 - 300);
    pane.removeAttribute('data-diff-scroll');
    pane.setAttribute('data-reveal-scroll', '');
    pane.scrollTop = 0;
    revealInPane(el);
    expect(pane.scrollTop).toBe(28);
  });
  it('does nothing for a field outside a diff pane', () => {
    const lone = document.createElement('textarea');
    document.body.appendChild(lone);
    expect(() => revealInPane(lone)).not.toThrow();
    lone.remove();
  });
});

describe('scrollIntoViewAfterKeyboard', () => {
  it('waits for the visual viewport to resize, then reveals, once', () => {
    vv.height = 400;
    place(300, 460);
    scrollIntoViewAfterKeyboard(el);
    expect(pane.scrollTop).toBe(0);
    vv.dispatchEvent(new Event('resize'));
    expect(pane.scrollTop).toBe(68);
    vv.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(1000);
    expect(pane.scrollTop).toBe(68);
  });
  it('reveals after a short while when no resize comes', () => {
    vv.height = 400;
    place(300, 460);
    scrollIntoViewAfterKeyboard(el);
    vi.advanceTimersByTime(500);
    expect(pane.scrollTop).toBe(68);
  });
  it('does nothing when cancelled, or when the field has gone', () => {
    vv.height = 400;
    place(300, 460);
    scrollIntoViewAfterKeyboard(el)();
    vi.advanceTimersByTime(1000);
    expect(pane.scrollTop).toBe(0);
    scrollIntoViewAfterKeyboard(el);
    pane.remove();
    vi.advanceTimersByTime(1000);
    expect(pane.scrollTop).toBe(0);
  });
});

describe('trackVisualViewport', () => {
  it('puts the visible height and top on <html> while it changes, and takes them off when stopped', () => {
    const stop = trackVisualViewport();
    const style = document.documentElement.style;
    expect(style.getPropertyValue('--vvh')).toBe('800px');
    vv.height = 420;
    vv.offsetTop = 30;
    vv.dispatchEvent(new Event('resize'));
    expect(style.getPropertyValue('--vvh')).toBe('420px');
    expect(style.getPropertyValue('--vv-top')).toBe('30px');
    const set = vi.spyOn(style, 'setProperty');
    vv.dispatchEvent(new Event('scroll'));
    expect(set).not.toHaveBeenCalled(); // nothing changed: nothing written
    set.mockRestore();
    stop();
    expect(style.getPropertyValue('--vvh')).toBe('');
    vv.height = 100;
    vv.dispatchEvent(new Event('resize'));
    expect(style.getPropertyValue('--vvh')).toBe('');
  });
});
