// @vitest-environment happy-dom
//
// The sidebar's rail and heading in Japanese (docs/design.md §13「レールと 1 区画ずつの表示」, Issue
// #988): the group's name, the close button, and the rail tooltip, which puts the info in
// full-width parentheses (`Files（3/12）`) so no ASCII space sits between the English name and the
// number. The English side is in `SidebarPanels.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { SidebarPanels } from './SidebarPanels';

vi.mock('../CallsTree/CallsTree', () => ({ CallsTree: () => null }));
vi.mock('../FileTree/FileTree', () => ({ FileTree: () => null }));
vi.mock('./ChecksPanel', () => ({ ChecksPanel: () => null }));
vi.mock('./ConversationPanel', () => ({ ConversationPanel: () => null }));
vi.mock('./ThreadsPanel', () => ({ ThreadsPanel: () => null }));
vi.mock('./ReviewersPanel', () => ({ ReviewersPanel: () => null }));

const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) } as SessionInfo;
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getThreads: () => Promise.reject(new Error('stub')),
  getReviewers: () => Promise.reject(new Error('stub')),
  getConversation: () => Promise.reject(new Error('stub')),
  getChecks: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return [{ path: 'a', viewed: true }, { path: 'b', viewed: false }];
    throw new Error(`unexpected ${path}`);
  });
  useAppStore.setState({ language: 'ja', sidebarPanel: 'files', sidebarLastPanel: 'files' });
  container = document.createElement('div');
  document.body.appendChild(container);
  railHost = document.createElement('div');
  document.body.appendChild(railHost);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SidebarPanels, { sessionId: 7, railHost })));
  });
  for (let i = 0; i < 5; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  railHost.remove();
  useAppStore.setState({ language: 'en' });
});

describe('SidebarPanels in Japanese', () => {
  it('names the rail group', () => {
    expect(railHost.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe('サイドバーの区画');
  });

  it('writes the tooltip as name（info） with no space around the English or the numbers', () => {
    const files = railHost.querySelector<HTMLButtonElement>('button[data-rail-panel="files"]')!;
    expect(files.title).toBe('Files（1/2）');
    expect(files.title).not.toMatch(/ /);
    expect(railHost.querySelector<HTMLButtonElement>('button[data-rail-panel="calls"]')!.title).toBe('Calls');
  });

  it('changes its words when the language changes while it is shown', async () => {
    await act(async () => useAppStore.setState({ language: 'en' }));
    expect(railHost.querySelector<HTMLButtonElement>('button[data-rail-panel="files"]')!.title).toBe('Files 1/2');
    await act(async () => useAppStore.setState({ language: 'ja' }));
    expect(railHost.querySelector<HTMLButtonElement>('button[data-rail-panel="files"]')!.title).toBe('Files（1/2）');
  });
});
