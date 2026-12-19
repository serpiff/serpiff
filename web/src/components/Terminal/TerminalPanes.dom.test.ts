// @vitest-environment happy-dom
//
// `TerminalPanes`' boundary drag (docs/design.md §27 「タブと分割」): the widths follow the pointer
// as it moves, but `onResize` (one PUT) fires once, on release; capture and the body class are
// cleaned up. The panes are stubs.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TerminalPanes } from './TerminalPanes';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onResize = vi.fn<(sizes: number[]) => void>();
const release = vi.fn();

const View = (p: { shellId: string }) => createElement('div', null, p.shellId);

async function mount(sizes = [0.5, 0.5]) {
  await act(async () => {
    root.render(
      createElement(TerminalPanes, {
        sessionId: 7,
        token: 't',
        tab: { id: 't1', panes: ['a', 'b'], sizes },
        focusedShell: 'a',
        View,
        onFocusPane: () => {},
        onClosePane: () => {},
        onTitle: () => {},
        checkShell: async () => true,
        whenReady: async () => {},
        takeInitialFocus: () => false,
        onReleased: () => {},
        waitForClick: false,
        firstInput: { peek: () => null, consume: () => {} },
        onResize,
      }),
    );
  });
}

const boundary = () => container.querySelector<HTMLElement>('[role=separator]')!;
const fire = (el: Element, type: string, clientX: number) =>
  act(async () => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX })));
const flexOf = (shell: string) => container.querySelector<HTMLElement>(`[data-shell="${shell}"]`)!.style.flex;

beforeEach(() => {
  onResize.mockClear();
  release.mockClear();
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = () => true;
  Element.prototype.releasePointerCapture = release;
  Element.prototype.getBoundingClientRect = () => ({ width: 1000, height: 300, top: 0, left: 0, right: 1000, bottom: 300, x: 0, y: 0, toJSON() {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('TerminalPanes boundary drag', () => {
  it('follows the pointer while dragging, and reports the sizes once, on release', async () => {
    await mount();
    await fire(boundary(), 'pointerdown', 500);
    await fire(boundary(), 'pointermove', 550);
    await fire(boundary(), 'pointermove', 600);
    expect(onResize).not.toHaveBeenCalled();
    expect(flexOf('a')).toMatch(/^0\.6/);
    await fire(boundary(), 'pointerup', 600);
    expect(onResize).toHaveBeenCalledTimes(1);
    const sizes = onResize.mock.calls[0][0];
    expect(sizes[0]).toBeCloseTo(0.6);
    expect(sizes[1]).toBeCloseTo(0.4);
    expect(release).toHaveBeenCalled();
    expect(document.body.className).toBe('');
  });

  it('reports nothing for a click that did not move the boundary', async () => {
    await mount();
    await fire(boundary(), 'pointerdown', 500);
    await fire(boundary(), 'pointerup', 500);
    expect(onResize).not.toHaveBeenCalled();
    expect(document.body.className).toBe('');
  });

  it('cleans the body class up when it unmounts mid-drag', async () => {
    await mount();
    await fire(boundary(), 'pointerdown', 500);
    expect(document.body.className).not.toBe('');
    await act(async () => root.unmount());
    expect(document.body.className).toBe('');
    root = createRoot(container);
  });

  it('moves a boundary with the arrow keys', async () => {
    await mount();
    await act(async () => void boundary().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' })));
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize.mock.calls[0][0][0]).toBeCloseTo(0.516);
  });
});
