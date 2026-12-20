// @vitest-environment happy-dom
//
// The cards of the diff in Japanese (Issue #854, docs/design.md §44 "差分の画面の文言"): the thread card,
// the comment editor, the Question and Suggestion cards, the Comments / Questions tabs, the annotation
// card, the hover tooltip, the suggested change and the emoji list read the dictionary's `ja` side. One
// or two checks per part: the English side is in each part's own test.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { CheckAnnotation, DeclRef, LineThread, QuestionThread, Suggestion } from '../../api/types';
import { useAppStore } from '../../store';
import { EmojiCompletionPopup } from '../EmojiCompletion/EmojiCompletionPopup';
import { SuggestedChange } from '../Markdown/SuggestedChange';
import { SearchProvider } from '../Search/SearchContext';
import { AnnotationCard } from './AnnotationCard';
import { CardTabs } from './CardTabs';
import { CommentEditor } from './CommentEditor';
import { HoverTooltip } from './HoverTooltip';
import { QuestionCard } from './QuestionCard';
import { SuggestionCard } from './SuggestionCard';
import { ThreadCard } from './ThreadCard';

const deleteThreadComment = vi.fn<(id: number, threadId: string, commentId: string) => Promise<unknown>>();
const addComment = vi.fn<(id: number, body: Record<string, unknown>) => Promise<unknown>>();
const putSuggestionState = vi.fn<(id: number, suggestionId: number, state: string) => Promise<unknown>>();
const postQuestionTurn = vi.fn<(id: number, threadId: number, body: unknown) => Promise<unknown>>();
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) =>
    path.startsWith('/api/settings')
      ? Promise.resolve({ auto_view_generated: false, suggestion_ai_heading: true, ui_language: 'ja', language: 'ja' })
      : new Promise(() => {}),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
  deleteThreadComment: (id: number, threadId: string, commentId: string) => deleteThreadComment(id, threadId, commentId),
  addComment: (id: number, body: Record<string, unknown>) => addComment(id, body),
  putSuggestionState: (id: number, suggestionId: number, state: string) => putSuggestionState(id, suggestionId, state),
  postQuestionTurn: (id: number, threadId: number, body: unknown) => postQuestionTurn(id, threadId, body),
}));
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (message: string) => confirmAction(message),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const THREAD: LineThread = {
  id: 'T1',
  path: 'a.go',
  subject: 'line',
  side: 'right',
  line: 3,
  start_line: null,
  original_line: 3,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [
    {
      id: 'C1',
      author: { login: 'me', avatar_url: '', bot: false },
      created_at: '2024-01-01T00:00:00Z',
      body: 'hello',
      body_rendered: { segments: [] },
      pending: false,
      published_at: null,
      review_id: null,
      url: 'https://github.com/o/r/pull/1#discussion_r1',
      mine: true,
    },
  ],
};

const SUGGESTION: Suggestion = {
  id: 5,
  run_id: 1,
  path: 'a.go',
  side: 'right',
  line: 12,
  start_line: null,
  body: 'Consider nil here',
  body_html: '<p>Consider nil here</p>',
  contains_link: true,
  state: 'open',
  head_sha: 'h'.repeat(40),
  merge_base_sha: 'm'.repeat(40),
  decided_at: null,
  accepted_comment_id: null,
};

const QUESTION: QuestionThread = {
  id: 5,
  path: 'a.go',
  side: 'right',
  line: 14,
  start_line: 12,
  head_sha: 'a'.repeat(40),
  merge_base_sha: 'b'.repeat(40),
  is_current: true,
  created_at: '2026-10-14T06:10:00Z',
  turns: [
    {
      id: 10,
      question: 'Why the guard?',
      answer: 'It stops a double patch.',
      answer_html: '<p>It stops a double patch.</p>',
      contains_link: true,
      model: 'opus',
      status: 'done',
      error: null,
      started_at: '2026-10-14T06:10:00Z',
      finished_at: '2026-10-14T06:10:05Z',
    },
    {
      id: 11,
      question: 'And twice?',
      answer: null,
      answer_html: null,
      contains_link: false,
      model: 'opus',
      status: 'canceled',
      error: null,
      started_at: '2026-10-14T06:11:00Z',
      finished_at: null,
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: 1 });
  deleteThreadComment.mockReset().mockResolvedValue(undefined);
  addComment.mockReset().mockResolvedValue({});
  putSuggestionState.mockReset().mockRejectedValue(new ApiError(409, 'gone', undefined, undefined, undefined, undefined, 'not_open'));
  postQuestionTurn.mockReset().mockResolvedValue({ turn_id: 11 });
  confirmAction.mockReset().mockResolvedValue(true);
  useAppStore.setState({ language: 'ja', commentDraft: null, cardTabs: {} });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', last_review_at: null, threads: [], poll_interval_secs: 0 });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  useAppStore.setState({ language: 'en', commentDraft: null });
});

const SearchProviderOf = SearchProvider as unknown as ComponentType<{ sessionId: number | undefined }>;

async function mount(node: ReturnType<typeof createElement>) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, node));
  });
}
const text = () => container.textContent ?? '';
const labels = (attr: string) => [...container.querySelectorAll(`[${attr}]`)].map((e) => e.getAttribute(attr));
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label);

describe('ThreadCard in Japanese', () => {
  const mountThread = (thread: LineThread, over: Record<string, unknown> = {}) =>
    mount(
      createElement(
        SearchProviderOf,
        { sessionId: undefined },
        createElement(ThreadCard, { sessionId: 1, thread, headMatches: true, folded: false, onToggleFold: () => {}, rows: [], ...over }),
      ),
    );

  it('words the buttons, the labels of the icons and the fold', async () => {
    await mountThread(THREAD);
    expect(button('解決にする')).toBeDefined();
    expect(button('返信')).toBeDefined();
    expect(labels('aria-label')).toEqual(expect.arrayContaining(['スレッドを畳む', '編集', '削除']));
    expect(container.querySelector('button[title="削除（公開済み）"]')).not.toBeNull();
    expect(text()).toContain('me');
  });

  it('words a resolved thread, a folded one and an outdated position', async () => {
    const resolved = { ...THREAD, resolved: true, resolved_by: 'alice' };
    await mountThread(resolved);
    expect(text()).toContain('aliceが解決');
    expect(button('未解決に戻す')).toBeDefined();
    await mountThread({ ...resolved, outdated: true, line: null, original_line: 9 }, { folded: true });
    expect(text()).toContain('以前はL9');
    expect(labels('aria-label')).toContain('スレッドを展開');
  });

  it('asks in Japanese before deleting a published comment, and words the failure', async () => {
    confirmAction.mockResolvedValue(false);
    await mountThread(THREAD);
    await act(async () => (container.querySelector('button[title="削除（公開済み）"]') as HTMLButtonElement).click());
    expect(confirmAction).toHaveBeenCalledWith('このコメントをGitHubから削除しますか？ほかの人にもすでに表示されています');
    confirmAction.mockResolvedValue(true);
    deleteThreadComment.mockRejectedValue(new Error('boom'));
    await act(async () => (container.querySelector('button[title="削除（公開済み）"]') as HTMLButtonElement).click());
    await vi.waitFor(() => expect(text()).toContain('削除できませんでした（boom）'));
  });
});

describe('CommentEditor in Japanese', () => {
  const mountEditor = (props: Record<string, unknown> = {}) =>
    mount(createElement(CommentEditor, { sessionId: 1, position: 'L3', side: 'right', placement: 'inline', rows: [], ...props }));

  it('words the placeholder, the hint and the buttons', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    await mountEditor({ showRangeHint: true });
    expect(container.querySelector('textarea')!.getAttribute('placeholder')).toBe('コメントを入力');
    expect(text()).toContain('で送信');
    expect(text()).toContain('「+」をドラッグするか行番号を選ぶと範囲を変えられます');
    expect(button('キャンセル')).toBeDefined();
    expect(button('送信')).toBeDefined();
  });

  it('words the tabs and Ask, and what a held head says', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    await mountEditor({ modes: { comment: false, question: true, held: true } });
    expect(labels('aria-label')).toContain('下書きの種類');
    expect(text()).toContain('Pull Requestに新しいコミットがあります。更新するとコメントできます。✦ Questionに切り替えて');
    expect(text()).toContain('コメント');
    expect(text()).toContain('✦ Question');
    await act(async () => {
      useAppStore.getState().setCommentDraftMode('question');
    });
    expect(button('質問する')).toBeDefined();
    expect(container.querySelector('textarea')!.getAttribute('placeholder')).toBe('これらの行についてClaudeに質問');
  });

  it('words a held new file draft and a 409 on a new comment (#1417)', async () => {
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('text');
    await mountEditor({ position: 'ファイル', bare: true, modes: { comment: false, question: false, held: true } });
    expect(text()).toContain('更新するとコメントできます。コメントしないときはこの下書きを閉じてください');
    await act(async () => {
      useAppStore.getState().closeCommentDraft();
    });
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('text');
    addComment.mockRejectedValue(new ApiError(409, 'moved'));
    await mountEditor({ bare: true });
    await act(async () => (container.querySelector('button[data-variant="primary"]') as HTMLButtonElement).click());
    await vi.waitFor(() => expect(text()).toContain('Pull Requestに新しいコミットがあります。更新するとコメントできます'));
    expect(text()).not.toContain('moved');
  });

  it('words a file draft that cannot be sent, and the failure of a send', async () => {
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('text');
    await mountEditor({ position: 'ファイル', bare: true, modes: { comment: false, question: false, held: false } });
    expect(text()).toContain('いまはコメントを付けられません。この下書きを閉じてください');
    await act(async () => {
      useAppStore.getState().closeCommentDraft();
    });
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('text');
    addComment.mockRejectedValue(new Error('offline'));
    await mountEditor({ bare: true });
    await act(async () => (container.querySelector('button[data-variant="primary"]') as HTMLButtonElement).click());
    await vi.waitFor(() => expect(text()).toContain('送信できませんでした（offline）'));
  });
});

describe('QuestionCard in Japanese', () => {
  it('words the heading, the buttons, the turns and the follow-up box', async () => {
    await mount(createElement(QuestionCard, { sessionId: 7, thread: QUESTION }));
    expect(text()).toContain('✦ Question · R12-R14');
    expect(text()).toContain('リンクあり');
    expect(text()).toContain('キャンセルしました');
    expect(button('削除…')).toBeDefined();
    expect(labels('aria-label')).toEqual(expect.arrayContaining(['質問を削除', 'スレッド全体をコピー', 'この質問と回答をコピー', '追加の質問']));
    expect(container.querySelector('textarea')!.getAttribute('placeholder')).toBe('追加で質問');
    expect(text()).toContain('で質問');
    expect(button('質問する')).toBeDefined();
  });

  it('asks in Japanese before deleting, and words a failed follow-up', async () => {
    await mount(createElement(QuestionCard, { sessionId: 7, thread: QUESTION }));
    confirmAction.mockResolvedValue(false);
    await act(async () => button('削除…')!.click());
    expect(confirmAction).toHaveBeenCalledWith('この質問と回答を削除しますか？この操作は取り消せません');
    useAppStore.getState().setFollowUpDraft(5, 'again?');
    postQuestionTurn.mockRejectedValue(new ApiError(409, 'x', undefined, undefined, undefined, undefined, 'head_moved'));
    await mount(createElement(QuestionCard, { sessionId: 7, thread: QUESTION }));
    await act(async () => button('質問する')!.click());
    await vi.waitFor(() => expect(text()).toContain('差分が新しいコミットに進みました。更新して読み直してから質問してください'));
  });
});

describe('SuggestionCard in Japanese', () => {
  it('words the label, the actions, the edit box and the AI heading note', async () => {
    await mount(createElement(SuggestionCard, { sessionId: 7, suggestion: SUGGESTION, canAccept: true }));
    expect(text()).toContain('✦ Claude');
    expect(text()).toContain('リンクあり');
    expect(button('採用')).toBeDefined();
    expect(button('却下')).toBeDefined();
    await act(async () => button('編集')!.click());
    await vi.waitFor(() => expect(text()).toContain('採用するとAIの見出しが追加されます'));
    expect(text()).toContain('で採用');
    expect(button('キャンセル')).toBeDefined();
  });

  it('words the failure of Deny by its code', async () => {
    await mount(createElement(SuggestionCard, { sessionId: 7, suggestion: SUGGESTION, canAccept: false }));
    await act(async () => button('却下')!.click());
    await vi.waitFor(() => expect(text()).toContain('この提案はその間に却下または採用されています'));
  });
});

describe('CardTabs and AnnotationCard in Japanese', () => {
  it('words the tabs', async () => {
    await mount(
      createElement(CardTabs, {
        tabKey: 'k',
        commentCount: 2,
        questionCount: 1,
        comments: createElement('div', null, 'c'),
        questions: createElement('div', null, 'q'),
      }),
    );
    expect(labels('aria-label')).toContain('コメントとQuestions');
    expect(text()).toContain('コメント2');
    expect(text()).toContain('✦ Questions1');
  });

  it('words the level, the label and Details', async () => {
    const annotation: CheckAnnotation = {
      check_run_id: 1,
      check_name: 'lint',
      path: 'a.go',
      start_line: 3,
      end_line: 3,
      start_column: null,
      end_column: null,
      level: 'warning',
      title: '',
      message: 'x is unused',
      raw_details: 'more',
    };
    await mount(createElement(AnnotationCard, { annotation }));
    expect(container.querySelector('[role="note"]')!.getAttribute('aria-label')).toBe('lintの警告のアノテーション');
    expect(text()).toContain('警告');
    expect(container.querySelector('summary')!.textContent).toBe('詳細');
  });
});

describe('HoverTooltip, SuggestedChange and the emoji list in Japanese', () => {
  const decl = (over: Partial<DeclRef>): DeclRef =>
    ({ path: 'src/a.ts', key: 'k', name: 'a', kind: 'func', start_line: 4, end_line: 9, in_repo: true, ...over }) as DeclRef;

  it('words an external location and the way to peek', async () => {
    const hover = (target: DeclRef, targets?: DeclRef[]) =>
      createElement(HoverTooltip, { signature: null, doc: null, target, targets, language: 'typescript', thisDecl: null, point: { x: 1, y: 1 }, theme: 'light' });
    await mount(hover(decl({ in_repo: false })));
    expect(document.body.textContent).toContain('外部');
    await mount(hover(decl({}), [decl({ key: 'a' }), decl({ key: 'b' })]));
    expect(document.body.textContent).toContain('定義2件');
    expect(document.body.textContent).toContain('クリックでピーク');
  });

  it('words the suggested change when the original lines are gone', async () => {
    await mount(createElement(SuggestedChange, { text: 'new', startLine: 2, endLine: 2, suggestion: { lang: 'ts', original: null, outdated: true }, theme: 'light' }));
    expect(text()).toContain('提案された変更');
    expect(text()).toContain('元の行を取得できません（コメントが古いため）');
  });

  it('words the label of the emoji list', async () => {
    const textarea = document.createElement('textarea');
    container.appendChild(textarea);
    await mount(
      createElement(EmojiCompletionPopup, {
        textareaRef: { current: textarea },
        anchor: 0,
        value: ':sm',
        listboxId: 'l',
        optionId: (i: number) => `o${i}`,
        candidates: [{ shortcode: 'smile', emoji: '😄' }],
        active: 0,
        onSelect: () => {},
      }),
    );
    expect(document.querySelector('[role="listbox"]')!.getAttribute('aria-label')).toBe('絵文字');
  });
});
