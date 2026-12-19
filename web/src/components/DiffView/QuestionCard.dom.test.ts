// @vitest-environment happy-dom
//
// `QuestionCard` (Issue #774, docs/design.md §41 "表示（web）"): the heading
// with the range, a Q / A pair per turn, `Answering…` + Cancel while a turn
// runs, one line for a failed or canceled turn, Copy / Copy all
// (clipboard), the delete confirmation and the follow-up box. Same
// raw `createRoot` setup as `SuggestionCard.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { FollowUpBody, QuestionThread, QuestionTurn, QuestionsResponse } from '../../api/types';
import { forgetQuestionModel } from '../../lib/questionPrefs';
import { cardTabKey } from '../../lib/questions';
import { useAppStore } from '../../store';
import { QuestionCard } from './QuestionCard';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

let served: QuestionThread[] = [];
const postQuestionTurn = vi.fn<(id: number, threadId: number, body: FollowUpBody) => Promise<unknown>>();
const cancelQuestionTurn = vi.fn<(id: number, turnId: number) => Promise<unknown>>();
const deleteQuestionThread = vi.fn<(id: number, threadId: number) => Promise<unknown>>();
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: served }),
  postQuestionTurn: (id: number, threadId: number, body: FollowUpBody) => postQuestionTurn(id, threadId, body),
  cancelQuestionTurn: (id: number, turnId: number) => cancelQuestionTurn(id, turnId),
  deleteQuestionThread: (id: number, threadId: number) => deleteQuestionThread(id, threadId),
}));
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (message: string) => confirmAction(message),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function turn(over: Partial<QuestionTurn> = {}): QuestionTurn {
  return {
    id: 10,
    question: 'Why the guard?',
    answer: 'It stops a double patch.\n\n- the original is lost otherwise',
    answer_html: '<p>It stops a <strong>double</strong> patch.</p>',
    contains_link: false,
    model: 'opus',
    status: 'done',
    error: null,
    started_at: '2026-10-14T06:10:00Z',
    finished_at: '2026-10-14T06:10:05Z',
    ...over,
  };
}

function thread(over: Partial<QuestionThread> = {}): QuestionThread {
  return {
    id: 5,
    path: 'a.go',
    side: 'right',
    line: 14,
    start_line: 12,
    head_sha: HEAD,
    merge_base_sha: BASE,
    is_current: true,
    created_at: '2026-10-14T06:10:00Z',
    turns: [turn()],
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  postQuestionTurn.mockReset().mockResolvedValue({ turn_id: 11 });
  cancelQuestionTurn.mockReset().mockResolvedValue(undefined);
  deleteQuestionThread.mockReset().mockResolvedValue(undefined);
  confirmAction.mockReset().mockResolvedValue(true);
  try {
    localStorage.clear();
  } catch {
    // happy-dom without storage
  }
  forgetQuestionModel();
  useAppStore.setState({ commentDraft: null, toasts: [], followUpDrafts: {}, selectedSessionId: 7 });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(t: QuestionThread, running: number | null = null, post?: { enabled: boolean; held: boolean }) {
  served = [t];
  const seed: QuestionsResponse = { running_turn_id: running, threads: [t] };
  qc.setQueryData(keys.questions(7), seed);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(QuestionCard, { sessionId: 7, thread: t, post })),
    );
  });
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent === label);
}
async function click(el: HTMLElement | undefined) {
  await act(async () => {
    el?.click();
  });
}
function copyAll() {
  return container.querySelector<HTMLButtonElement>('button[aria-label="Copy the whole thread"]') ?? undefined;
}
function followUp() {
  return container.querySelector('textarea') as HTMLTextAreaElement;
}
function modelSelect() {
  return container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
}
async function type(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('the heading and a done turn', () => {
  it('shows ✦ Question with the range, Q and the rendered answer', async () => {
    await mount(thread());
    expect(container.textContent).toContain('✦ Question · R12-R14');
    expect(container.textContent).toContain('Why the guard?');
    expect(container.querySelector('strong')?.textContent).toBe('double');
    expect(container.textContent).not.toContain('Contains link');
  });

  it('writes a base-side single line as L7', async () => {
    await mount(thread({ side: 'left', line: 7, start_line: null }));
    expect(container.textContent).toContain('✦ Question · L7');
  });

  it('shows Contains link like a suggestion does', async () => {
    await mount(thread({ turns: [turn({ contains_link: true })] }));
    expect(container.textContent).toContain('Contains link');
  });

  it('draws several turns in order', async () => {
    await mount(thread({ turns: [turn({ id: 10 }), turn({ id: 11, question: 'And twice?', answer_html: '<p>No.</p>' })] }));
    const qs = [...container.querySelectorAll('[data-turn-id]')].map((el) => el.getAttribute('data-turn-id'));
    expect(qs).toEqual(['10', '11']);
    expect(container.textContent).toContain('And twice?');
  });
});

describe('a running, failed or canceled turn', () => {
  it('shows Answering… with Cancel, and Cancel sends the turn id', async () => {
    await mount(thread({ turns: [turn({ id: 21, status: 'running', answer: null, answer_html: null })] }), 21);
    expect(container.textContent).toContain('Answering…');
    await click(button('Cancel'));
    expect(cancelQuestionTurn).toHaveBeenCalledWith(7, 21);
  });

  it('shows a failed turn\'s error on one line', async () => {
    await mount(thread({ turns: [turn({ status: 'failed', answer: null, answer_html: null, error: 'timed out after 120s' })] }));
    expect(container.textContent).toContain('timed out after 120s');
    expect(container.querySelector('button[aria-label="Copy this question and answer"]')).toBeNull();
    expect(copyAll()?.disabled).toBe(true);
  });

  it('shows a canceled turn as canceled', async () => {
    await mount(thread({ turns: [turn({ status: 'canceled', answer: null, answer_html: null })] }));
    expect(container.textContent).toContain('Canceled.');
  });

  it('says nothing when Cancel lost the race (already_finished) and re-reads', async () => {
    cancelQuestionTurn.mockRejectedValue(new ApiError(409, 'done', undefined, undefined, undefined, undefined, 'already_finished'));
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    await mount(thread({ turns: [turn({ id: 21, status: 'running', answer: null, answer_html: null })] }), 21);
    await click(button('Cancel'));
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(container.textContent).not.toContain('Failed to cancel');
  });
});

describe('Copy', () => {
  let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  beforeEach(() => {
    writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  it('copies one question and its answer as Markdown', async () => {
    await mount(thread());
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Copy this question and answer"]') ?? undefined);
    expect(writeText).toHaveBeenCalledWith('Q: Why the guard?\n\nA: It stops a double patch.\n\n- the original is lost otherwise');
    expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Copied the question and answer');
  });

  it('copies the whole thread: path, range and the done turns only', async () => {
    await mount(
      thread({
        turns: [
          turn({ id: 10 }),
          turn({ id: 11, question: 'And twice?', answer: 'No.', answer_html: '<p>No.</p>' }),
          turn({ id: 12, question: 'Failed one', status: 'failed', answer: null, answer_html: null, error: 'x' }),
        ],
      }),
    );
    await click(copyAll());
    expect(writeText).toHaveBeenCalledWith(
      'a.go R12-R14\n\nQ: Why the guard?\n\nA: It stops a double patch.\n\n- the original is lost otherwise\n\nQ: And twice?\n\nA: No.',
    );
    expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Copied the thread');
  });

  it('disables Copy all without a done turn and offers no Copy on a running turn', async () => {
    await mount(thread({ turns: [turn({ id: 21, status: 'running', answer: null, answer_html: null })] }), 21);
    expect(copyAll()?.disabled).toBe(true);
    expect(container.querySelector('button[aria-label="Copy this question and answer"]')).toBeNull();
  });

  it('says why when the clipboard refuses', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    await mount(thread());
    await click(copyAll());
    await vi.waitFor(() =>
      expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Failed to copy the thread: denied'),
    );
  });
});

describe('Delete', () => {
  it('deletes the thread after a confirmation', async () => {
    await mount(thread());
    await click(button('Delete…'));
    await vi.waitFor(() => expect(deleteQuestionThread).toHaveBeenCalledWith(7, 5));
    expect(confirmAction).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the confirmation is declined', async () => {
    confirmAction.mockResolvedValue(false);
    await mount(thread());
    await click(button('Delete…'));
    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(deleteQuestionThread).not.toHaveBeenCalled();
  });
});

describe('the follow-up box', () => {
  it('asks with the chosen model and clears itself', async () => {
    await mount(thread());
    expect(button('Ask')?.disabled).toBe(true);
    await type(followUp(), 'And on retry?');
    await click(button('Ask'));
    await vi.waitFor(() => expect(postQuestionTurn).toHaveBeenCalledWith(7, 5, { question: 'And on retry?', model: 'opus' }));
    await vi.waitFor(() => expect(followUp().value).toBe(''));
  });

  it('switches the line\'s tabs to Questions once the follow-up is accepted', async () => {
    useAppStore.setState({ cardTabs: { [cardTabKey('a.go', 'right', 14)]: { tab: 'comment', seq: 1 } } });
    await mount(thread());
    await type(followUp(), 'And on retry?');
    await click(button('Ask'));
    await vi.waitFor(() => expect(useAppStore.getState().cardTabs[cardTabKey('a.go', 'right', 14)]?.tab).toBe('question'));
  });

  it('keeps the box and the model select editable while a turn of the thread runs, and says why Ask waits', async () => {
    await mount(thread({ turns: [turn({ id: 21, status: 'running', answer: null, answer_html: null })] }), 21);
    expect(followUp().disabled).toBe(false);
    expect(modelSelect()?.disabled).toBe(false);
    expect(container.textContent).not.toContain('already being answered');
    await type(followUp(), 'next');
    expect(button('Ask')?.disabled).toBe(true);
    expect(container.textContent).toContain('A question is already being answered');
    await type(followUp(), '');
    expect(container.textContent).not.toContain('already being answered');
  });

  it('keeps the box editable while another thread of the session is being answered', async () => {
    await mount(thread(), 99);
    expect(followUp().disabled).toBe(false);
    expect(modelSelect()?.disabled).toBe(false);
    await type(followUp(), 'next');
    expect(button('Ask')?.disabled).toBe(true);
    expect(container.textContent).toContain('A question is already being answered');
  });

  it('keeps text typed while the send is in flight', async () => {
    let resolve: (v: unknown) => void = () => {};
    postQuestionTurn.mockReturnValue(new Promise((r) => (resolve = r)));
    await mount(thread());
    await type(followUp(), 'first');
    await click(button('Ask'));
    await vi.waitFor(() => expect(postQuestionTurn).toHaveBeenCalled());
    expect(followUp().disabled).toBe(false);
    expect(modelSelect()?.disabled).toBe(true);
    await type(followUp(), 'first and more');
    await act(async () => resolve({ turn_id: 11 }));
    await vi.waitFor(() => expect(modelSelect()?.disabled).toBe(false));
    expect(followUp().value).toBe('first and more');
  });

  it('says the text is too long, not that a question is running, while one runs', async () => {
    await mount(thread(), 99);
    await type(followUp(), 'x'.repeat(200 * 1024));
    expect(container.textContent).toContain('The question is over');
    expect(container.textContent).not.toContain('already being answered');
  });

  it('shows stale as an instruction and keeps the text', async () => {
    postQuestionTurn.mockRejectedValue(new ApiError(409, 'stale', undefined, undefined, undefined, undefined, 'stale'));
    await mount(thread());
    await type(followUp(), 'again');
    await click(button('Ask'));
    await vi.waitFor(() => expect(container.textContent).toContain('older commit and cannot be continued'));
    expect(followUp().value).toBe('again');
  });
});

describe('the follow-up text and the labels', () => {
  it('survives the card being unmounted and mounted again (the virtualizer drops its row)', async () => {
    const t = thread();
    await mount(t);
    await type(followUp(), 'half a question');
    expect(useAppStore.getState().followUpDrafts[5]).toBe('half a question');
    await act(async () => root.render(createElement('div')));
    await mount(t);
    expect(followUp().value).toBe('half a question');
  });

  it('is kept per thread, and dropped once empty', async () => {
    await mount(thread());
    await type(followUp(), 'x');
    await type(followUp(), '');
    expect(useAppStore.getState().followUpDrafts).toEqual({});
  });

  it('labels Delete and the follow-up box for assistive technology', async () => {
    await mount(thread());
    expect(container.querySelector('button[aria-label="Delete question"]')).not.toBeNull();
    expect(followUp().getAttribute('aria-label')).toBe('Follow-up question');
  });

  it('is emptied by a successful Ask', async () => {
    await mount(thread());
    await type(followUp(), 'again?');
    await click(button('Ask'));
    await vi.waitFor(() => expect(useAppStore.getState().followUpDrafts).toEqual({}));
  });
});

describe('follow-up text of a thread that is gone', () => {
  it('is dropped when the questions are read again without it', async () => {
    await mount(thread());
    await type(followUp(), 'orphan');
    expect(useAppStore.getState().followUpDrafts[5]).toBe('orphan');
    served = [];
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.questions(7) });
    });
    await vi.waitFor(() => expect(useAppStore.getState().followUpDrafts).toEqual({}));
  });
});

describe('Post as comment (Issue #1007, docs/design.md §41 "行コメントにする")', () => {
  const post = () => container.querySelector<HTMLButtonElement>('button[aria-label="Post as comment"]') ?? undefined;
  const ON = { enabled: true, held: false };

  it('is not offered without `post` (a local branch, a stale thread)', async () => {
    await mount(thread());
    expect(post()).toBeUndefined();
  });

  it('opens a comment draft at the thread\'s range with the memo text, and picks the Comments tab', async () => {
    await mount(thread(), null, ON);
    expect(post()?.title).toBe('Post as comment');
    await click(post());
    expect(useAppStore.getState().commentDraft).toMatchObject({
      subject: 'line',
      path: 'a.go',
      side: 'right',
      line: 14,
      startLine: 12,
      mode: 'comment',
      fromQuestionThreadId: 5,
      text: '[memo]\nQ: Why the guard?\n\nA: It stops a double patch.\n\n- the original is lost otherwise',
    });
    expect(useAppStore.getState().cardTabs[cardTabKey('a.go', 'right', 14)]?.tab).toBe('comment');
  });

  it('replaces an empty draft, and a second press on its own draft only refocuses (no toast)', async () => {
    await mount(thread(), null, ON);
    useAppStore.getState().openCommentDraft('a.go', 'right', 14, { startLine: 12 });
    await click(post());
    const first = useAppStore.getState().commentDraft;
    expect(first?.fromQuestionThreadId).toBe(5);
    useAppStore.getState().setCommentDraftText('[memo] edited');
    useAppStore.setState({ toasts: [] });
    await click(post());
    const again = useAppStore.getState().commentDraft;
    expect(again).toMatchObject({ fromQuestionThreadId: 5, text: '[memo] edited' });
    expect(again!.openedNonce).toBeGreaterThan(first!.openedNonce);
    expect(useAppStore.getState().toasts).toEqual([]);
    // Switched to the Question tab meanwhile: pressing again brings the Comment tab back.
    useAppStore.getState().setCommentDraftMode('question');
    await click(post());
    expect(useAppStore.getState().commentDraft).toMatchObject({ fromQuestionThreadId: 5, mode: 'comment', text: '[memo] edited' });
  });

  it('keeps an unsent draft elsewhere and toasts', async () => {
    await mount(thread(), null, ON);
    useAppStore.getState().openCommentDraft('b.go', 'right', 3, { text: 'unsent' });
    await click(post());
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'b.go', text: 'unsent' });
    expect(useAppStore.getState().commentDraft?.fromQuestionThreadId).toBeUndefined();
    expect(useAppStore.getState().toasts.map((t) => t.text)).toEqual(['Finish or close the draft you are writing first']);
  });

  it('is disabled with the reason while held, while a turn runs, and with no answer', async () => {
    await mount(thread(), null, { enabled: false, held: true });
    expect(post()?.getAttribute('aria-disabled')).toBe('true');
    expect(post()?.title).toBe('The pull request has new commits. Refresh to comment.');
    await click(post());
    expect(useAppStore.getState().commentDraft).toBeNull();
    await mount(thread({ turns: [turn({ status: 'running', answer: null, answer_html: null })] }), 10, ON);
    expect(post()?.title).toBe('Wait for the answer to finish');
    await mount(thread({ id: 6, turns: [turn({ status: 'failed', answer: null, answer_html: null })] }), null, ON);
    expect(post()?.title).toBe('There is no answer to post yet');
    expect(post()?.getAttribute('aria-disabled')).toBe('true');
  });
});
