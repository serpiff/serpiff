// @vitest-environment happy-dom
//
// `ReviewRequestsDialog` and `ReviewRequestsChip` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言"):
// the wording, and that the held-Enter guard on Dismiss / Restore still works once their `aria-label`s are
// translated (it looks for `data-row-toggle`, not for an English label).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { ReviewRequestEntry, ReviewRequestsResponse } from '../../api/types';
import { useAppStore } from '../../store';
import { ReviewRequestsChip } from './ReviewRequestsChip';
import { ReviewRequestsDialog } from './ReviewRequestsDialog';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: () => Promise.resolve([]),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function entry(number: number, flags: { dismissed?: boolean; session_id?: number | null } = {}): ReviewRequestEntry {
  return {
    repo_id: 1,
    owner: 'noi',
    name: 'a',
    number,
    title: `PR ${number}`,
    draft: false,
    updated_at: '2026-10-06T00:00:00Z',
    author: null,
    session_id: flags.session_id ?? null,
    requested_at: '2026-10-05T00:00:00Z',
    new: false,
    dismissed: flags.dismissed ?? false,
  };
}

const DATA: ReviewRequestsResponse = { items: [entry(5), entry(4, { dismissed: true }), entry(3, { session_id: 7 })], total: 3 };

let container: HTMLDivElement;
let root: Root;
const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;

function render(node: () => ReturnType<typeof createElement>) {
  const client = new QueryClient();
  client.setQueryData(keys.reviewRequests(), DATA);
  client.setQueryData(keys.repos(), [{ id: 1, owner: 'noi', name: 'a', created_at: '2026-01-01T00:00:00Z', path: '/dev/a', display_path: '~/dev/a' }]);
  client.setQueryData(keys.sessions(), []);
  client.setQueryData(keys.repoSettings(1), { viewed_patterns: '', viewed_patterns_auto: false, viewed_patterns_confirm: true, max_managed_worktrees: null, auto_review_sessions: false, auto_review_sessions_since: null });
  act(() => root.render(createElement(QueryClientProvider, { client }, node())));
}

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

describe('ReviewRequestsDialog in Japanese', () => {
  it('words the heading, the row buttons and the folded group', () => {
    render(() => createElement(ReviewRequestsDialog, { data: DATA, errorMessage: null, onClose: vi.fn(), onOpenSession: vi.fn() }));
    expect(q('h2')!.textContent).toBe('レビュー依頼（2）');
    expect(q('button[aria-label="Pull Request #5のセッションを作成する"]')).not.toBeNull();
    expect(q('button[aria-label="Pull Request #3のセッションを開く"]')).not.toBeNull();
    expect(q('button[aria-label="Pull Request #5を非表示にする"]')).not.toBeNull();
    expect(container.textContent).toContain('非表示にしたもの（1）');
  });

  it('words the automatic-session section', () => {
    render(() => createElement(ReviewRequestsDialog, { data: DATA, errorMessage: null, onClose: vi.fn(), onOpenSession: vi.fn() }));
    expect(container.textContent).toContain('自分にレビューが依頼されたらセッションを作る');
    expect(container.textContent).toContain('noi/a');
    expect(container.textContent).toContain('forkからのPRはセッションだけ作ります');
  });

  it('still ignores key repeat on Dismiss (found by data-row-toggle, not by an English label)', () => {
    render(() => createElement(ReviewRequestsDialog, { data: DATA, errorMessage: null, onClose: vi.fn(), onOpenSession: vi.fn() }));
    const dismiss = q('button[aria-label="Pull Request #5を非表示にする"]')!;
    expect(dismiss.hasAttribute('data-row-toggle')).toBe(true);
    const press = (repeat: boolean) => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true });
      dismiss.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(press(true)).toBe(true);
    expect(press(false)).toBe(false);
  });

  it('words the loading and the error states', () => {
    render(() => createElement(ReviewRequestsDialog, { data: undefined, errorMessage: null, onClose: vi.fn(), onOpenSession: vi.fn() }));
    expect(q('h2')!.textContent).toBe('レビュー依頼');
    expect(container.textContent).toContain('レビュー依頼を読み込んでいます…');
    render(() => createElement(ReviewRequestsDialog, { data: undefined, errorMessage: 'boom', onClose: vi.fn(), onOpenSession: vi.fn() }));
    expect(container.textContent).toContain('レビュー依頼を読み込めませんでした（boom）');
  });
});

describe('ReviewRequestsChip in Japanese', () => {
  it('words the label with and without new rows', () => {
    render(() => createElement(ReviewRequestsChip, { count: 3, newCount: 2, open: false, onClick: vi.fn() }));
    expect(q('button')!.getAttribute('aria-label')).toBe('レビュー依頼3件（新着2件）');
    render(() => createElement(ReviewRequestsChip, { count: 0, open: false, onClick: vi.fn() }));
    expect(q('button')!.getAttribute('aria-label')).toBe('レビュー依頼はありません');
  });
});
