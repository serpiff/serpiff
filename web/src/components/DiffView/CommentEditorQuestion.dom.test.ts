// @vitest-environment happy-dom
//
// `CommentEditor`'s Question tab (Issue #774, docs/design.md §41 "表示
// （web）"): the `Comment` / `✦ Question` tabs of a NEW draft only, the text
// kept across the tabs, `Ask` + the model picker, Question alone where
// comments aren't allowed, a range across hunks not sent, and the draft
// closing once the question is accepted. Raw `createRoot` like
// `CommentEditor.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { AskQuestionBody, DiffRow, QuestionsResponse } from '../../api/types';
import { forgetQuestionModel, QUESTION_MODEL_KEY } from '../../lib/questionPrefs';
import type { CommentModes } from '../../lib/questions';
import { cardTabKey } from '../../lib/questions';
import { useAppStore } from '../../store';
import { resetPendingRefocusForTest } from '../../lib/editorRefocus';
import { CommentEditor } from './CommentEditor';

const HEAD = 'a'.repeat(40);
const postQuestion = vi.fn<(id: number, body: AskQuestionBody) => Promise<unknown>>();
const addComment = vi.fn<(id: number, body: unknown) => Promise<unknown>>();
const getQuestions = vi.fn<(id: number) => Promise<QuestionsResponse>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  postQuestion: (id: number, body: AskQuestionBody) => postQuestion(id, body),
  addComment: (id: number, body: unknown) => addComment(id, body),
  getQuestions: (id: number) => getQuestions(id),
  // The session is seeded in the cache; a refetch (after an invalidation) must not reach the network.
  apiGet: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ctx = (n: number): DiffRow => ({ left: { number: n, text: 'c' }, right: { number: n, text: 'c' }, kind: 'context' });
const add = (n: number): DiffRow => ({ left: null, right: { number: n, text: 'a' }, kind: 'added' });
/** Two hunks: rows 0-5 around the change at row 2, a gap, rows 14-17 around the one at row 17. */
const ROWS: DiffRow[] = [
  ctx(1),
  ctx(2),
  add(3),
  ctx(4),
  ctx(5),
  ctx(6),
  ...Array.from({ length: 8 }, (_, i) => ctx(7 + i)),
  ctx(15),
  ctx(16),
  ctx(17),
  add(18),
];

const BOTH: CommentModes = { comment: true, question: true, held: false };

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1 });
  postQuestion.mockReset().mockResolvedValue({ thread_id: 1, turn_id: 1 });
  addComment.mockReset().mockResolvedValue({});
  getQuestions.mockReset().mockResolvedValue({ running_turn_id: null, threads: [] });
  try {
    localStorage.clear();
  } catch {
    // happy-dom without storage
  }
  forgetQuestionModel();
  qc = new QueryClient();
  qc.setQueryData(keys.session(1), { head_sha: HEAD });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  resetPendingRefocusForTest();
  container.remove();
  useAppStore.setState({ commentDraft: null, selectedSessionId: 1 });
});

async function mount(props: Partial<Parameters<typeof CommentEditor>[0]> = {}) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(CommentEditor, {
          sessionId: 1,
          position: 'L3',
          side: 'right',
          placement: 'inline',
          rows: ROWS,
          modes: BOTH,
          ...props,
        }),
      ),
    );
  });
}

function tab(name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent === name);
}
function primary() {
  return container.querySelector('button[data-variant="primary"]') as HTMLButtonElement;
}
function textarea() {
  return container.querySelector('textarea') as HTMLTextAreaElement;
}
function modelSelect() {
  return container.querySelector('select') as HTMLSelectElement | null;
}

describe('the tabs of a new draft', () => {
  it('shows Comment and ✦ Question, the Comment one first and selected', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    await mount();
    expect(tab('Comment')?.getAttribute('aria-selected')).toBe('true');
    expect(tab('✦ Question')?.getAttribute('aria-selected')).toBe('false');
    expect(primary().textContent).toBe('Submit');
    expect(modelSelect()).toBeNull();
  });

  it('switches to Ask with a model picker, and keeps the text both ways', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why this?' });
    await mount();
    await act(async () => {
      tab('✦ Question')?.click();
    });
    expect(useAppStore.getState().commentDraft?.mode).toBe('question');
    expect(primary().textContent).toBe('Ask');
    expect(textarea().value).toBe('why this?');
    expect(modelSelect()?.value).toBe('opus');
    expect(container.textContent).toContain('to ask');
    await act(async () => {
      tab('Comment')?.click();
    });
    expect(primary().textContent).toBe('Submit');
    expect(textarea().value).toBe('why this?');
    expect(modelSelect()).toBeNull();
  });

  it('has no tabs without modes, for a reply or for an edit', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'x' });
    await mount({ modes: undefined });
    expect(tab('✦ Question')).toBeUndefined();

    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 3);
    await mount({ bare: true, position: undefined });
    expect(tab('✦ Question')).toBeUndefined();

    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { commentId: 'P1', text: 'edit' });
    await mount({ bare: true });
    expect(tab('✦ Question')).toBeUndefined();
    expect(primary().textContent).toBe('Submit');
  });

  it('has no tabs where only comments are possible (the file takes no question)', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    await mount({ modes: { ...BOTH, question: false } });
    expect(tab('✦ Question')).toBeUndefined();
    expect(primary().textContent).toBe('Submit');
  });

  it('shows Question alone, as a label rather than a lone tab, for a draft opened where comments are not allowed', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why?', mode: 'question' });
    await mount({ modes: { ...BOTH, comment: false } });
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('button[role="tab"]')).toBeNull();
    expect(container.textContent).toContain('✦ Question');
    expect(primary().textContent).toBe('Ask');
    expect(primary().disabled).toBe(false);
  });

  it('keeps a stored comment draft a comment when comments become unavailable, with the reason (not sent as a question)', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'a comment I wrote', mode: 'comment' });
    await mount({ modes: { ...BOTH, comment: false } });
    expect(useAppStore.getState().commentDraft?.mode).toBe('comment');
    expect(tab('Comment')?.getAttribute('aria-selected')).toBe('true');
    expect(tab('Comment')?.getAttribute('aria-disabled')).toBe('true');
    expect(tab('Comment')?.disabled).toBe(false);
    expect(primary().textContent).toBe('Submit');
    expect(primary().disabled).toBe(true);
    expect(container.textContent).toContain('Comments are unavailable right now');
    await act(async () => {
      primary().click();
    });
    expect(postQuestion).not.toHaveBeenCalled();
    expect(addComment).not.toHaveBeenCalled();
    // Switching to Question is the reader's call, and keeps the text.
    await act(async () => {
      tab('✦ Question')?.click();
    });
    expect(primary().textContent).toBe('Ask');
    expect(textarea().value).toBe('a comment I wrote');
  });

  it('moves with the arrow keys, and when the disabled Comment tab goes the focus lands in the textarea (the nonce refocuses it)', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'a comment I wrote', mode: 'comment' });
    await mount({ modes: { ...BOTH, comment: false } });
    expect([...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((b) => b.tabIndex)).toEqual([0, -1]);
    const comment = tab('Comment')!;
    comment.focus();
    await act(async () => {
      comment.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().commentDraft?.mode).toBe('question');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(document.activeElement).toBe(textarea());
  });

  it('switches Comment and Question with ←/→ and keeps the Tab stop on the chosen one', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'x' });
    await mount();
    const key = (el: Element, k: string) =>
      act(async () => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      });
    tab('Comment')!.focus();
    await key(tab('Comment')!, 'ArrowRight');
    expect(tab('✦ Question')?.getAttribute('aria-selected')).toBe('true');
    // Choosing a mode refocuses the textarea (the store bumps `openedNonce`, as it always did).
    expect(document.activeElement).toBe(textarea());
    expect([...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((b) => b.tabIndex)).toEqual([-1, 0]);
    tab('✦ Question')!.focus();
    await key(tab('✦ Question')!, 'ArrowLeft');
    expect(tab('Comment')?.getAttribute('aria-selected')).toBe('true');
    expect(textarea().value).toBe('x');
  });

  it('keeps a comment draft submittable when there is no Question tab at all (modes without question)', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'plain comment', mode: 'comment' });
    await mount({ modes: { comment: false, question: false, held: false } });
    expect(tab('✦ Question')).toBeUndefined();
    expect(container.textContent).not.toContain('Comments are unavailable');
    expect(primary().textContent).toBe('Submit');
    expect(primary().disabled).toBe(false);
  });

  it('labels the tab list', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    await mount();
    expect(container.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe('Draft type');
  });
});

describe('Ask', () => {
  it('posts the question with the head, the range and the chosen model, then closes the draft', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 5, { startLine: 3, text: 'what changed?', mode: 'question' });
    await mount();
    await act(async () => {
      const select = modelSelect()!;
      select.value = 'sonnet';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(localStorage.getItem(QUESTION_MODEL_KEY)).toBe('sonnet');
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() =>
      expect(postQuestion).toHaveBeenCalledWith(1, {
        path: 'a.go',
        side: 'right',
        line: 5,
        start_line: 3,
        head_sha: HEAD,
        question: 'what changed?',
        model: 'sonnet',
      }),
    );
    expect(addComment).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(useAppStore.getState().commentDraft).toBeNull());
  });

  it('does not choose a tab when the head moved while the question was on its way', async () => {
    useAppStore.setState({ cardTabs: {} });
    postQuestion.mockImplementation(async () => {
      qc.setQueryData(keys.session(1), { ...qc.getQueryData<object>(keys.session(1)), head_sha: 'c'.repeat(40) });
      return { thread_id: 1, turn_id: 1 };
    });
    useAppStore.getState().openCommentDraft('a.go', 'right', 5, { text: 'what changed?', mode: 'question' });
    // Opening the draft selected its tab; the send itself must choose nothing.
    useAppStore.setState({ cardTabs: {} });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(postQuestion).toHaveBeenCalled());
    await vi.waitFor(() => expect(useAppStore.getState().commentDraft).toBeNull());
    expect(useAppStore.getState().cardTabs).toEqual({});
  });

  it('switches the line\'s tabs back to Comments once a comment is sent', async () => {
    useAppStore.setState({ cardTabs: {} });
    useAppStore.getState().setCardTab(cardTabKey('a.go', 'right', 5), 'question');
    useAppStore.getState().openCommentDraft('a.go', 'right', 5, { text: 'a note', mode: 'comment' });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(addComment).toHaveBeenCalled());
    await vi.waitFor(() => expect(useAppStore.getState().cardTabs[cardTabKey('a.go', 'right', 5)]?.tab).toBe('comment'));
  });

  it('switches the line\'s tabs to Questions once the question is accepted', async () => {
    useAppStore.setState({ cardTabs: {} });
    useAppStore.getState().openCommentDraft('a.go', 'right', 5, { text: 'what changed?', mode: 'question' });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(useAppStore.getState().cardTabs[cardTabKey('a.go', 'right', 5)]?.tab).toBe('question'));
  });

  it("sends the head of the diff the line numbers belong to, not the session's, when they differ", async () => {
    const FILE_HEAD = 'f'.repeat(40);
    qc.setQueryData(keys.fileDiff(1, 'a.go'), { rows: [], head_sha: FILE_HEAD });
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why?', mode: 'question' });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(postQuestion).toHaveBeenCalled());
    expect(postQuestion.mock.calls[0][1].head_sha).toBe(FILE_HEAD);
    expect(FILE_HEAD).not.toBe(HEAD);
  });

  it('starts from the model chosen last time', async () => {
    localStorage.setItem(QUESTION_MODEL_KEY, 'sonnet');
    forgetQuestionModel();
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { mode: 'question' });
    await mount();
    expect(modelSelect()?.value).toBe('sonnet');
  });

  it('is disabled while the question is empty, and sends nothing on ⌘↵ then', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { mode: 'question' });
    await mount();
    expect(primary().disabled).toBe(true);
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(postQuestion).not.toHaveBeenCalled();
  });

  it('refuses a range across hunks and says why, but a single line is fine', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 18, { startLine: 3, text: 'across?', mode: 'question' });
    await mount();
    expect(primary().disabled).toBe(true);
    expect(container.textContent).toContain('cannot span separate hunks');
    // The same range is still a fine comment.
    await act(async () => {
      tab('Comment')?.click();
    });
    expect(primary().disabled).toBe(false);
    expect(container.textContent).not.toContain('cannot span separate hunks');
  });

  it('refuses a question over 8 KiB', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'x'.repeat(8 * 1024 + 1), mode: 'question' });
    await mount();
    expect(primary().disabled).toBe(true);
    expect(container.textContent).toContain('over 8 KiB');
  });

  it('shows head_moved as an instruction and keeps the draft', async () => {
    postQuestion.mockRejectedValue(new ApiError(409, 'moved', undefined, undefined, undefined, undefined, 'head_moved'));
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why?', mode: 'question' });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain('moved to a newer commit'));
    expect(useAppStore.getState().commentDraft?.text).toBe('why?');
  });

  it('is disabled with the reason while another question of the session is being answered', async () => {
    getQuestions.mockResolvedValue({ running_turn_id: 5, threads: [] });
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why?', mode: 'question' });
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(primary().disabled).toBe(true);
    expect(container.textContent).toContain('A question is already being answered — wait for it to finish.');
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(postQuestion).not.toHaveBeenCalled();
    // The same text is still a fine comment.
    await act(async () => {
      tab('Comment')?.click();
    });
    expect(primary().disabled).toBe(false);
  });

  it('reads the session, files and diffs again on head_moved (like a Viewed mark)', async () => {
    postQuestion.mockRejectedValue(new ApiError(409, 'moved', undefined, undefined, undefined, undefined, 'head_moved'));
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why?', mode: 'question' });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain('moved to a newer commit'));
    const keysInvalidated = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    for (const k of [keys.session(1), keys.files(1), keys.fileDiff(1, 'a.go'), keys.allDiffs(1)]) {
      expect(keysInvalidated).toContain(JSON.stringify(k));
    }
  });

  it('never sends an empty head: with no session loaded it sends nothing and says so', async () => {
    qc.removeQueries({ queryKey: keys.session(1) });
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why?', mode: 'question' });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain('session is not loaded'));
    expect(postQuestion).not.toHaveBeenCalled();
  });

  it('shows already_running as "wait"', async () => {
    postQuestion.mockRejectedValue(new ApiError(409, 'busy', undefined, undefined, undefined, undefined, 'already_running'));
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'why?', mode: 'question' });
    await mount();
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain('already being answered'));
  });

  it('does not offer "Suggest change" on the Question tab', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    await mount();
    expect(container.querySelector('button[aria-label="Suggest change"]')).not.toBeNull();
    await act(async () => {
      tab('✦ Question')?.click();
    });
    expect(container.querySelector('button[aria-label="Suggest change"]')).toBeNull();
  });
});

describe('focus across a remount (Issue #1007)', () => {
  it('goes back to the textarea, caret included, when the editor moves to another parent in one commit', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'hello' });
    const el = (tag: string) =>
      createElement(tag, { key: tag }, createElement(CommentEditor, { sessionId: 1, position: 'L3', side: 'right', placement: 'inline', rows: ROWS, modes: BOTH, bare: true }));
    const render = (tag: string) =>
      act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, el(tag)));
      });
    await render('div');
    const ta = container.querySelector('textarea')!;
    ta.focus();
    ta.setSelectionRange(2, 3);
    await render('section');
    const moved = container.querySelector('textarea')!;
    expect(moved).not.toBe(ta);
    expect(document.activeElement).toBe(moved);
    expect([moved.selectionStart, moved.selectionEnd]).toEqual([2, 3]);
  });

  it('does not take the focus when it was not in the textarea', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'hello' });
    const el = (tag: string) =>
      createElement(tag, { key: tag }, createElement(CommentEditor, { sessionId: 1, position: 'L3', side: 'right', placement: 'inline', rows: ROWS, modes: BOTH, bare: true }));
    await act(async () => root.render(createElement(QueryClientProvider, { client: qc }, el('div'))));
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => root.render(createElement(QueryClientProvider, { client: qc }, el('section'))));
    expect(document.activeElement).not.toBe(container.querySelector('textarea'));
  });
});
