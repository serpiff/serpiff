// @vitest-environment happy-dom
//
// Question in a real `RenderedDiff` (Issue #774, docs/design.md §41): on a
// local branch, hovering a unit offers the "+" and it opens a Question draft;
// a current thread marks its unit and its popover holds the `QuestionCard`.
// The polyfill is installed before the dynamic import for the reason
// `searchHighlightRegistry.dom.test.ts` explains.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetEmojisForTest } from '../../api/emojis';
import { keys } from '../../api/queries';
import type { FileDiff, QuestionThread, RenderedBlock, RenderedRow } from '../../api/types';
import { THREAD, REVIEWER, threadComment } from '../../../.storybook/fixtures';
import { cardTabKey } from '../../lib/questions';
import { registerPressAttachment } from '../../lib/searchBar';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
  getEmojis: () => Promise.resolve({ emojis: [{ emoji: '🎉', shortcodes: ['tada'] }] }),
}));

class TestHighlight extends Set<Range> {
  priority = 0;
}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
Object.defineProperty(globalThis, 'CSS', { value: Object.assign({}, CSS, { highlights: new Map() }), configurable: true, writable: true });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { RenderedDiff } = await import('./RenderedDiff');

const PATH = 'notes.md';
const img = (n: string) => `<img src="https://example.com/${n}.png" data-serpiff-repo-path="${n}.png" alt="${n}">`;
const para = (html: string, line: number): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${line}:1-${line}:9">${html}</p>`,
  start_line: line,
  end_line: line,
  units: [{ start_line: line, end_line: line }],
});
const row = (base: string, head: string): RenderedRow => ({ base: para(base, 1), head: para(head, 1), status: 'modified', added: 1, removed: 1 });
const TEXT = 'the quick brown fox jumps over the lazy dog';
// Word-compared: one image added to a sentence.
const PAIRED = row(`${TEXT} ${img('a')}`, `${TEXT} ${img('a')} ${img('b')}`);
const DIFF: FileDiff = {
  rows: [{ kind: 'modified', left: { number: 1, text: 'x' }, right: { number: 1, text: 'y' } }],
  added: 1,
  removed: 1,
  binary: false,
} as FileDiff;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(over: Record<string, unknown> = {}) {
  const scroll = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    path: PATH,
    enabled: true,
    isPullRequest: false,
    commentsHeld: false,
    questionsAllowed: true,
    sessionHeadSha: 'h',
    repo: null,
    baseSha: 'm',
    onToggleDeclViewed: () => undefined,
    onStickyUnitChange: () => undefined,
    headerHeight: 0,
    scrollElRef: scroll,
    ...over,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: false, commit: null } as never,
          createElement(
            SearchProvider,
            { sessionId: 1 } as never,
            createElement('div', { ref: scroll }, createElement(RenderedDiff, props as never)),
          ),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

beforeEach(() => {
  resetEmojisForTest();
  useAppStore.setState({ selectedSessionId: 1, showDiffSigns: true, diffLayout: 'split' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [PAIRED] });
  qc.setQueryData(keys.fileDiff(1, PATH), DIFF);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  useAppStore.setState({ commentDraft: null, hideComments: false, cardTabs: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});


const thread: QuestionThread = {
  id: 5,
  path: PATH,
  side: 'right',
  line: 1,
  start_line: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  is_current: true,
  created_at: '2026-10-14T06:10:00Z',
  turns: [
    {
      id: 50,
      question: 'Why this sentence?',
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
};

describe('RenderedDiff Question', () => {
  it('marks the unit of a current thread and opens a popover holding the QuestionCard', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread] });
    await mount();
    const mark = container.querySelector<HTMLElement>('[data-rendered-mark]');
    expect(mark).not.toBeNull();
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
    await act(async () => {
      mark?.click();
    });
    await wait(0);
    const card = container.querySelector('[data-question-thread-id="5"]');
    expect(card?.textContent).toContain('✦ Question · R1');
    expect(card?.textContent).toContain('Why this sentence?');
  });

  it('keeps the popover open on a press on an attachment of a box inside it, and closes on one outside (Issue #985, §48)', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread] });
    await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-rendered-mark]')?.click();
    });
    await wait(0);
    const card = container.querySelector('[data-question-thread-id="5"]')!;
    // A minimal stand-in for the emoji candidates of a text box in the card: portaled to the body.
    const candidates = document.createElement('div');
    candidates.innerHTML = '<div id="row">:tada:</div>';
    document.body.appendChild(candidates);
    const unregister = registerPressAttachment(candidates, card);
    const press = (el: Element) =>
      act(async () => {
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
    try {
      await press(candidates.firstElementChild!);
      expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
      unregister();
      await press(candidates.firstElementChild!);
      expect(container.querySelector('[data-question-thread-id="5"]')).toBeNull();
    } finally {
      unregister();
      candidates.remove();
    }
  });

  it('keeps the popover open on a press on a real emoji candidate of its follow-up box (Issue #985, §48)', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread] });
    await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-rendered-mark]')?.click();
    });
    await wait(0);
    const ta = container.querySelector<HTMLTextAreaElement>('[data-question-thread-id="5"] textarea')!;
    ta.focus();
    const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeValue.call(ta, 'nice :tad');
      ta.setSelectionRange(9, 9);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await wait(0);
    await wait(0);
    const option = document.querySelector('[role="option"]')!;
    expect(option).not.toBeNull();
    expect(container.contains(option)).toBe(false); // portaled to the body
    await act(async () => {
      option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
  });

  it('hides the mark with hideComments', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread] });
    useAppStore.setState({ hideComments: true });
    await mount();
    expect(container.querySelector('[data-rendered-mark]')).toBeNull();
  });

  it('does not mark a thread asked against another head', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [{ ...thread, head_sha: 'old' }] });
    await mount();
    expect(container.querySelector('[data-rendered-mark]')).toBeNull();
  });

  it('opens a Question draft (no Comment tab) from the "+" on a local branch', async () => {
    await mount();
    const unit = container.querySelector<HTMLElement>('[data-unit-index]');
    expect(unit).not.toBeNull();
    await act(async () => {
      unit?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    const plus = container.querySelector<HTMLButtonElement>('button[aria-label="Add a comment"]');
    expect(plus).not.toBeNull();
    await act(async () => {
      plus?.click();
    });
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: PATH, mode: 'question' });
    await wait(0);
    const tabs = [...container.querySelectorAll('button[role="tab"]')].map((b) => b.textContent);
    expect(tabs).toEqual([]);
    expect(container.textContent).toContain('✦ Question');
  });

  it('tabs the popover when it holds comments and questions, and follows a choice made on the line', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread] });
    qc.setQueryData(keys.threads(1), {
      head_sha: 'h',
      threads: [{ ...THREAD, path: PATH, side: 'right', line: 1, original_line: 1, comments: [threadComment('C1', REVIEWER, 'A review note', '<p>A review note</p>')] }],
    });
    await mount({ isPullRequest: true });
    await act(async () => {
      container.querySelector<HTMLElement>('[data-rendered-mark]')?.click();
    });
    await wait(0);
    const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')];
    expect(tabs().map((b) => b.textContent)).toEqual(['Comments1', '✦ Questions1']);
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
    // A question sent from the line (the key of its line) switches the popover.
    await act(async () => useAppStore.getState().setCardTab(cardTabKey(PATH, 'right', 1), 'question'));
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
    // A click on a tab is the latest choice again.
    await act(async () => tabs()[0].click());
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
    expect(container.textContent).toContain('A review note');
  });

  it('leaves the popover without tabs while comments are hidden, even where a reply keeps a thread shown (Issue #1007)', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread] });
    qc.setQueryData(keys.threads(1), {
      head_sha: 'h',
      threads: [{ ...THREAD, id: 'T1', path: PATH, side: 'right', line: 1, original_line: 1, comments: [threadComment('C1', REVIEWER, 'A review note', '<p>A review note</p>')] }],
    });
    useAppStore.setState({ hideComments: true });
    useAppStore.getState().openReplyDraft('T1', PATH, 'right', 1);
    await mount({ isPullRequest: true });
    await wait(0);
    expect(container.textContent).toContain('A review note');
    expect(container.querySelector('button[role="tab"]')).toBeNull();
  });

  it('edits the popover\'s new draft inside the tab of its mode, once (Issue #1007)', async () => {
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [thread] });
    qc.setQueryData(keys.threads(1), {
      head_sha: 'h',
      threads: [{ ...THREAD, path: PATH, side: 'right', line: 1, original_line: 1, comments: [threadComment('C1', REVIEWER, 'A review note', '<p>A review note</p>')] }],
    });
    useAppStore.getState().openCommentDraft(PATH, 'right', 1, { mode: 'question' });
    await mount({ isPullRequest: true });
    await act(async () => {
      container.querySelector<HTMLElement>('[data-rendered-mark]')?.click();
    });
    await wait(0);
    const editors = () => container.querySelectorAll('[class*="cardTabsBody"] textarea[placeholder="Ask Claude about these lines"]');
    expect(editors()).toHaveLength(1);
    expect(container.querySelectorAll('textarea[placeholder="Ask Claude about these lines"]')).toHaveLength(1);
    expect([...container.querySelectorAll('button[role="tab"]')].map((b) => b.textContent)).toEqual(['Comments1', '✦ Questions1']);
  });
});
