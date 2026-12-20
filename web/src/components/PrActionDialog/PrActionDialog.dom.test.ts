// @vitest-environment happy-dom
//
// `PrActionDialog` (Issue #1167, docs/design.md §68): the confirmation of the header's Close / Reopen / Convert to
// draft / Ready for review. It reads the merge box when it opens, cannot be confirmed without the permission, and a
// press of the button closes it at once and the write goes on in the background (§54 「送ったら閉じる」); its failure is kept for the Details panel.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { currentT } from '../../i18n';
import { resetDetailsWrites, sectionFailureText, useDetailsWrites } from '../../lib/detailsWrites';
import type { MergeInfo, SessionInfo } from '../../api/types';
import type { PrAction } from '../../lib/prActions';
import { useAppStore } from '../../store';
import { PrActionDialog } from './PrActionDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR = {
  id: 7,
  repo_id: 1,
  kind: { type: 'pull_request', number: 179 },
  title: 'Add the thing',
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  merge_base_sha: 'b'.repeat(40),
  worktree_mode: 'external',
} as SessionInfo;

const OPEN = {
  state: 'open',
  is_draft: false,
  head_sha: PR.head_sha,
  can_update: true,
  can_close: true,
  can_reopen: false,
} as MergeInfo;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let current: MergeInfo;

beforeEach(() => {
  current = OPEN;
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/merge') return current;
    throw new Error(`unexpected ${path}`);
  });
  apiPost.mockReset().mockImplementation(async () => current);
  useAppStore.setState({ selectedSessionId: 7, prActionRequest: null, mergeSessionId: null, language: 'en' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ prActionRequest: null });
  resetDetailsWrites();
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function open(action: PrAction) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(PrActionDialog)));
  });
  await act(async () => useAppStore.getState().setPrActionRequest({ sessionId: 7, action }));
  await settle();
}

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await settle();
}

describe('PrActionDialog', () => {
  it('draws nothing while there is no request', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(PrActionDialog)));
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('asks first: names the pull request and the change, reads the merge box, and sends nothing until confirmed', async () => {
    await open('draft');
    expect(container.textContent).toContain('Convert #179 to draft?');
    expect(apiGet).toHaveBeenCalledWith('/api/sessions/7/merge');
    expect(apiPost).not.toHaveBeenCalled();
    expect(button('Convert to draft').disabled).toBe(false);
    expect(button('Cancel')).toBeTruthy();
  });

  it('sends the right route for each of the four, then closes and reads the list and the session again', async () => {
    const cases: [PrAction, Partial<MergeInfo>, string][] = [
      ['close', {}, 'Close pull request'],
      ['reopen', { state: 'closed', can_reopen: true }, 'Reopen pull request'],
      ['draft', {}, 'Convert to draft'],
      ['ready', { is_draft: true }, 'Ready for review'],
    ];
    for (const [action, over, label] of cases) {
      current = { ...OPEN, ...over };
      apiPost.mockClear();
      const invalidate = vi.spyOn(qc, 'invalidateQueries');
      await open(action);
      await click(button(label));
      expect(apiPost).toHaveBeenCalledTimes(1);
      expect(apiPost).toHaveBeenCalledWith(`/api/sessions/7/${action}`, undefined);
      expect(useAppStore.getState().prActionRequest).toBeNull();
      expect(container.querySelector('[role="alertdialog"]')).toBeNull();
      const keysInvalidated = invalidate.mock.calls.map(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey));
      expect(keysInvalidated).toContain(JSON.stringify(keys.session(7)));
      expect(keysInvalidated).toContain(JSON.stringify(keys.sessions()));
      invalidate.mockRestore();
    }
  });

  it('hands the answer of a write (and its own read) to the Details panel\'s read', async () => {
    await open('draft');
    expect(qc.getQueryData(keys.prActions(7))).toEqual({ state: 'open', is_draft: false, can_update: true, can_close: true, can_reopen: false });
    apiPost.mockImplementation(async () => (current = { ...OPEN, is_draft: true }));
    await click(button('Convert to draft'));
    expect(qc.getQueryData(keys.prActions(7))).toEqual({ state: 'open', is_draft: true, can_update: true, can_close: true, can_reopen: false });
  });

  it('Cancel and Esc close it without sending', async () => {
    await open('close');
    await click(button('Cancel'));
    expect(useAppStore.getState().prActionRequest).toBeNull();
    await open('close');
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().prActionRequest).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('puts the first focus on Cancel, so Enter right after opening closes nothing', async () => {
    for (const action of ['close', 'draft'] as const) {
      await open(action);
      expect(document.activeElement).toBe(button('Cancel'));
      await click(button('Cancel'));
    }
  });

  it('cannot be confirmed without the permission, and says why', async () => {
    const cases: [PrAction, Partial<MergeInfo>, string, string][] = [
      ['close', { can_close: false }, 'Close pull request', 'permission to close'],
      ['reopen', { state: 'closed', can_reopen: false }, 'Reopen pull request', 'permission to reopen'],
      ['draft', { can_update: false }, 'Convert to draft', 'permission to change'],
      ['ready', { is_draft: true, can_update: false }, 'Ready for review', 'permission to change'],
    ];
    for (const [action, over, label, reason] of cases) {
      current = { ...OPEN, ...over };
      await open(action);
      expect(button(label).disabled).toBe(true);
      expect(container.querySelector('[data-reason]')!.textContent).toContain(reason);
      await click(button('Cancel'));
    }
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('cannot be confirmed while the merge box is being read, nor when the read fails', async () => {
    let release: (v: MergeInfo) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      return new Promise<MergeInfo>((r) => (release = r));
    });
    await open('close');
    expect(button('Close pull request').disabled).toBe(true);
    expect(container.textContent).toContain('Checking the pull request');
    await act(async () => release(OPEN));
    await settle();
    expect(button('Close pull request').disabled).toBe(false);
    await click(button('Cancel'));
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      throw new ApiError(500, 'boom');
    });
    await open('close');
    expect(button('Close pull request').disabled).toBe(true);
    expect(container.textContent).toContain('Failed to read the pull request: boom');
  });

  it('cannot be confirmed when GitHub is no longer in the state the button was drawn for', async () => {
    current = { ...OPEN, is_draft: true };
    await open('draft');
    expect(button('Convert to draft').disabled).toBe(true);
    expect(container.querySelector('[data-reason]')!.textContent).toContain('has changed on GitHub');
  });

  it('closes at once when confirmed and keeps a failure for the Details panel (existing wording, Retry sends the same again)', async () => {
    const cases: [PrAction, Partial<MergeInfo>, string, number, string][] = [
      ['draft', {}, 'Convert to draft', 422, 'GitHub refused the change: forbidden'],
      ['ready', { is_draft: true }, 'Ready for review', 500, 'Failed to mark as ready: boom'],
      ['draft', {}, 'Convert to draft', 500, 'Failed to convert to draft: boom'],
      ['close', {}, 'Close pull request', 422, 'GitHub refused the close: forbidden'],
      ['close', {}, 'Close pull request', 500, 'Failed to close: boom'],
      ['reopen', { state: 'closed', can_reopen: true }, 'Reopen pull request', 422, 'GitHub refused the reopen: forbidden'],
      ['reopen', { state: 'closed', can_reopen: true }, 'Reopen pull request', 500, 'Failed to reopen: boom'],
    ];
    for (const [action, over, label, status, text] of cases) {
      resetDetailsWrites();
      current = { ...OPEN, ...over };
      apiPost.mockClear();
      apiPost.mockRejectedValueOnce(new ApiError(status, status === 422 ? 'forbidden' : 'boom'));
      await open(action);
      await click(button(label));
      expect(useAppStore.getState().prActionRequest).toBeNull();
      expect(container.querySelector('[role="alertdialog"]')).toBeNull();
      const failure = useDetailsWrites.getState().failures['7:prActions'];
      expect(failure).toBeDefined();
      expect(sectionFailureText(failure!, currentT(), 'prActions')).toBe(text);
      // Retry sends the same again.
      if (failure?.kind === 'error') failure.retry?.();
      await settle();
      expect(apiPost).toHaveBeenCalledTimes(2);
      expect(apiPost).toHaveBeenLastCalledWith(`/api/sessions/7/${action}`, undefined);
    }
  });

  it('closes at once while the write is on its way, shows it as pending, and two quick clicks send once', async () => {
    resetDetailsWrites();
    apiPost.mockImplementation(() => new Promise<MergeInfo>(() => {}));
    await open('close');
    const confirm = button('Close pull request');
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().prActionRequest).toBeNull();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useDetailsWrites.getState().pending[7]?.map((p) => p.change)).toEqual([{ kind: 'prAction', action: 'close' }]);
  });

  it('keeps the dialog open (button still not pressable) when the read blocks it, and sends nothing', async () => {
    current = { ...OPEN, can_close: false };
    await open('close');
    await click(button('Close pull request'));
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('closes when the session has no pull request', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return { ...PR, kind: { type: 'local_branch', name: 'b' }, branch_pr: null };
      return current;
    });
    await open('close');
    expect(useAppStore.getState().prActionRequest).toBeNull();
  });

  it('counts as an open modal for the page\'s keys, like the merge dialog', async () => {
    await open('close');
    const { selectMergeLayerOpen } = await import('../../store');
    expect(selectMergeLayerOpen(useAppStore.getState())).toBe(true);
    await click(button('Cancel'));
    expect(selectMergeLayerOpen(useAppStore.getState())).toBe(false);
  });
});
