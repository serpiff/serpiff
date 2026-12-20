// @vitest-environment happy-dom
//
// The Conversation panel in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the composer's
// button, placeholder and hint, the edit box's buttons and the review state read the dictionary's `ja` side.
// The English side is in `ConversationPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { ConversationPanel } from './ConversationPanel';

const getConversation = vi.fn<(id: number) => Promise<unknown>>();
const postConversationComment = vi.fn<(id: number, body: { body: string }) => Promise<unknown>>();
const updateConversationComment = vi.fn<(id: number, itemId: string, body: { body: string }) => Promise<unknown>>();
const deleteConversationComment = vi.fn<(id: number, itemId: string) => Promise<unknown>>();
const updateConversationReview = vi.fn<(id: number, itemId: string, body: { body: string }) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getConversation: (id: number) => getConversation(id),
  postConversationComment: (id: number, body: { body: string }) => postConversationComment(id, body),
  updateConversationComment: (id: number, itemId: string, body: { body: string }) =>
    updateConversationComment(id, itemId, body),
  deleteConversationComment: (id: number, itemId: string) => deleteConversationComment(id, itemId),
  updateConversationReview: (id: number, itemId: string, body: { body: string }) =>
    updateConversationReview(id, itemId, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const md = (html: string) => ({ segments: [{ type: 'html', html }] });
const author = { login: 'a', avatar_url: '' };
const other = { login: 'b', avatar_url: '' };
const description = { author, created_at: '2026-01-01T00:00:00Z', body: 'desc', body_rendered: md('<p>desc</p>') };
const base = { created_at: '2026-01-02T00:00:00Z', submitted_at: '2026-01-02T00:00:00Z' };
const items = [
  { ...base, type: 'comment', id: 'IC_mine', author, body: 'my comment', body_rendered: md('<p>my comment</p>'), mine: true },
  { ...base, type: 'comment', id: 'IC_other', author: other, body: 'their comment', body_rendered: md('<p>their comment</p>'), mine: false },
  { ...base, type: 'review', id: 'PRR_mine', state: 'commented', author, body: 'my review', body_rendered: md('<p>my review</p>'), mine: true },
];

function mountPanel(qc: QueryClient) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ConversationPanel, { sessionId: 7 })));
  });
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

beforeEach(() => {
  getConversation.mockReset().mockResolvedValue({ description, items: [] });
  postConversationComment.mockReset().mockResolvedValue({ id: 'c1' });
  updateConversationComment.mockReset();
  updateConversationReview.mockReset();
  deleteConversationComment.mockReset();
  useAppStore.setState({ language: 'ja', conversationDrafts: {}, conversationEdits: {}, conversationPostErrors: {}, conversationDeleteErrors: {} });
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});


const texts = () => [...container.querySelectorAll('button')].map((b) => b.textContent);

describe('ConversationPanel in Japanese', () => {
  it('reads the composer in Japanese', async () => {
    await mountPanel(newClient());
    expect(texts()).toContain(ja['sidebar.conversation.post']);
    expect(container.querySelector('textarea')?.getAttribute('placeholder')).toBe(ja['sidebar.conversation.placeholder']);
    expect(container.textContent).toMatch(/(⌘|Ctrl)\+Enterで送信/);
  });

  it('reads the item buttons, the review state and the edit box in Japanese', async () => {
    getConversation.mockResolvedValue({ description, items });
    await mountPanel(newClient());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.textContent).toContain(ja['common.reviewState.commented']);
    const edit = container.querySelector<HTMLButtonElement>('button[aria-label="編集"]')!;
    expect(edit).not.toBeNull();
    await act(async () => {
      edit.click();
    });
    expect(texts()).toContain(ja['common.cancel']);
    expect(texts()).toContain(ja['common.submit']);
  });
});
