// @vitest-environment happy-dom
//
// The Questions panel in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the item states, the
// older commits' heading and the empty note read the dictionary's `ja` side. The English side is in
// `QuestionsPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QuestionThread, QuestionTurn, QuestionsResponse, SessionInfo } from '../../api/types';
import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { QuestionsPanel } from './QuestionsPanel';

const jumpToRow = vi.fn<(path: string, side: 'left' | 'right', line: number) => Promise<void>>();
vi.mock('../../lib/useJumpToRow', () => ({ useJumpToRow: () => jumpToRow }));
vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getQuestions = vi.fn<(id: number) => Promise<QuestionsResponse>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getQuestions: (id: number) => getQuestions(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: BASE } as SessionInfo;
// The server lists paths in byte order; the diff shows the tree's order (directories first):
// src/deep/c.go, src/b.go, z.go.
const FILES = [{ path: 'src/b.go' }, { path: 'src/deep/c.go' }, { path: 'z.go' }];

function turn(id: number, over: Partial<QuestionTurn> = {}): QuestionTurn {
  return {
    id,
    question: `Question ${id}\nsecond line`,
    answer: 'Answer text',
    answer_html: `<p>Answer ${id}</p>`,
    contains_link: false,
    model: 'opus',
    status: 'done',
    error: null,
    started_at: '2026-10-14T06:10:00Z',
    finished_at: '2026-10-14T06:10:05Z',
    ...over,
  };
}

let nextId = 1;
function thread(over: Partial<QuestionThread> = {}): QuestionThread {
  const id = nextId++;
  return {
    id,
    path: 'a.go',
    side: 'right',
    line: 12,
    start_line: null,
    head_sha: HEAD,
    merge_base_sha: BASE,
    is_current: true,
    created_at: '2026-10-14T06:10:00Z',
    turns: [turn(id * 10)],
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function routeApi(threads: QuestionThread[], session: SessionInfo = PR) {
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return session;
    if (path === '/api/sessions/7/files') return FILES;
    throw new Error(`unexpected ${path}`);
  });
  getQuestions.mockResolvedValue({ running_turn_id: null, threads });
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(QuestionsPanel, { sessionId: 7 })));
  });
  await settle();
}

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  nextId = 1;
  jumpToRow.mockReset();
  jumpToRow.mockResolvedValue(undefined);
  apiGet.mockReset();
  getQuestions.mockReset();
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

describe('QuestionsPanel in Japanese', () => {
  it('words the state of an item and the older commits heading', async () => {
    routeApi([
      thread({ turns: [turn(1), turn(2)] }),
      thread({ turns: [turn(3, { status: 'failed' })] }),
      thread({ head_sha: OLD, turns: [turn(4)] }),
      thread({ head_sha: OLD, merge_base_sha: 'd'.repeat(40), turns: [turn(5)] }),
    ]);
    await mount();
    const text = container.textContent ?? '';
    expect(text).toContain('2ターン');
    expect(text).toContain(ja['common.failed']);
    expect(text).toContain(`${'c'.repeat(7)}時点`);
  });

  it('says there are no questions yet in Japanese', async () => {
    routeApi([]);
    await mount();
    expect(container.textContent).toBe(ja['sidebar.questions.empty']);
  });
});
