// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest';

import { hasWindowControls, trackWindowControls, type WindowEnv } from './windowControls';

// Measured on an iPad (docs/design.md §95): landscape, full screen and window. `screen.width` / `height` are portrait in both.
const fullScreen: WindowEnv = { standalone: true, maxTouchPoints: 5, outerWidth: 1180, outerHeight: 820, availWidth: 1180, availHeight: 820 };
const windowed: WindowEnv = { ...fullScreen, outerWidth: 585 };

describe('hasWindowControls', () => {
  it('is true for an iPad window', () => {
    expect(hasWindowControls(windowed)).toBe(true);
    expect(hasWindowControls({ ...fullScreen, outerHeight: 700 })).toBe(true);
  });
  it('is false for an iPad in full screen', () => {
    expect(hasWindowControls(fullScreen)).toBe(false);
  });
  it('is false for a Mac\'s Dock web app (no touch points: its controls are outside the page)', () => {
    expect(hasWindowControls({ ...windowed, maxTouchPoints: 0 })).toBe(false);
  });
  it('is false in a browser tab', () => {
    expect(hasWindowControls({ ...windowed, standalone: false })).toBe(false);
  });
});

describe('trackWindowControls', () => {
  afterEach(() => document.documentElement.removeAttribute('data-window-controls'));
  it('marks <html> only while the window is in the state, and clears it on stop', () => {
    // happy-dom: not standalone, so nothing is marked; and a stop leaves it clear.
    const stop = trackWindowControls();
    expect(document.documentElement.hasAttribute('data-window-controls')).toBe(false);
    stop();
    expect(document.documentElement.hasAttribute('data-window-controls')).toBe(false);
  });
});
