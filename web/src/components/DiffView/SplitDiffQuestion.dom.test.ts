// @vitest-environment happy-dom
//
// Question on a real `SplitDiff` (Issue #774, docs/design.md §41 "表示
// （web）"): `questionsAllowed` gives the "+" (and a draft opened with it is a
// question) where comments aren't allowed — a local branch — and both tabs on
// a pull request; the current threads draw as `QuestionCard`s under their
// line, an older thread does not, and `c` (hideComments) hides the cards.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { THREAD, REVIEWER, threadComment } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { DiffRow, QuestionThread } from '../../api/types';
import { cardTabKey } from '../../lib/questions';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { SplitDiff } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'src/a.ts';
const ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'added', left: null, right: { number: 2, text: 'fresh' } },
  { kind: 'context', left: { number: 2, text: 'b' }, right: { number: 3, text: 'b' } },
];

function thread(over: Partial<QuestionThread> = {}): QuestionThread {
  return {
    id: 5,
    path: PATH,
    side: 'right',
    line: 2,
    start_line: null,
    head_sha: 'h',
    merge_base_sha: 'm',
    is_current: true,
    created_at: '2026-10-14T06:10:00Z',
    turns: [
      {
        id: 50,
        question: 'Why is this here?',
        answer: 'Because.',
        answer_html: '<p>Because.</p>',
        contains_link: false,
        model: 'opus',
        status: 'done',
        error: null,
        started_at: '2026-10-14T06:10:00Z',
        finished_at: '2026-10-14T06:10:05Z',
      },
    ],
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

interface Mount {
  isPullRequest: boolean;
  questionsAllowed: boolean;
  commentsHeld?: boolean;
}

async function mount({ isPullRequest, questionsAllowed, commentsHeld = false }: Mount) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: ROWS,
    path: PATH,
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    isPullRequest,
    commentsHeld,
    questionsAllowed,
    sessionHeadSha: 'h',
    sinceViewedByKey: undefined,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchProvider,
          { sessionId: 1 } as never,
          createElement('div', { ref: scroll }, createElement('div', { ref: content }, createElement(SplitDiff, props as never))),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

function plusButtons() {
  return container.querySelectorAll('button[aria-label="Add a comment"]');
}
function tab(name: string) {
  return [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent === name);
}

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') {
      return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    }
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split', hideComments: false, commentDraft: null, cardTabs: {} });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ commentDraft: null, hideComments: false });
});

describe('the "+" and the editor', () => {
  it('offers no "+" on a local branch that cannot be asked about', async () => {
    await mount({ isPullRequest: false, questionsAllowed: false });
    expect(plusButtons().length).toBe(0);
  });

  it('offers the "+" on a local branch with questionsAllowed, and the draft is a question with no Comment tab', async () => {
    await mount({ isPullRequest: false, questionsAllowed: true });
    expect(plusButtons().length).toBeGreaterThan(0);
    await act(async () => {
      (plusButtons()[0] as HTMLButtonElement).click();
    });
    expect(useAppStore.getState().commentDraft?.mode).toBe('question');
    await wait(0);
    expect(tab('Comment')).toBeUndefined();
    // Question alone is a label, not a tab.
    expect(tab('✦ Question')).toBeUndefined();
    expect(container.textContent).toContain('✦ Question');
  });

  it('opens a pull request draft on the Comment tab, with both tabs', async () => {
    await mount({ isPullRequest: true, questionsAllowed: true });
    await act(async () => {
      (plusButtons()[0] as HTMLButtonElement).click();
    });
    expect(useAppStore.getState().commentDraft?.mode).toBe('comment');
    await wait(0);
    expect(tab('Comment')?.getAttribute('aria-selected')).toBe('true');
    expect(tab('✦ Question')).toBeDefined();
  });

  it('keeps the "+" while comments are held, as Question only', async () => {
    await mount({ isPullRequest: true, commentsHeld: true, questionsAllowed: true });
    expect(plusButtons().length).toBeGreaterThan(0);
    await act(async () => {
      (plusButtons()[0] as HTMLButtonElement).click();
    });
    expect(useAppStore.getState().commentDraft?.mode).toBe('question');
    await wait(0);
    expect(tab('Comment')).toBeUndefined();
  });

  it('a pull request without questionsAllowed (a file that cannot be asked about) is the plain comment editor', async () => {
    await mount({ isPullRequest: true, questionsAllowed: false });
    await act(async () => {
      (plusButtons()[0] as HTMLButtonElement).click();
    });
    await wait(0);
    expect(tab('✦ Question')).toBeUndefined();
  });
});

describe('the cards', () => {
  it('draws a current thread under its line', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    await mount({ isPullRequest: false, questionsAllowed: true });
    const card = container.querySelector('[data-question-thread-id="5"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('✦ Question · R2');
    expect(card?.textContent).toContain('Why is this here?');
  });

  it('offers Copy on a local branch too', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    await mount({ isPullRequest: false, questionsAllowed: true });
    expect(container.querySelector('[data-question-thread-id="5"] button[aria-label="Copy the whole thread"]')).not.toBeNull();
  });

  it('swaps a line\'s comment thread and question thread behind Comments / Questions tabs', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    qc.setQueryData(keys.threads(1), {
      head_sha: 'h',
      threads: [{ ...THREAD, path: PATH, line: 2, original_line: 2, comments: [threadComment('C1', REVIEWER, 'A review note', '<p>A review note</p>')] }],
    });
    await mount({ isPullRequest: true, questionsAllowed: true });
    expect(tab('Comments1')).toBeDefined();
    expect(tab('✦ Questions1')).toBeDefined();
    expect(container.textContent).toContain('A review note');
    expect(container.querySelector('[data-question-thread-id="5"]')).toBeNull();
    await act(async () => {
      tab('✦ Questions1')!.click();
    });
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
    expect(container.textContent).not.toContain('A review note');
    expect(useAppStore.getState().cardTabs[cardTabKey(PATH, 'right', 2)]?.tab).toBe('question');
  });

  it('tabs a Unified context row\'s comment and question threads on the same side', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread({ line: 1 })] });
    qc.setQueryData(keys.threads(1), {
      head_sha: 'h',
      threads: [{ ...THREAD, path: PATH, line: 1, original_line: 1, comments: [threadComment('C1', REVIEWER, 'A review note', '<p>A review note</p>')] }],
    });
    useAppStore.setState({ diffLayout: 'unified' });
    await mount({ isPullRequest: true, questionsAllowed: true });
    expect(tab('Comments1')).toBeDefined();
    expect(tab('✦ Questions1')).toBeDefined();
    expect(container.textContent).toContain('A review note');
    expect(container.querySelector('[data-question-thread-id="5"]')).toBeNull();
    await act(async () => {
      tab('✦ Questions1')!.click();
    });
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
    expect(container.textContent).not.toContain('A review note');
    expect(useAppStore.getState().cardTabs[cardTabKey(PATH, 'right', 1)]?.tab).toBe('question');
  });

  const commentThread = (over = {}) => ({
    ...THREAD,
    path: PATH,
    line: 2,
    original_line: 2,
    comments: [threadComment('C1', REVIEWER, 'A review note', '<p>A review note</p>')],
    ...over,
  });

  it('tabs a line with comments only (Issue #1007), and choosing its empty Questions tab opens the draft there', async () => {
    qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [commentThread()] });
    await mount({ isPullRequest: true, questionsAllowed: true });
    expect(tab('Comments1')).toBeDefined();
    await act(async () => {
      tab('✦ Questions0')!.click();
    });
    // The editor is in the tab at once: no button between.
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: PATH, side: 'right', line: 2, mode: 'question' });
    expect(container.querySelector('[class*="cardTabsBody"] textarea[placeholder="Ask Claude about these lines"]')).not.toBeNull();
    expect([...container.querySelectorAll('button')].some((b) => /Ask a question|Comment on this line/.test(b.textContent ?? ''))).toBe(false);
    // Closing the draft goes back to the side with threads.
    await act(async () => {
      useAppStore.getState().closeCommentDraft();
    });
    expect(tab('Comments1')?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('A review note');
  });

  it('edits a new draft inside the tab of its mode, once and without the editor\'s own tabs (Issue #1007)', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [commentThread()] });
    useAppStore.getState().openCommentDraft(PATH, 'right', 2, { mode: 'question' });
    await mount({ isPullRequest: true, questionsAllowed: true });
    const editors = () => container.querySelectorAll('[class*="cardTabsBody"] textarea[placeholder$="about these lines"], [class*="cardTabsBody"] textarea[placeholder="Leave a comment"]');
    expect(editors()).toHaveLength(1);
    // The outer tabs are the only ones: no Comment / Question tabs of the editor.
    expect(tab('Comment')).toBeUndefined();
    expect(tab('✦ Question')).toBeUndefined();
    expect(tab('✦ Questions1')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
    await act(async () => {
      tab('Comments1')!.click();
    });
    expect(useAppStore.getState().commentDraft?.mode).toBe('comment');
    expect(editors()).toHaveLength(1);
    expect(container.textContent).toContain('A review note');
  });

  it('does not tab a line with comments only on a pull request that cannot be asked about', async () => {
    qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [commentThread()] });
    await mount({ isPullRequest: true, questionsAllowed: false });
    expect(tab('Comments1')).toBeUndefined();
  });

  it('does not tab a line with questions only before the threads are read', async () => {
    qc.removeQueries({ queryKey: keys.threads(1) });
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    await mount({ isPullRequest: true, questionsAllowed: true });
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
    expect(container.querySelector('button[role="tab"]')).toBeNull();
  });

  it('leaves no tabs while comments are hidden, even where a reply keeps a thread shown', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [commentThread({ id: 'T1' })] });
    useAppStore.setState({ hideComments: true });
    useAppStore.getState().openReplyDraft('T1', PATH, 'right', 2);
    await mount({ isPullRequest: true, questionsAllowed: true });
    expect(container.textContent).toContain('A review note');
    expect(container.querySelector('button[role="tab"]')).toBeNull();
  });

  it('does not draw a thread asked against another head, or of another file', async () => {
    qc.setQueryData(keys.questions(1), {
      running_turn_id: null,
      threads: [thread({ id: 6, head_sha: 'old', is_current: false }), thread({ id: 7, path: 'other.ts' })],
    });
    await mount({ isPullRequest: false, questionsAllowed: true });
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
  });

  it('hides the cards with hideComments', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    useAppStore.setState({ hideComments: true });
    await mount({ isPullRequest: false, questionsAllowed: true });
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
  });

  it('draws the card in Unified too', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread()] });
    useAppStore.setState({ diffLayout: 'unified' });
    await mount({ isPullRequest: false, questionsAllowed: true });
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
  });
});
