// @vitest-environment happy-dom
//
// Emoji shortcode completion in `CommentEditor` (Issue #785, docs/design.md §19): Esc closes only the
// candidates, Cmd+Enter still submits, a choice reaches the draft.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadEmojis, resetEmojisForTest } from '../../api/emojis';
import { useAppStore } from '../../store';
import { CommentEditor } from './CommentEditor';

const addComment = vi.fn<(id: number, body: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  addComment: (id: number, body: unknown) => addComment(id, body),
  getEmojis: () => Promise.resolve({ emojis: [{ emoji: '🎉', shortcodes: ['tada'] }] }),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
  apiGet: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  resetEmojisForTest();
  await loadEmojis();
  addComment.mockReset().mockResolvedValue({ id: 'P1', body: 'x', body_rendered: { segments: [] } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.getState().openCommentDraft('a.go', 'right', 3);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(CommentEditor, { sessionId: 1, position: 'L3', side: 'right', placement: 'inline', rows: [] }),
      ),
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ commentDraft: null });
});

const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;

function textarea() {
  return container.querySelector('textarea') as HTMLTextAreaElement;
}

async function type(text: string) {
  const ta = textarea();
  ta.focus();
  await act(async () => {
    nativeValue.call(ta, text);
    ta.setSelectionRange(text.length, text.length);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(key: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    textarea().dispatchEvent(e);
  });
  return e;
}

describe('CommentEditor emoji completion', () => {
  it('chooses a candidate into the draft', async () => {
    await type('well done :tad');
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
    await press('Enter');
    expect(useAppStore.getState().commentDraft?.text).toBe('well done 🎉');
    expect(addComment).not.toHaveBeenCalled();
  });

  it('Esc closes the candidates first and the editor on the next Esc', async () => {
    await type(':tad');
    await press('Escape');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(useAppStore.getState().commentDraft).not.toBeNull();
    await press('Escape');
    expect(useAppStore.getState().commentDraft).toBeNull();
  });

  it('still submits with Cmd+Enter while the candidates are open', async () => {
    await type(':tad');
    await press('Enter', { metaKey: true });
    expect(addComment).toHaveBeenCalledTimes(1);
    expect(addComment.mock.calls[0][1]).toMatchObject({ body: ':tad' });
  });
});
