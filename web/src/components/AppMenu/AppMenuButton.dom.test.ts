// @vitest-environment happy-dom
//
// The home screen's "…" menu over a remote connection (docs/design.md §94): no Setup…, nor Connect from phone….

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppMenuButton } from './AppMenuButton';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

async function labels() {
  await act(async () => {
    root.render(createElement(AppMenuButton, { remoteAccess: true }));
  });
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click());
  return [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
}

describe('AppMenuButton over a remote connection', () => {
  it('has Connect from phone…, Setup… and Keyboard shortcuts on a local page', async () => {
    expect(await labels()).toEqual(['Connect from phone…', 'Setup…', 'Keyboard shortcuts?']);
  });

  it('has Notifications… (§97) and Keyboard shortcuts on a .ts.net host', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    expect(await labels()).toEqual(['Notifications…', 'Keyboard shortcuts?']);
  });
});
