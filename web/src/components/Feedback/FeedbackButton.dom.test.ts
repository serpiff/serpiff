// @vitest-environment happy-dom
//
// The feedback button (Issue #1476, docs/design.md §13「レールと 1 区画ずつの表示」): offered where the other Mac-side
// entrances are, not a panel, a two-row menu to its right, and a row opens GitHub's issue form with only the versions filled in.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { SidebarRail } from '../Sidebar/SidebarRail';
import { FeedbackButton } from './FeedbackButton';

let remote = false;
vi.mock('../../lib/remoteAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/remoteAccess')>()),
  isRemoteMode: () => remote,
}));

let app = false;
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => app,
}));

const openExternal = vi.fn();
vi.mock('../../lib/externalLink', () => ({ openExternal: (href: string, isApp: boolean) => openExternal(href, isApp) }));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const button = () => container.querySelector<HTMLButtonElement>('[data-rail-action="feedback"]');
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
async function mount(language: 'en' | 'ja' = 'en') {
  useAppStore.setState({ language });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(h(QueryClientProvider, { client }, h(SidebarRail, { items: [], active: null, onSelect: () => {}, footer: h(FeedbackButton) })));
  });
  await settle();
}
const open = () => act(async () => button()!.click());

beforeEach(() => {
  remote = false;
  app = false;
  openExternal.mockReset();
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/about') return { version: '1.2.3', os_version: '15.1' };
    throw new Error(`unexpected GET ${path}`);
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en', windowWidth: 1280 });
});

describe('feedback button', () => {
  it('is drawn by default, named, and is not a toggle', async () => {
    await mount();
    const b = button()!;
    expect(b.getAttribute('aria-label')).toBe('Send feedback');
    expect(b.title).toBe('Send feedback');
    expect(b.getAttribute('aria-haspopup')).toBe('menu');
    expect(b.getAttribute('aria-expanded')).toBe('false');
    expect(b.hasAttribute('aria-pressed')).toBe(false);
  });

  it('is named in Japanese', async () => {
    await mount('ja');
    expect(button()!.getAttribute('aria-label')).toBe('フィードバックを送る');
  });

  it('is not drawn when the page is reached from outside', async () => {
    remote = true;
    await mount();
    expect(button()).toBeNull();
    // Nothing is asked either: the outward listener refuses `GET /api/about`.
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('is not drawn on the narrow screen', async () => {
    useAppStore.setState({ windowWidth: 390 });
    await mount();
    expect(button()).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('opens a menu with the two kinds, the first one focused', async () => {
    await mount();
    expect(menu()).toBeNull();
    await open();
    expect(button()!.getAttribute('aria-expanded')).toBe('true');
    expect(menu()).not.toBeNull();
    expect(items().map((i) => i.textContent)).toEqual(['Report a bug', 'Request a feature']);
    expect(document.activeElement).toBe(items()[0]);
  });

  it('words the rows in Japanese', async () => {
    await mount('ja');
    await open();
    expect(items().map((i) => i.textContent)).toEqual(['不具合を報告', '機能をリクエスト']);
  });

  it('a row opens the bug form with the versions, and closes the menu', async () => {
    await mount();
    await open();
    await act(async () => items()[0]!.click());
    expect(openExternal).toHaveBeenCalledTimes(1);
    const [href] = openExternal.mock.calls[0]!;
    const u = new URL(href as string);
    expect(u.origin + u.pathname).toBe('https://github.com/serpiff/serpiff/issues/new');
    expect(u.searchParams.get('template')).toBe('bug_report.yml');
    expect(u.searchParams.get('version')).toBe('1.2.3');
    expect(u.searchParams.get('os')).toBe('15.1');
    expect(u.searchParams.get('launch')).toBe('serpiffd serve');
    expect(menu()).toBeNull();
  });

  it('the other row opens the feature form, with launch=app inside the app', async () => {
    app = true;
    await mount();
    await open();
    await act(async () => items()[1]!.click());
    const u = new URL(openExternal.mock.calls[0]![0] as string);
    expect(u.searchParams.get('template')).toBe('feature_request.yml');
    expect(u.searchParams.get('launch')).toBe('app');
  });

  it('still works when the versions could not be read: they are left out', async () => {
    apiGet.mockRejectedValue(new Error('down'));
    await mount();
    await open();
    await act(async () => items()[0]!.click());
    const u = new URL(openExternal.mock.calls[0]![0] as string);
    expect([...u.searchParams.keys()]).toEqual(['template', 'launch']);
  });

  it('Escape closes the menu and gives the focus back to the button', async () => {
    await mount();
    await open();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button());
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('pressing the button while the menu is open closes it', async () => {
    await mount();
    await open();
    // As a real press arrives: pointerdown, then click.
    await act(async () => {
      button()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      button()!.click();
    });
    expect(menu()).toBeNull();
    expect(button()!.getAttribute('aria-expanded')).toBe('false');
  });

  it('a press outside closes the menu and the focus returns to the button', async () => {
    await mount();
    await open();
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  const tab = (el: Element, shiftKey: boolean) => {
    const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
    act(() => {
      el.dispatchEvent(e);
    });
    return e;
  };

  it('Tab on the first row keeps the menu open and leaves the focus to the browser', async () => {
    await mount();
    await open();
    const e = tab(items()[0]!, false);
    expect(e.defaultPrevented).toBe(false);
    expect(menu()).not.toBeNull();
  });

  it('Tab on the last row closes the menu and gives the focus back to the button', async () => {
    await mount();
    await open();
    tab(items()[1]!, false);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it('Shift+Tab on the first row closes the menu and gives the focus back to the button', async () => {
    await mount();
    await open();
    tab(items()[0]!, true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it('is drawn outside the rail, so the rail does not clip or cover it', async () => {
    await mount();
    await open();
    expect(container.contains(menu())).toBe(false);
  });
});
