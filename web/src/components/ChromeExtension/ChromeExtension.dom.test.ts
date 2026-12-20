// @vitest-environment happy-dom
//
// The Chrome extension button (docs/design.md §13 「レールと 1 区画ずつの表示」, §37 「配布」): the rail's bottom button
// shows only in the app, and pressing it opens the Chrome Web Store page (no dialog) without marking itself as a panel.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { SidebarPanels } from '../Sidebar/SidebarPanels';
import { SidebarRail } from '../Sidebar/SidebarRail';
import { ChromeExtensionButton } from './ChromeExtensionButton';

const STORE_URL = 'https://chromewebstore.google.com/detail/serpiff/khijmbpipkbnfnceldibbgmdbolkchnj';

const isApp = vi.fn<() => boolean>();
const followExternalLink = vi.fn<(href: string) => void>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => isApp(),
}));
vi.mock('../../lib/externalLinkClick', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/externalLinkClick')>()),
  followExternalLink: (href: string) => followExternalLink(href),
}));
vi.mock('../CallsTree/CallsTree', () => ({ CallsTree: () => null }));
vi.mock('../FileTree/FileTree', () => ({ FileTree: () => null }));
vi.mock('../Sidebar/ChecksPanel', () => ({ ChecksPanel: () => null }));
vi.mock('../Sidebar/ConversationPanel', () => ({ ConversationPanel: () => null }));
vi.mock('../Sidebar/ThreadsPanel', () => ({ ThreadsPanel: () => null }));
vi.mock('../Sidebar/DetailsPanel', () => ({ DetailsPanel: () => null }));

const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) } as SessionInfo;
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (path: string) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return [];
    throw new Error(`unexpected ${path}`);
  },
  getThreads: () => Promise.reject(new Error('stub')),
  getReviewers: () => Promise.reject(new Error('stub')),
  getDetails: () => Promise.reject(new Error('stub')),
  getConversation: () => Promise.reject(new Error('stub')),
  getChecks: () => Promise.reject(new Error('stub')),
  getSuggestions: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;

const railButton = (within: ParentNode = container) => within.querySelector<HTMLButtonElement>('[data-rail-action="chrome-extension"]');

async function mountRail(language: 'en' | 'ja' = 'en') {
  useAppStore.setState({ language });
  await act(async () => {
    root.render(h(SidebarRail, { items: [], active: null, onSelect: () => {}, footer: h(ChromeExtensionButton) }));
  });
}
async function mountPanels() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(h(QueryClientProvider, { client: qc }, h(SidebarPanels, { sessionId: 7, railHost })));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  isApp.mockReset().mockReturnValue(true);
  followExternalLink.mockReset();
  useAppStore.setState({ sidebarPanel: 'files', sidebarLastPanel: 'files' });
  container = document.createElement('div');
  document.body.appendChild(container);
  railHost = document.createElement('div');
  document.body.appendChild(railHost);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  railHost.remove();
  useAppStore.setState({ language: 'en' });
});

describe('rail button', () => {
  it('is not drawn outside the app', async () => {
    isApp.mockReturnValue(false);
    await mountRail();
    expect(railButton()).toBeNull();
  });

  it('opens the Chrome Web Store page once and draws no dialog', async () => {
    await mountRail();
    const button = railButton()!;
    expect(button.getAttribute('aria-haspopup')).toBeNull();
    expect(button.getAttribute('aria-pressed')).toBeNull();
    await act(async () => button.click());
    expect(followExternalLink).toHaveBeenCalledExactlyOnceWith(STORE_URL);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('is named Chrome extension / Chrome拡張', async () => {
    await mountRail('en');
    expect(railButton()!.getAttribute('aria-label')).toBe('Chrome extension');
    expect(railButton()!.title).toBe('Chrome extension');
    await mountRail('ja');
    expect(railButton()!.getAttribute('aria-label')).toBe('Chrome拡張');
    expect(railButton()!.title).toBe('Chrome拡張');
  });
});

describe('on the real left rail', () => {
  it('is outside the panels group and does not change the open panel', async () => {
    await mountPanels();
    const button = railButton(railHost)!;
    expect(button).not.toBeNull();
    expect(button.closest('[role="group"]')).toBeNull();
    await act(async () => button.click());
    expect(followExternalLink).toHaveBeenCalledExactlyOnceWith(STORE_URL);
    expect(useAppStore.getState().sidebarPanel).toBe('files');
    expect(useAppStore.getState().sidebarLastPanel).toBe('files');
  });

  it('has the phone button above it, and pressing that leaves the open panel alone', async () => {
    await mountPanels();
    const phone = railHost.querySelector<HTMLButtonElement>('[data-rail-action="remote-access"]')!;
    const puzzle = railButton(railHost)!;
    expect(phone).not.toBeNull();
    expect(phone.closest('[role="group"]')).toBeNull();
    expect(phone.compareDocumentPosition(puzzle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    useAppStore.setState({ remoteAccessOpen: false });
    await act(async () => phone.click());
    expect(useAppStore.getState().remoteAccessOpen).toBe(true);
    expect(useAppStore.getState().sidebarPanel).toBe('files');
    expect(useAppStore.getState().sidebarLastPanel).toBe('files');
    useAppStore.setState({ remoteAccessOpen: false });
  });
});
