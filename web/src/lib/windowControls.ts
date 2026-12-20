// The window controls of a home-screen app in an iPadOS window (docs/design.md §95). iPadOS 27 draws the three round buttons over the
// page's top left corner and hands the page neither their place nor an inset (`env(safe-area-inset-*)` is 0), so the page has to know by
// itself that its window is one, and leave the room (`--window-controls-left`, index.css) at the left end of the rows on the top edge.

import { isStandalone } from './pwa';

export interface WindowEnv {
  standalone: boolean;
  maxTouchPoints: number;
  outerWidth: number;
  outerHeight: number;
  availWidth: number;
  availHeight: number;
}

/** A standalone web app on a touch device (an iPad: a Mac has no touch points, and the controls of a Mac's Dock web app are in a title bar
 * outside the page) whose window is smaller than the screen's usable area. Full screen has the window as large as the area. `screen.width`
 * and `height` are not used: iPadOS gives them in the portrait orientation whatever the device is doing; `availWidth` / `availHeight`
 * follow it. */
export function hasWindowControls(env: WindowEnv): boolean {
  return env.standalone && env.maxTouchPoints > 1 && (env.outerWidth < env.availWidth || env.outerHeight < env.availHeight);
}

function currentEnv(): WindowEnv {
  return {
    standalone: isStandalone(),
    maxTouchPoints: navigator.maxTouchPoints,
    outerWidth: window.outerWidth,
    outerHeight: window.outerHeight,
    availWidth: window.screen.availWidth,
    availHeight: window.screen.availHeight,
  };
}

/** Keeps `data-window-controls` on `<html>` while `hasWindowControls()`, looking again at every `resize` (a window is resized, and
 * full screen is entered and left, with no reload). Returns the stop function. */
export function trackWindowControls(): () => void {
  const root = document.documentElement;
  const update = () => root.toggleAttribute('data-window-controls', hasWindowControls(currentEnv()));
  update();
  window.addEventListener('resize', update);
  return () => {
    window.removeEventListener('resize', update);
    root.removeAttribute('data-window-controls');
  };
}
