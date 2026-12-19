// @vitest-environment happy-dom
//
// The right rail and panel heading in Japanese (docs/design.md §13「レールと 1 区画ずつの表示」,
// Issue #988): the rail group's name, the close button, and the tooltip `Suggestions（2）` (no ASCII
// space between the English name and the number). The English side is in `RightPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { SessionInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { RightPanel } from './RightPanel';
import { RightRail } from './RightRail';

vi.mock('../ClaudeChat/ClaudeChat', () => ({ ClaudeChat: () => null }));
vi.mock('../Sidebar/SuggestionsPanel', () => ({ SuggestionsPanel: () => null }));
vi.mock('../Sidebar/QuestionsPanel', () => ({ QuestionsPanel: () => null }));
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: () => new Promise(() => {}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: BASE } as unknown as SessionInfo;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(keys.session(7), PR);
  qc.setQueryData(keys.suggestions(7), {
    running: null,
    suggestions: [
      { id: 1, path: 'a.go', state: 'open', head_sha: HEAD, merge_base_sha: BASE },
      { id: 2, path: 'a.go', state: 'open', head_sha: HEAD, merge_base_sha: BASE },
    ],
  });
  useAppStore.setState({ language: 'ja', selectedSessionId: 7, rightPanelTab: 'suggestions' });
  container = document.createElement('div');
  document.body.appendChild(container);
  railHost = document.createElement('div');
  document.body.appendChild(railHost);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(RightRail, { sessionId: 7, railHost }),
        createElement(RightPanel, { width: 420, sessionId: 7 }),
      ),
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  railHost.remove();
  useAppStore.setState({ language: 'en' });
});

describe('the right rail and panel in Japanese', () => {
  it('names the rail group, the panel and the close button', () => {
    expect(railHost.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe('右パネルのタブ');
    expect(container.querySelector('aside')!.getAttribute('aria-label')).toBe('右パネル');
    expect([...container.querySelectorAll('[data-right-panel-heading] button')].pop()!.getAttribute('aria-label')).toBe('パネルを閉じる');
  });

  it('writes the tooltip as name（count） and leaves the tab names as they are', () => {
    expect(railHost.querySelector<HTMLButtonElement>('button[data-rail-panel="suggestions"]')!.title).toBe('Suggestions（2）');
    expect(railHost.querySelector<HTMLButtonElement>('button[data-rail-panel="claude"]')!.title).toBe('Claude');
  });
});
