// @vitest-environment happy-dom
//
// The sidebar's Questions panel (Issue #774, docs/design.md §41 "サイドバーの
// Questions の区画"): the current threads in the diff's file then line order with
// the state at the right end, a click that jumps to the line, the older threads
// grouped under `at <sha7>` whose click opens the exchange here with no box to
// continue it, and "current" judged by the session as the web has it. Same raw
// `createRoot` setup as `SuggestionsPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QuestionThread, QuestionTurn, QuestionsResponse, SessionInfo } from '../../api/types';
import { cardTabKey } from '../../lib/questions';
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

function items(): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('li > button')];
}

beforeEach(() => {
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
  act(() => root.unmount());
  container.remove();
});

describe('QuestionsPanel', () => {
  it('lists the current threads by the diff file order then line, with the first question line and the state', async () => {
    routeApi([
      thread({ path: 'z.go', line: 30 }),
      thread({ path: 'src/deep/c.go', line: 5, turns: [turn(1), turn(2)] }),
      thread({ path: 'src/b.go', line: 4, turns: [turn(3, { status: 'running', answer: null, answer_html: null })] }),
      thread({ path: 'src/b.go', line: 8, turns: [turn(4, { status: 'failed', answer: null, answer_html: null, error: 'x' })] }),
    ]);
    await mount();
    const text = items().map((b) => b.textContent);
    expect(text).toEqual([
      '✦ c.go:5Question 12 turns',
      '✦ b.go:4Question 3Running',
      '✦ b.go:8Question 4Failed',
      '✦ z.go:30Question 101 turns',
    ]);
    expect(container.textContent).not.toContain('second line');
  });

  it('jumps to the line when a current item is chosen', async () => {
    routeApi([thread({ path: 'a.go', side: 'left', line: 7 })]);
    await mount();
    await act(async () => {
      items()[0]!.click();
    });
    expect(items()[0]!.title).toBe('Go to a.go:7');
    expect(jumpToRow).toHaveBeenCalledWith('a.go', 'left', 7);
  });

  it('sets the line to its Questions tab before it jumps', async () => {
    useAppStore.setState({ cardTabs: {} });
    routeApi([thread({ path: 'a.go', side: 'left', line: 7 })]);
    await mount();
    await act(async () => {
      items()[0]!.click();
    });
    expect(useAppStore.getState().cardTabs[cardTabKey('a.go', 'left', 7)]?.tab).toBe('question');
  });

  it('groups the threads of another commit under "at <sha7>" and opens the exchange there without a follow-up box', async () => {
    routeApi([thread({ head_sha: OLD, line: 3 }), thread({ line: 9 })]);
    await mount();
    expect(container.textContent).toContain('at ccccccc');
    expect(container.querySelectorAll('li')).toHaveLength(2);
    const stale = items().find((b) => b.getAttribute('aria-expanded') !== null)!;
    expect(stale.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Answer 10');
    await act(async () => {
      stale.click();
    });
    expect(stale.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Answer 10');
    expect(container.querySelector('textarea')).toBeNull();
    expect(jumpToRow).not.toHaveBeenCalled();
    await act(async () => {
      stale.click();
    });
    expect(container.textContent).not.toContain('Answer 10');
  });

  it('groups by head and merge-base: a moved base alone reads "(base moved)"', async () => {
    routeApi([thread({ merge_base_sha: OLD, line: 3 }), thread({ head_sha: OLD, line: 4 }), thread({ head_sha: OLD, merge_base_sha: OLD, line: 5 })]);
    await mount();
    const heads = [...container.querySelectorAll('section > div')].map((d) => d.textContent?.replace(/\s+/g, ' ').trim());
    expect(heads).toHaveLength(3);
    expect(heads.filter((h) => h === 'at aaaaaaa (base moved)')).toHaveLength(1);
    expect(heads.filter((h) => h === 'at ccccccc')).toHaveLength(2);
  });

  it('judges "current" by the session, not by the thread\'s is_current', async () => {
    routeApi([thread({ is_current: false }), thread({ head_sha: OLD, is_current: true })]);
    await mount();
    const current = items().filter((b) => b.getAttribute('aria-expanded') === null);
    expect(current).toHaveLength(1);
    expect(container.textContent).toContain('at ccccccc');
  });

  it('says so when there is no question', async () => {
    routeApi([]);
    await mount();
    expect(container.textContent).toContain('No questions yet');
  });
});
