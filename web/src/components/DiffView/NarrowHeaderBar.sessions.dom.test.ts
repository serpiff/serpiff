// @vitest-environment happy-dom
//
// The session sheet of the narrow header (docs/design.md §92, §93): its "Open a PR" row opens the PR sheet, and creating from it closes both
// and selects the new session.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMMITS_BRANCHES, EMPTY_SEARCH, EMPTY_SEARCH_NAV, FILES, OTHER_REPO, REPO, SESSIONS_QUIET, SESSION_INFO, SETTINGS } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { SessionInfo } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { NarrowHeaderBar } from './NarrowHeaderBar';

const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => {
    const m = /^\/api\/repos\/(\d+)\/pulls\/(\d+)$/.exec(path);
    if (m) {
      return Promise.resolve({ number: Number(m[2]), title: 'Title', head_sha: 'a'.repeat(40), base_ref: 'main', head_ref: 'feature', cross_repository: false });
    }
    return new Promise(() => {});
  },
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  apiPost.mockReset();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: SESSION_INFO.id, windowWidth: 390 });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ windowWidth: 1200 });
});

const settle = (ms = 10) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

async function mount() {
  const info = SESSION_INFO as SessionInfo;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(info.id), FILES);
  qc.setQueryData(keys.commits(info.id), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  qc.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
  const props = {
    sessionId: info.id,
    info,
    totalCount: FILES.length,
    viewedCount: 0,
    commentCount: 0,
    onRefresh: vi.fn(),
    refreshPending: false,
    noticesProps: {
      sessionId: info.id,
      info,
      diffPaneRef: { current: null },
      notices: [],
      missingLanguages: [],
      untrustedLanguages: [],
      updateLanguages: [],
      onDismissLspLanguage: vi.fn(),
      onCheckAgainLsp: async () => true,
      lspTrustAuthorValue: null,
      connectionStatus: 'open' as const,
      commentsErrorMessage: null,
      sessionErrorMessage: null,
      onRetrySession: async () => undefined,
      onOpenSetupLog: undefined,
      onRefresh: vi.fn(),
      refreshPending: false,
    },
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(SearchCurrentNavContext.Provider, { value: EMPTY_SEARCH_NAV }, createElement(DiffSourceContext.Provider, { value: { readOnly: false, commit: null, snapshot: null } }, createElement(NarrowHeaderBar, props))),
        ),
      ),
    );
  });
  await settle();
}

describe('the narrow header\'s session sheet', () => {
  it('creates a PR session from the PR sheet, then closes both sheets and selects it', async () => {
    apiPost.mockResolvedValue({ ...SESSIONS_QUIET[0]!, id: 777 });
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-narrow-session-title]')!.click());
    expect(document.querySelector('[role="dialog"][aria-label="Session"]')).not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="narrow-open-pr"]')!.click());
    // The PR field opens the search page; a URL entered there comes back as the field's value.
    await act(async () => document.querySelector<HTMLButtonElement>('#nns-input')!.click());
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search pull requests or enter a number"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'https://github.com/noi/serpiff/pull/9');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
    await act(async () => {
      document.querySelector('#nns-input')!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/sessions', { repo_id: REPO.id, kind: { type: 'pull_request', number: 9 } });
    expect(useAppStore.getState().selectedSessionId).toBe(777);
    expect(document.querySelector('#nns-input')).toBeNull();
    expect(document.querySelector('[role="dialog"][aria-label="Session"]')).toBeNull();
  });

  it('closes the sheet when the review-request dialog is opened from it', async () => {
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-narrow-session-title]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="narrow-review-requests"]')!.click());
    expect(useAppStore.getState().reviewRequestsOpen).toBe(true);
    expect(document.querySelector('[role="dialog"][aria-label="Session"]')).toBeNull();
    useAppStore.setState({ reviewRequestsOpen: false });
  });
});
