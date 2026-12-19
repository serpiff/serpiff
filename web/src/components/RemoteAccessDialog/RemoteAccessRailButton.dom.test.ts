// @vitest-environment happy-dom
//
// The phone button on the left rail (docs/design.md §13 「レールと 1 区画ずつの表示」, §91 「設定のダイアログ」): offered
// where the other entrances are, named like them, not a toggle, and pressing it sets the store's flag (the dialog is
// drawn by `RemoteAccessHost`).

import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { SidebarRail } from '../Sidebar/SidebarRail';
import { RemoteAccessRailButton } from './RemoteAccessRailButton';

// Whether the page is the phone's (`isRemoteMode`, §91); a test sets it.
let remote = false;
vi.mock('../../lib/remoteAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/remoteAccess')>()),
  isRemoteMode: () => remote,
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const button = () => container.querySelector<HTMLButtonElement>('[data-rail-action="remote-access"]');

async function mount(language: 'en' | 'ja' = 'en') {
  useAppStore.setState({ language });
  await act(async () => {
    root.render(h(SidebarRail, { items: [], active: null, onSelect: () => {}, footer: h(RemoteAccessRailButton) }));
  });
}

beforeEach(() => {
  remote = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en', remoteAccessOpen: false, windowWidth: 1280 });
});

describe('phone rail button', () => {
  it('is drawn by default', async () => {
    await mount();
    expect(button()).not.toBeNull();
  });

  it('is not drawn when the page is reached from outside', async () => {
    remote = true;
    await mount();
    expect(button()).toBeNull();
  });

  it('is not drawn on the narrow screen', async () => {
    useAppStore.setState({ windowWidth: 390 });
    await mount();
    expect(button()).toBeNull();
  });

  it('is named, is not a toggle, and opens the dialog by the store flag', async () => {
    await mount();
    const b = button()!;
    expect(b.getAttribute('aria-label')).toBe('Connect from phone…');
    expect(b.title).toBe('Connect from phone…');
    expect(b.getAttribute('aria-haspopup')).toBe('dialog');
    expect(b.hasAttribute('aria-pressed')).toBe(false);
    expect(useAppStore.getState().remoteAccessOpen).toBe(false);
    await act(async () => b.click());
    expect(useAppStore.getState().remoteAccessOpen).toBe(true);
  });

  it('is named in Japanese', async () => {
    await mount('ja');
    expect(button()!.getAttribute('aria-label')).toBe('スマホからの接続…');
  });
});
