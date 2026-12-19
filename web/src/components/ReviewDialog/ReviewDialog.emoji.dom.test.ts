// @vitest-environment happy-dom
//
// Emoji shortcode completion in the review body (Issue #785, docs/design.md §19): the dialog's own
// document-level Esc handler leaves the Esc to the candidates.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetEmojisForTest } from '../../api/emojis';
import type { SessionInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { ReviewDialog } from './ReviewDialog';

const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) } as SessionInfo;
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getEmojis: () => Promise.resolve({ emojis: [{ emoji: '🎉', shortcodes: ['tada'] }] }),
  getThreads: async () => ({ head_sha: PR.head_sha, threads: [], poll_interval_secs: 0 }),
  apiGet: async (path: string) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return [];
    if (path === '/api/sessions/7/review') {
      return { head_sha: PR.head_sha, head_matches: true, author: 'a', viewer: 'v', own_pull_request: false, pending: null };
    }
    throw new Error(`unexpected ${path}`);
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  // Nothing preloaded, and the dialog starts closed (it renders nothing then): the dictionary is fetched
  // by the textarea that appears when it opens.
  resetEmojisForTest();
  useAppStore.setState({ selectedSessionId: 7, reviewOpen: false, reviewDrafts: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(ReviewDialog),
      ),
    );
  });
  await settle();
  await act(async () => {
    useAppStore.setState({ reviewOpen: true });
  });
  await settle();
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ reviewOpen: false });
});

const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;

async function press(ta: HTMLTextAreaElement, key: string) {
  await act(async () => {
    ta.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

describe('ReviewDialog emoji completion', () => {
  it('closes only the candidates on Esc, then the dialog on the next Esc', async () => {
    const ta = document.querySelector('textarea') as HTMLTextAreaElement;
    ta.focus();
    await act(async () => {
      nativeValue.call(ta, 'ship it :tad');
      ta.setSelectionRange(13, 13);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);

    await press(ta, 'Escape');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(useAppStore.getState().reviewOpen).toBe(true);

    await press(ta, 'Escape');
    expect(useAppStore.getState().reviewOpen).toBe(false);
    expect(useAppStore.getState().reviewDrafts[7]).toBe('ship it :tad');
  });

  it('takes Enter for a choice instead of a newline', async () => {
    const ta = document.querySelector('textarea') as HTMLTextAreaElement;
    ta.focus();
    await act(async () => {
      nativeValue.call(ta, ':tad');
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    await press(ta, 'Enter');
    expect(useAppStore.getState().reviewDrafts[7]).toBe('🎉');
  });
});

describe('ReviewDialog emoji completion and Tab (docs/design.md §48)', () => {
  it('leaves Tab to the candidates (it picks one), and goes round the dialog without them', async () => {
    const ta = document.querySelector('textarea') as HTMLTextAreaElement;
    ta.focus();
    await act(async () => {
      nativeValue.call(ta, ':tad');
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
    // The focus must not move at all (the dialog's own Tab would move it, and the pick could move it back).
    const moved: Element[] = [];
    const watch = (e: Event) => void moved.push(e.target as Element);
    document.addEventListener('focusin', watch);
    await press(ta, 'Tab');
    document.removeEventListener('focusin', watch);
    expect(moved.filter((el) => el !== ta)).toEqual([]);
    expect(useAppStore.getState().reviewDrafts[7]).toBe('🎉');
    expect(document.activeElement).toBe(ta);
    // No candidates now: Tab moves the focus on, away from the textarea.
    await press(ta, 'Tab');
    expect(document.activeElement).not.toBe(ta);
    expect(document.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
  });
});
