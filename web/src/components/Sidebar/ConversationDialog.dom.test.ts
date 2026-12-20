// @vitest-environment happy-dom
//
// The Conversation pop-out's Escape (docs/design.md §48 「ポップアウトの Escape」): it closes on its own
// Escape, and yields it to an aria-modal Dialog above it (one the store's flags do not list, as
// Request reviewers is), including an Escape during IME composition, which the Dialog lets through.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { SessionInfo } from '../../api/types';
import { DevelopScopeProvider } from '../../lib/developScope';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { ConversationDialog } from './ConversationDialog';

vi.mock('./ConversationPanel', () => ({ ConversationPanel: () => createElement('div', null, 'panel') }));
const getThreads = vi.fn();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getThreads: (id: number) => getThreads(id),
  getConversation: () => Promise.resolve({ description: null, items: [] }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = { id: 7, kind: { type: 'pull_request', number: 1 } } as unknown as SessionInfo;

let container: HTMLDivElement;
let root: Root;
let aboveHost: HTMLDivElement | null;
let aboveRoot: Root | null;
const onCloseAbove = vi.fn();

beforeEach(async () => {
  onCloseAbove.mockReset();
  useAppStore.setState({ conversationDialogOpen: true });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(keys.session(7), session);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ConversationDialog, { sessionId: 7 })));
  });
  aboveHost = null;
  aboveRoot = null;
});

afterEach(() => {
  if (aboveRoot) act(() => aboveRoot!.unmount());
  aboveHost?.remove();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ conversationDialogOpen: false });
});

const esc = (init: KeyboardEventInit = {}) =>
  act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }));
  });

/** Mounted after the pop-out, so its listener registers later, as Request reviewers' does. */
async function openAbove() {
  aboveHost = document.createElement('div');
  document.body.appendChild(aboveHost);
  aboveRoot = createRoot(aboveHost);
  await act(async () => {
    aboveRoot!.render(createElement(Dialog, { title: 'Above', onClose: onCloseAbove }, createElement('button', null, 'b')));
  });
}

describe('ConversationDialog Escape', () => {
  it('closes on Escape when it is the only dialog', async () => {
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await esc();
    expect(useAppStore.getState().conversationDialogOpen).toBe(false);
  });

  it('leaves Escape to a modal Dialog above it: that closes, the pop-out stays', async () => {
    await openAbove();
    await esc();
    expect(onCloseAbove).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().conversationDialogOpen).toBe(true);
  });

  it('closes neither on an Escape during IME composition', async () => {
    await openAbove();
    await esc({ isComposing: true });
    await esc({ keyCode: 229 });
    expect(onCloseAbove).not.toHaveBeenCalled();
    expect(useAppStore.getState().conversationDialogOpen).toBe(true);
  });

  it('leaves Escape to a thread reply / edit editor inside it: the dialog stays (#1019)', async () => {
    const area = document.createElement('textarea');
    area.setAttribute('data-comment-editor', '');
    container.appendChild(area);
    const keydown = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      area.dispatchEvent(keydown);
    });
    expect(keydown.defaultPrevented).toBe(false);
    expect(useAppStore.getState().conversationDialogOpen).toBe(true);
    // Any other Escape in the dialog still closes it.
    await esc();
    expect(useAppStore.getState().conversationDialogOpen).toBe(false);
  });

  it('closes on Escape again once the Dialog above has gone', async () => {
    await openAbove();
    act(() => aboveRoot!.unmount());
    aboveRoot = null;
    await esc();
    expect(onCloseAbove).not.toHaveBeenCalled();
    expect(useAppStore.getState().conversationDialogOpen).toBe(false);
  });
});

// Issue #1167 (docs/design.md §68): the Develop screen mounts the pop-out for a branch session that has a pull request, and
// reads the review threads for it (read-only, §68).
describe('ConversationDialog in the Develop screen', () => {
  const branch = {
    id: 8,
    kind: { type: 'local_branch', name: 'feature/x' },
    branch_pr: { number: 3, title: 'T', state: 'open', head_sha: 'a'.repeat(40) },
  } as unknown as SessionInfo;

  async function mountFor(sessionInfo: SessionInfo, develop: boolean) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    qc.setQueryData(keys.session(8), sessionInfo);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(DevelopScopeProvider, { value: develop }, createElement(ConversationDialog, { sessionId: 8 })),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    return qc;
  }

  it('opens for a branch session, where the Review mode draws none', async () => {
    useAppStore.setState({ conversationDialogOpen: true });
    await mountFor(branch, false);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await mountFor(branch, true);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('reads the threads', async () => {
    useAppStore.setState({ conversationDialogOpen: true });
    getThreads.mockReset().mockResolvedValue({ head_sha: 'a'.repeat(40), last_review_at: null, threads: [], poll_interval_secs: 0 });
    const qc = await mountFor(branch, true);
    expect(getThreads).toHaveBeenCalledWith(8);
    expect(qc.getQueryData(keys.developThreads(8))).toBeDefined();
  });
});
