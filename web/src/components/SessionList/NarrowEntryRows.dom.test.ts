// @vitest-environment happy-dom
//
// The narrow screen's two entry rows (Issue #1447, docs/design.md §93), above the session list of the home screen and the
// session-switching sheet (`SessionPanelInline`): not there on a wide screen.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO } from '../../../.storybook/fixtures';
import type { ReviewRequestEntry } from '../../api/types';
import { useAppStore } from '../../store';
import { SessionPanelInline } from './SessionList';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let requests: ReviewRequestEntry[] = [];
let requestsPending = false;
const onSelected = vi.fn();

function request(number: number, isNew: boolean, dismissed = false): ReviewRequestEntry {
  return {
    repo_id: REPO.id,
    owner: REPO.owner,
    name: REPO.name,
    number,
    title: `PR ${number}`,
    draft: false,
    updated_at: '2026-10-06T00:00:00Z',
    author: null,
    session_id: null,
    requested_at: '2026-10-05T00:00:00Z',
    new: isNew,
    dismissed,
  };
}

beforeEach(() => {
  requests = [];
  requestsPending = false;
  apiGet.mockReset();
  onSelected.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') return [];
    if (path.startsWith('/api/review-requests')) return requestsPending ? new Promise(() => {}) : { items: requests, total: requests.length };
    return [];
  });
  useAppStore.setState({ windowWidth: 390, reviewRequestsOpen: false });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ windowWidth: 1200, reviewRequestsOpen: false });
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(SessionPanelInline, { onSelected })));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

const reviewRow = () => container.querySelector<HTMLButtonElement>('[data-testid="narrow-review-requests"]');
const prRow = () => container.querySelector<HTMLButtonElement>('[data-testid="narrow-open-pr"]');

describe('the narrow entry rows', () => {
  it('count the review requests (Dismissed ones not) and add the new ones', async () => {
    requests = [request(1, true), request(2, false), request(3, true, true)];
    await mount();
    expect(reviewRow()!.textContent).toContain('Review requests 2');
    // One accessible name on the button itself (the same text the chip says); the drawn pieces are hidden.
    expect(container.querySelector('button[aria-label="2 review requests, 1 new"]')).toBe(reviewRow());
    expect(reviewRow()!.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0);
    expect(container.querySelector('span[aria-label]')).toBeNull();
    expect(reviewRow()!.textContent).toContain('1 new');
    expect(prRow()!.textContent).toContain('Open a PR');
  });

  it('name the button before the first answer, by the dialog\'s heading', async () => {
    requestsPending = true;
    await mount();
    expect(reviewRow()!.getAttribute('aria-label')).toBe('Review requests');
  });

  it('show 0 when there are none, and no badge', async () => {
    requests = [];
    await mount();
    expect(reviewRow()!.textContent).toContain('Review requests 0');
    expect(reviewRow()!.textContent).not.toContain('new');
  });

  it('open the review-request dialog (and let a sheet step aside)', async () => {
    requests = [request(1, false)];
    await mount();
    await act(async () => reviewRow()!.click());
    expect(useAppStore.getState().reviewRequestsOpen).toBe(true);
    expect(onSelected).toHaveBeenCalled();
  });

  it('stay put, and the list with them, when the width crosses the narrow line', async () => {
    await mount();
    const list = container.querySelector('[role="listbox"]');
    await act(async () => useAppStore.setState({ windowWidth: 1200 }));
    expect(container.querySelector('[role="listbox"]')).toBe(list);
    expect(reviewRow()).toBeNull();
  });

  it('have a third row, Notifications… (§97), over remote access only', async () => {
    await mount();
    expect(container.querySelector('[data-testid="narrow-notifications"]')).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    try {
      await mount();
      const row = container.querySelector<HTMLButtonElement>('[data-testid="narrow-notifications"]')!;
      expect(row.textContent).toContain('Notifications…');
      await act(async () => row.click());
      expect(useAppStore.getState().pushSheetOpen).toBe(true);
      expect(onSelected).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      useAppStore.setState({ pushSheetOpen: false });
    }
  });

  it('open the PR sheet', async () => {
    await mount();
    expect(document.querySelector('#nns-input')).toBeNull();
    await act(async () => prRow()!.click());
    expect(document.querySelector('#nns-input')).not.toBeNull();
  });

  // docs/design.md §93: over remote access a wide window has no New session row or form either (branches and external worktrees are refused there).
  it('replace New session on a wide window over remote access', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'my-mac.tail1234.ts.net' });
    useAppStore.setState({ windowWidth: 1200 });
    await mount();
    expect(reviewRow()).not.toBeNull();
    expect(prRow()).not.toBeNull();
    expect(container.textContent).not.toContain('New session');
    vi.unstubAllGlobals();
  });

  it('keep New session (and no entry rows) on a wide window of the Mac', async () => {
    useAppStore.setState({ windowWidth: 1200 });
    await mount();
    expect(reviewRow()).toBeNull();
    expect(container.textContent).toContain('New session');
  });

  it('are not on a wide screen', async () => {
    useAppStore.setState({ windowWidth: 1200 });
    await mount();
    expect(reviewRow()).toBeNull();
    expect(prRow()).toBeNull();
  });
});
