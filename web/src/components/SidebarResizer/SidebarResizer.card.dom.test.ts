// @vitest-environment happy-dom
//
// The resizer on the Review sidebar's card (Issue #1539, docs/design.md §13「カードの形」): the card has the
// same resizer as the docked panel and changes the same saved width, up to 600px with the diff's minimum
// not subtracted; a drag holds the form it began in and the dock decision is made afresh on release.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { selectSidebarForm, useAppStore } from '../../store';
import { SidebarResizer } from './SidebarResizer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const separator = () => container.querySelector<HTMLElement>('[role="separator"]')!;
const form = () => selectSidebarForm(useAppStore.getState());

function pointer(type: string, x: number) {
  const el = separator();
  el.setPointerCapture = () => {};
  el.hasPointerCapture = () => false;
  el.releasePointerCapture = () => {};
  return act(async () => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, button: 0, pointerId: 1 }));
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({ sidebarPanel: 'files', diffLayout: 'split', view: 'changes', selectedSessionId: 7, sidebarWidth: 500, windowWidth: 900, columnDragCanDock: null, columnDragShownLayout: null });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => root.render(h(QueryClientProvider, { client: new QueryClient() }, h(SidebarResizer))));
}

describe('SidebarResizer on the card', () => {
  it('limits the width to 600px (the diff minimum is not subtracted), and ← → move it', async () => {
    await mount();
    expect(form()).toBe('card');
    expect(separator().getAttribute('aria-valuemax')).toBe('600');
    await act(async () => {
      separator().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(useAppStore.getState().sidebarWidth).toBe(516);
  });

  it('holds the card form during a drag and decides again on release (narrowing to a dockable width docks)', async () => {
    await mount();
    await pointer('pointerdown', 500);
    await pointer('pointermove', 300); // 500 - 200 = 300: the diff (shown Unified here, 400px minimum) would fit beside it, 900 - 80 - 300
    expect(useAppStore.getState().sidebarWidth).toBe(300);
    expect(form()).toBe('card');
    expect(separator().getAttribute('aria-valuemax')).toBe('600');
    await pointer('pointerup', 300);
    expect(form()).toBe('docked');
  });

  it('keeps the card when a drag is released at a width that still cannot dock', async () => {
    await mount();
    await pointer('pointerdown', 500);
    await pointer('pointermove', 600);
    expect(useAppStore.getState().sidebarWidth).toBe(600);
    await pointer('pointerup', 600);
    expect(form()).toBe('card');
  });

  it('docks at once when ← narrows the card to a dockable width (decided per press)', async () => {
    useAppStore.setState({ sidebarWidth: 425 }); // 900 - 80 - 425 = 395 < 400: a card
    await mount();
    expect(form()).toBe('card');
    await act(async () => {
      separator().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(useAppStore.getState().sidebarWidth).toBe(409);
    expect(form()).toBe('docked');
  });
});
