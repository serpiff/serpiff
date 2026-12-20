// @vitest-environment happy-dom
//
// Emoji shortcode completion in the input boxes not covered by their own files (Issue #785,
// docs/design.md §19): the suggestion edit box, the follow-up question box, the Conversation composer and
// the Conversation item editor each show candidates for `:tad` and take Enter as a choice.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetEmojisForTest } from '../../api/emojis';
import { keys } from '../../api/queries';
import type { QuestionThread, Suggestion } from '../../api/types';
import { useAppStore } from '../../store';
import { QuestionCard } from '../DiffView/QuestionCard';
import { SuggestionCard } from '../DiffView/SuggestionCard';
import { ConversationPanel } from '../Sidebar/ConversationPanel';

const md = (html: string) => ({ segments: [{ type: 'html', html }] });
const author = { login: 'a', avatar_url: '' };
const description = { author, created_at: '2026-01-01T00:00:00Z', body: 'desc', body_rendered: md('<p>desc</p>') };
const mine = {
  type: 'comment',
  id: 'IC_mine',
  author,
  created_at: '2026-01-02T00:00:00Z',
  submitted_at: '2026-01-02T00:00:00Z',
  body: 'my comment',
  body_rendered: md('<p>my comment</p>'),
  mine: true,
};

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getEmojis: () => Promise.resolve({ emojis: [{ emoji: '🎉', shortcodes: ['tada'] }] }),
  getConversation: () => Promise.resolve({ description, items: [mine] }),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
  getThreads: () => Promise.resolve({ head_sha: 'a'.repeat(40), last_review_at: null, threads: [], poll_interval_secs: 0 }),
  apiGet: (path: string) =>
    Promise.resolve(
      path.endsWith('/files') ? [] : { auto_view_generated: false, suggestion_ai_heading: false, ui_language: 'en', language: 'en' },
    ),
}));
// The review cards' thread jump (Issue #1019) reads the session, which this stub does not model.
vi.mock('../../lib/useJumpToThread', () => ({ useJumpToThread: () => () => Promise.resolve() }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  resetEmojisForTest();
  useAppStore.setState({ conversationDrafts: {}, conversationEdits: {}, conversationPostErrors: {}, conversationDeleteErrors: {}, followUpDrafts: {}, commentDraft: null, toasts: [] });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(node: ReturnType<typeof createElement>) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, node));
  });
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;

/** Types `:tad`, waits for the dictionary, takes the candidate with Enter, returns the textarea's text. */
async function completeWithEnter(ta: HTMLTextAreaElement): Promise<string> {
  ta.focus();
  await act(async () => {
    nativeValue.call(ta, 'nice :tad');
    ta.setSelectionRange(9, 9);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(async () => {
    ta.dispatchEvent(e);
  });
  expect(e.defaultPrevented).toBe(true);
  return ta.value;
}

describe('input boxes', () => {
  it('SuggestionCard edit box', async () => {
    const suggestion: Suggestion = {
      id: 5, run_id: 1, path: 'a.go', side: 'right', line: 12, start_line: null, body: 'Consider nil',
      body_html: '<p>Consider nil</p>', contains_link: false, state: 'open', head_sha: 'h'.repeat(40),
      merge_base_sha: 'm'.repeat(40), decided_at: null, accepted_comment_id: null,
    };
    await render(createElement(SuggestionCard, { sessionId: 7, suggestion, canAccept: true }));
    const edit = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Edit')!;
    await act(async () => {
      edit.click();
    });
    expect(await completeWithEnter(container.querySelector('textarea')!)).toBe('nice 🎉');
  });

  it('QuestionCard follow-up box', async () => {
    const thread: QuestionThread = {
      id: 5, path: 'a.go', side: 'right', line: 14, start_line: 12, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40),
      is_current: true, created_at: '2026-10-14T06:10:00Z',
      turns: [{
        id: 10, question: 'Why?', answer: 'Because.', answer_html: '<p>Because.</p>', contains_link: false, model: 'opus',
        status: 'done', error: null, started_at: '2026-10-14T06:10:00Z', finished_at: '2026-10-14T06:10:05Z',
      }],
    };
    qc.setQueryData(keys.questions(7), { running_turn_id: null, threads: [thread] });
    await render(createElement(QuestionCard, { sessionId: 7, thread }));
    expect(await completeWithEnter(container.querySelector('textarea')!)).toBe('nice 🎉');
    expect(useAppStore.getState().followUpDrafts[5]).toBe('nice 🎉');
  });

  it('Conversation composer', async () => {
    await render(createElement(ConversationPanel, { sessionId: 7 }));
    await settle();
    expect(await completeWithEnter(container.querySelector('textarea')!)).toBe('nice 🎉');
    expect(useAppStore.getState().conversationDrafts[7]).toBe('nice 🎉');
  });

  it('Conversation item editor', async () => {
    await render(createElement(ConversationPanel, { sessionId: 7 }));
    await settle();
    await act(async () => {
      useAppStore.getState().openConversationEdit(7, 'comment', 'IC_mine', 'my comment');
    });
    const textareas = [...container.querySelectorAll('textarea')];
    // The composer is below the edit box; the edit box is the one holding the item's body.
    const editor = textareas.find((t) => t.value === 'my comment')!;
    expect(await completeWithEnter(editor)).toBe('nice 🎉');
    expect(useAppStore.getState().conversationEdits[7]?.text).toBe('nice 🎉');
  });
});
