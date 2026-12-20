// @vitest-environment happy-dom
//
// The Suggestions panel in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the buttons, the
// groups and the empty note read the dictionary's `ja` side, and a row's failure is kept as the error and
// worded when drawn, so a language change re-words it. The English side is in `SuggestionsPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo, Suggestion, SuggestionRun, SuggestionsResponse } from '../../api/types';
import { ApiError } from '../../api/client';
import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { SuggestionsPanel } from './SuggestionsPanel';

vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));
vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getSuggestions = vi.fn<(id: number) => Promise<SuggestionsResponse>>();
const acceptAllSuggestions = vi.fn<(id: number) => Promise<unknown>>();
const denyAllSuggestions = vi.fn<(id: number, ids: number[]) => Promise<unknown>>();
const deleteSuggestions = vi.fn<(id: number, ids: number[]) => Promise<unknown>>();
const putSuggestionState = vi.fn<(id: number, suggestionId: number, state: string) => Promise<unknown>>();
const acceptSuggestion = vi.fn<(id: number, suggestionId: number, body?: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getSuggestions: (id: number) => getSuggestions(id),
  acceptAllSuggestions: (id: number) => acceptAllSuggestions(id),
  denyAllSuggestions: (id: number, ids: number[]) => denyAllSuggestions(id, ids),
  deleteSuggestions: (id: number, ids: number[]) => deleteSuggestions(id, ids),
  putSuggestionState: (id: number, suggestionId: number, state: string) => putSuggestionState(id, suggestionId, state),
  acceptSuggestion: (id: number, suggestionId: number, body?: string) => acceptSuggestion(id, suggestionId, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);

function session(kind: SessionInfo['kind']): SessionInfo {
  return { id: 7, kind, head_sha: HEAD, merge_base_sha: BASE } as SessionInfo;
}
const PR = session({ type: 'pull_request', number: 3 });

let nextId = 1;
function sg(overrides: Partial<Suggestion> = {}): Suggestion {
  return {
    id: nextId++,
    run_id: 1,
    path: 'a.go',
    side: 'right',
    line: 12,
    start_line: null,
    body: 'Body text\nsecond line',
    body_html: '<p>Body text</p>',
    contains_link: false,
    state: 'open',
    head_sha: HEAD,
    merge_base_sha: BASE,
    decided_at: null,
    accepted_comment_id: null,
    ...overrides,
  };
}

const RUN: SuggestionRun = {
  id: 1,
  preset: 'review_en',
  custom_prompt: null,
  model: 'opus',
  status: 'done',
  error: null,
  dropped: 2,
  files_not_sent: ['big.go', 'gen.go'],
  started_at: '2026-09-30T10:00:00Z',
  finished_at: '2026-09-30T10:00:26Z',
  head_sha: HEAD,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function routeApi(info: SessionInfo, data: Partial<SuggestionsResponse>) {
  const body: SuggestionsResponse = { running: null, latest: null, summary: null, suggestions: [], ...data };
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return info;
    throw new Error(`unexpected ${path}`);
  });
  getSuggestions.mockResolvedValue(body);
}

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  nextId = 1;
  apiGet.mockReset();
  getSuggestions.mockReset();
  acceptAllSuggestions.mockReset();
  denyAllSuggestions.mockReset();
  deleteSuggestions.mockReset();
  putSuggestionState.mockReset();
  acceptSuggestion.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SuggestionsPanel, { sessionId: 7 })));
  });
  // The two reads (session, suggestions) settle over a few ticks.
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function settleTicks() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const buttons = () => [...container.querySelectorAll('button')].map((b) => b.textContent);

describe('SuggestionsPanel in Japanese', () => {
  it('reads the buttons, the groups and the run info in Japanese', async () => {
    routeApi(PR, {
      latest: RUN,
      suggestions: [sg(), sg({ head_sha: OLD }), sg({ state: 'denied' })],
    });
    await mount();
    const texts = buttons();
    expect(texts).toContain(ja['common.accept']);
    expect(texts).toContain(ja['common.deny']);
    expect(texts).toContain('すべて採用（1）');
    expect(texts).toContain('すべて却下（2）');
    expect(container.textContent).toContain(ja['sidebar.suggestions.olderCommits']);
    expect(container.textContent).toContain('却下済み（1）');
    expect(container.textContent).toContain('2件を破棄');
    expect(container.textContent).toContain('2件のファイルを送信していません');
    expect(container.textContent).toContain('26秒');
  });

  it('says there are no suggestions yet in Japanese', async () => {
    routeApi(PR, {});
    await mount();
    expect(container.textContent).toBe(ja['sidebar.suggestions.emptyNone']);
  });

  it('re-words a failed row when the language changes', async () => {
    routeApi(PR, { suggestions: [sg()] });
    putSuggestionState.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    const deny = [...container.querySelectorAll('button')].find((b) => b.textContent === ja['common.deny'])!;
    await act(async () => {
      deny.click();
    });
    await settleTicks();
    expect(container.textContent).toContain('提案を却下できませんでした（boom）');
    await act(async () => {
      useAppStore.setState({ language: 'en' });
    });
    expect(container.textContent).toContain('Failed to deny the suggestion: boom');
    expect(container.textContent).not.toContain('提案を却下できませんでした');
  });
});
