// @vitest-environment happy-dom
//
// `alignUnderHeader`'s `onStop` (Issue #1686): called once, however the watch ends.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { alignUnderHeader } from './scrollAlign';

let frames: FrameRequestCallback[];
let now: number;
const runFrame = () => frames.splice(0).forEach((f) => f(now));

beforeEach(() => {
  frames = [];
  now = 0;
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function watch() {
  const pane = document.createElement('div');
  const onStop = vi.fn();
  const stop = alignUnderHeader({ current: pane }, () => pane, 0, onStop);
  return { pane, onStop, stop };
}

describe('alignUnderHeader onStop', () => {
  it('runs once when the watch expires', () => {
    const { pane, onStop, stop } = watch();
    runFrame();
    expect(onStop).not.toHaveBeenCalled();
    now = 10_000;
    runFrame();
    expect(onStop).toHaveBeenCalledTimes(1);
    pane.dispatchEvent(new Event('wheel'));
    stop();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])('runs once on %s', (type) => {
    const { pane, onStop, stop } = watch();
    pane.dispatchEvent(new Event(type));
    expect(onStop).toHaveBeenCalledTimes(1);
    pane.dispatchEvent(new Event(type));
    stop();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('runs once on the cleanup', () => {
    const { onStop, stop } = watch();
    stop();
    stop();
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});
