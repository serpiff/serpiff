// @vitest-environment happy-dom
//
// What `DiffView` shows when the session query fails (Issue #191, docs/design.md §7
// 「セッション情報の取得の失敗」): with data left over, the header stays and a
// `Session info out of date` notice joins "⚠ N"; with none, the small header plus the
// error, Retry and Close session; a 404 reads as loading (`StaleSessionGuard` drops it).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffView } from './DiffView';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const INFO = {
  id: 1,
  kind: { type: 'local_branch', name: 'b' },
  branch_pr: null,
  base_ref: 'origin/main',
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: false, state: 'clean', error: null },
  worktree_status: null,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let sessionResult: () => unknown;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(
            SearchCurrentNavContext.Provider,
            { value: EMPTY_SEARCH_NAV },
            createElement(DiffSourceProvider, { readOnly: false, commit: null } as never, createElement(DiffView, { sessionId: 1 })),
          ),
        ),
      ),
    );
  });
  await settle();
}

const buttonByText = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text);

beforeEach(() => {
  // The themed SVGs (`lib/themedSvg.ts`) are fetched as plain files; keep that off the network, as
  // `SessionUnavailable.dom.test.ts` does.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockReset();
  sessionResult = () => INFO;
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return sessionResult();
    if (url === '/api/sessions/1/commits') return { merge_base: 'm', commits: [] };
    if (url.endsWith('/files')) return [];
    // Everything else (repos, sessions, setup, …) is not under test.
    return new Promise(() => {});
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The sidebar closed, so the header has its open button.
  useAppStore.setState({ selectedSessionId: 1, view: 'changes', sidebarPanel: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DiffView when the session query fails', () => {
  it('keeps the header and adds a session notice when a refetch fails with data on hand', async () => {
    await mount();
    expect(container.querySelector('button[aria-label="Refresh"]')).not.toBeNull(); // HeaderBar's, not SessionUnavailable's
    expect(container.textContent).not.toContain('Failed to load session');

    sessionResult = () => {
      throw new Error('502 Bad Gateway');
    };
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.session(1), exact: true });
    });
    await settle();
    expect(container.textContent).not.toContain('Failed to load session');
    expect(container.querySelector('button[aria-label="Refresh"]')).not.toBeNull();
    const chip = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"][aria-label*="errors"]')!;
    act(() => chip.click());
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Session info out of date');
    expect(dialog.textContent).toContain('502 Bad Gateway');

    // Retry succeeds: the notice goes away.
    sessionResult = () => INFO;
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Retry"]')!.click();
    });
    await settle();
    expect(container.textContent).not.toContain('Session info out of date');
  });

  // Issue #293: no `HeaderBar` is mounted to take a `Turn on…` request, so it must not linger.
  it('drops an lspTrustOpenRequest that arrives while the session is unavailable', async () => {
    sessionResult = () => {
      throw new Error('500 Internal Server Error');
    };
    await mount();
    act(() => useAppStore.getState().requestLspTrustPopover(1));
    await settle();
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();
  });

  it('shows the small header, the error, Retry and Close session when the first fetch fails', async () => {
    sessionResult = () => {
      throw new Error('500 Internal Server Error');
    };
    await mount();
    expect(container.textContent).toContain('Failed to load session: 500 Internal Server Error');

    sessionResult = () => INFO;
    await act(async () => buttonByText('Retry')!.click());
    await settle();
    expect(container.textContent).not.toContain('Failed to load session');
  });

  it('Close session goes back to no selection', async () => {
    sessionResult = () => {
      throw new Error('boom');
    };
    await mount();
    await act(async () => buttonByText('Close session')!.click());
    expect(useAppStore.getState().selectedSessionId).toBeNull();
  });

  it('refetches the repo list once for a clone_missing answer, and not again on re-render (Issue #356)', async () => {
    sessionResult = () => {
      throw new ApiError(409, 'local clone not found: /x', undefined, undefined, undefined, undefined, 'clone_missing', undefined, '/x');
    };
    qc.setQueryData(keys.repos(), []);
    await mount();
    expect(container.textContent).toContain('is missing');
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(true);

    // Reset the flag; a re-render without a new error must not invalidate again.
    qc.setQueryData(keys.repos(), []);
    await settle();
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(false);
  });

  it('does not touch the repo list for other errors', async () => {
    sessionResult = () => {
      throw new Error('500');
    };
    qc.setQueryData(keys.repos(), []);
    await mount();
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(false);
  });

  it('treats a 404 as loading (the stale-selection guard drops it)', async () => {
    sessionResult = () => {
      throw new ApiError(404, 'session not found');
    };
    await mount();
    expect(container.textContent).toContain('Loading session…');
    expect(container.textContent).not.toContain('Failed to load session');
  });
});
