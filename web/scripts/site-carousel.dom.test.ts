// @vitest-environment happy-dom
/// <reference lib="dom" />
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { nextIndex, prevIndex, init } = require(path.resolve(import.meta.dirname, '..', '..', 'site', 'carousel.js')) as {
  nextIndex: (i: number, n: number) => number;
  prevIndex: (i: number, n: number) => number;
  init: (root: Element) => void;
};

const pointer = (type: string, pointerType: string) => Object.assign(new Event(type), { pointerType });
const key = (k: string) => Object.assign(new Event('keydown', { bubbles: true }), { key: k });

describe('index arithmetic', () => {
  it('wraps around at both ends', () => {
    expect(nextIndex(5, 6)).toBe(0);
    expect(nextIndex(0, 6)).toBe(1);
    expect(prevIndex(0, 6)).toBe(5);
    expect(prevIndex(3, 6)).toBe(2);
  });
});

describe('carousel controls', () => {
  let root: HTMLElement;
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML =
      '<div class="carousel"><ul class="features">' +
      '<li class="slide"><b>a</b></li>'.repeat(6) +
      '</ul><div class="dots" aria-hidden="true"><span></span></div></div>';
    root = document.querySelector('.carousel') as HTMLElement;
    init(root);
  });
  afterEach(() => vi.useRealTimers());

  const current = () => [...root.querySelectorAll('.dot')].findIndex((d) => d.getAttribute('aria-current') === 'true');

  it('replaces the decorative dots with 6 labelled buttons and marks the carousel', () => {
    expect(root.classList.contains('is-js')).toBe(true);
    const dots = [...root.querySelectorAll<HTMLElement>('.dot')];
    expect(dots.map((d) => d.getAttribute('aria-label'))).toEqual(['1枚目', '2枚目', '3枚目', '4枚目', '5枚目', '6枚目']);
    expect(root.querySelector('.dots')?.hasAttribute('aria-hidden')).toBe(false);
    expect(root.querySelector('.dots > span')).toBeNull();
    expect(current()).toBe(0);
  });

  it('moves with the dots and the arrows, wrapping around', () => {
    const dots = [...root.querySelectorAll<HTMLElement>('.dot')];
    const [prev, next] = root.querySelectorAll<HTMLElement>('.arrow');
    dots[3].click();
    expect(current()).toBe(3);
    expect(root.style.getPropertyValue('--index')).toBe('3');
    prev.click();
    expect(current()).toBe(2);
    dots[5].click();
    next.click();
    expect(current()).toBe(0);
    prev.click();
    expect(current()).toBe(5);
  });

  it('advances every 9.5 seconds, and the stop button halts it', () => {
    vi.advanceTimersByTime(9500);
    expect(current()).toBe(1);
    const toggle = root.querySelector('.toggle') as HTMLElement;
    toggle.click();
    expect(toggle.getAttribute('aria-label')).toBe('再生');
    vi.advanceTimersByTime(30000);
    expect(current()).toBe(1);
    toggle.click();
    expect(toggle.getAttribute('aria-label')).toBe('停止');
    vi.advanceTimersByTime(9500);
    expect(current()).toBe(2);
  });

  it('stops autoplay when a dot, an arrow or a key is used', () => {
    const toggle = root.querySelector('.toggle') as HTMLElement;
    const next = root.querySelectorAll<HTMLElement>('.arrow')[1];
    (root.querySelectorAll('.dot')[4] as HTMLElement).click();
    expect(current()).toBe(4);
    expect(toggle.getAttribute('aria-label')).toBe('再生');
    vi.advanceTimersByTime(30000);
    expect(current()).toBe(4);
    // 再生に戻すと、今のスライドから 9.5 秒で次へ
    toggle.click();
    vi.advanceTimersByTime(9500);
    expect(current()).toBe(5);
    next.click();
    expect(current()).toBe(0);
    expect(toggle.getAttribute('aria-label')).toBe('再生');
    toggle.click();
    root.dispatchEvent(key('ArrowRight'));
    expect(current()).toBe(1);
    expect(toggle.getAttribute('aria-label')).toBe('再生');
    vi.advanceTimersByTime(30000);
    expect(current()).toBe(1);
  });

  it('holds while the mouse is over it during autoplay', () => {
    root.dispatchEvent(pointer('pointerenter', 'mouse'));
    vi.advanceTimersByTime(30000);
    expect(current()).toBe(0);
    expect(root.classList.contains('is-hold')).toBe(true);
    root.dispatchEvent(pointer('pointerleave', 'mouse'));
    vi.advanceTimersByTime(9500);
    expect(current()).toBe(1);
  });

  it('replays the shown mock in a loop while stopped, wherever it is', () => {
    const slides = [...root.querySelectorAll('.slide')];
    const plays = (i: number) => vi.spyOn(slides[i].classList, 'add');
    const first = plays(0);
    (root.querySelector('.toggle') as HTMLElement).click();
    first.mockClear();
    // 動きが終わって 0.5 秒ほどで、is-active を付け直して最初から再生し直す
    vi.advanceTimersByTime(8700);
    expect(first).toHaveBeenCalledWith('is-active');
    first.mockClear();
    vi.advanceTimersByTime(8700);
    expect(first).toHaveBeenCalledWith('is-active');
    // 停止中に別のスライドへ移ったら、そのスライドのモックを繰り返す
    const third = plays(2);
    (root.querySelectorAll('.dot')[2] as HTMLElement).click();
    expect(current()).toBe(2);
    third.mockClear();
    vi.advanceTimersByTime(8700);
    expect(third).toHaveBeenCalledWith('is-active');
    expect(current()).toBe(2);
    // ホバーやフォーカスでは、停止中のモックを止めない
    root.dispatchEvent(pointer('pointerenter', 'mouse'));
    expect(root.classList.contains('is-hold')).toBe(false);
    // 再生に戻すと、繰り返しをやめ、今のスライドから 9.5 秒で次へ移る
    (root.querySelector('.toggle') as HTMLElement).click();
    root.dispatchEvent(pointer('pointerleave', 'mouse'));
    third.mockClear();
    vi.advanceTimersByTime(8700);
    expect(third).not.toHaveBeenCalled();
    vi.advanceTimersByTime(900);
    expect(current()).toBe(3);
  });

  it('does not count the time the mock was frozen by hover in the stopped loop', () => {
    const first = vi.spyOn(root.querySelectorAll('.slide')[0].classList, 'add');
    vi.advanceTimersByTime(5000);
    root.dispatchEvent(pointer('pointerenter', 'mouse'));
    vi.advanceTimersByTime(20000);
    (root.querySelector('.toggle') as HTMLElement).click();
    first.mockClear();
    // 動きは 5 秒まで進んで止まっていたので、あと約 3.7 秒（8.7 秒 - 5 秒）で最初から再生し直す
    vi.advanceTimersByTime(3000);
    expect(first).not.toHaveBeenCalledWith('is-active');
    vi.advanceTimersByTime(800);
    expect(first).toHaveBeenCalledWith('is-active');
  });

  it('puts a slide that was left back to its first state after the slide-out', () => {
    const slide = root.querySelectorAll('.slide')[0];
    const add = vi.spyOn(slide.classList, 'add');
    (root.querySelectorAll('.dot')[2] as HTMLElement).click();
    expect(slide.classList.contains('is-active')).toBe(true);
    add.mockClear();
    vi.advanceTimersByTime(1000);
    expect(add).toHaveBeenCalledWith('is-restart');
    expect(slide.classList.contains('is-active')).toBe(false);
  });

  it('ignores the arrow keys with a modifier, and touch pointers do not hold', () => {
    for (const mod of ['altKey', 'metaKey', 'ctrlKey', 'shiftKey']) {
      root.dispatchEvent(Object.assign(key('ArrowRight'), { [mod]: true }));
    }
    expect(current()).toBe(0);
    root.dispatchEvent(pointer('pointerenter', 'touch'));
    expect(root.classList.contains('is-hold')).toBe(false);
  });

  it('moves with the arrow keys and plays only the shown slide', () => {
    root.dispatchEvent(key('ArrowRight'));
    expect(current()).toBe(1);
    root.dispatchEvent(key('ArrowLeft'));
    root.dispatchEvent(key('ArrowLeft'));
    expect(current()).toBe(5);
    const active = [...root.querySelectorAll('.slide')].map((s) => s.classList.contains('is-active'));
    expect(active[5]).toBe(true);
    vi.advanceTimersByTime(1100);
    expect([...root.querySelectorAll('.slide')].filter((s) => s.classList.contains('is-active'))).toHaveLength(1);
  });
});

describe('carousel labels in English', () => {
  let root: HTMLElement;
  beforeEach(() => {
    vi.useFakeTimers();
    document.documentElement.lang = 'en';
    document.body.innerHTML =
      '<div class="carousel"><ul class="features">' +
      '<li class="slide"><b>a</b></li>'.repeat(6) +
      '</ul><div class="dots" aria-hidden="true"><span></span></div></div>';
    root = document.querySelector('.carousel') as HTMLElement;
    init(root);
  });
  afterEach(() => {
    vi.useRealTimers();
    document.documentElement.lang = '';
  });

  it('labels the group, the dots, the arrows and the toggle in English', () => {
    expect(root.querySelector('.dots')?.getAttribute('aria-label')).toBe('Feature tour controls');
    expect([...root.querySelectorAll('.dot')].map((d) => d.getAttribute('aria-label'))).toEqual(['Slide 1', 'Slide 2', 'Slide 3', 'Slide 4', 'Slide 5', 'Slide 6']);
    expect([...root.querySelectorAll('.arrow')].map((a) => a.getAttribute('aria-label'))).toEqual(['Previous', 'Next']);
    const toggle = root.querySelector('.toggle') as HTMLElement;
    expect(toggle.getAttribute('aria-label')).toBe('Pause');
    toggle.click();
    expect(toggle.getAttribute('aria-label')).toBe('Play');
    toggle.click();
    expect(toggle.getAttribute('aria-label')).toBe('Pause');
  });
});
