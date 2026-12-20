// @vitest-environment happy-dom
//
// The diff pane's `develop` variant (docs/design.md §69): the Develop screen's changes read from a worktree snapshot. Same
// pane, but no header bar (the Develop header is there), no footer, no live events (§59) and no commit list; the empty
// text is the caller's, and the files and their diffs come from the `worktree-changes` routes.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { HeaderSlotContext } from './headerSlotContext';
import { FooterSlotContext } from './footerSlotContext';
import { DiffView } from './DiffView';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getStack = vi.fn<(id: number) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getStack: (id: number) => getStack(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const opened: string[] = [];
class FakeEventSource {
  constructor(url: string) {
    opened.push(url);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const SNAP = { base: BASE, tree: TREE };
let container: HTMLDivElement;
let headerSlot: HTMLDivElement;
let footerSlot: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(props: { snapshot: typeof SNAP | null; variant?: 'review' | 'develop'; emptyText?: string; readOnly?: boolean }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { snapshot, variant, emptyText, readOnly = true } = props;
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          HeaderSlotContext.Provider,
          { value: headerSlot },
          createElement(
            FooterSlotContext.Provider,
            { value: footerSlot },
            createElement(
              DiffSourceProvider,
              { readOnly, commit: null, snapshot } as never,
              createElement(DiffView, { sessionId: 1, ...(variant ? { variant } : {}), ...(emptyText ? { emptyText } : {}) }),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

function route(files: () => unknown, kind: object = { type: 'local_branch', name: 'b' }) {
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind, branch_pr: null, base_ref: 'origin/main', auto_update: true, polled_at: null, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url === `/api/sessions/1/worktree-changes/${BASE}/${TREE}/files`) return files();
    throw new Error(`unexpected ${url}`);
  });
}

beforeEach(() => {
  apiGet.mockReset();
  getStack.mockReset().mockResolvedValue({ stack: null, poll_interval_secs: 0 });
  opened.length = 0;
  useAppStore.setState({ selectedSessionId: 1 });
  container = document.createElement('div');
  headerSlot = document.createElement('div');
  footerSlot = document.createElement('div');
  document.body.append(container, headerSlot, footerSlot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  headerSlot.remove();
  footerSlot.remove();
});

describe('the develop variant of the diff pane', () => {
  it('draws no header bar and no footer, and opens no event stream', async () => {
    route(() => []);
    await mount({ snapshot: SNAP, variant: 'develop', emptyText: 'No changes.' });
    expect(headerSlot.childElementCount).toBe(0);
    expect(footerSlot.childElementCount).toBe(0);
    expect(opened).toEqual([]);
  });

  it('the Review variant still draws both and opens its event stream', async () => {
    route(() => []);
    await mount({ snapshot: null, readOnly: false });
    expect(headerSlot.childElementCount).toBeGreaterThan(0);
    expect(opened.length).toBe(1);
  });

  it('reads no stack, a PR session too (the one chip of the Develop mode is the screen\'s header, not this pane)', async () => {
    route(() => [], { type: 'pull_request', number: 12 });
    await mount({ snapshot: SNAP, variant: 'develop', emptyText: 'No changes.' });
    expect(getStack).not.toHaveBeenCalled();
    expect(apiGet.mock.calls.some(([p]) => p.includes('/stack'))).toBe(false);
    expect(headerSlot.childElementCount).toBe(0);
  });

  it('says the caller\'s text for an empty list, and reads no commit list', async () => {
    route(() => []);
    await mount({ snapshot: SNAP, variant: 'develop', emptyText: 'Everything is pushed.' });
    expect(container.textContent).toContain('Everything is pushed.');
    expect(container.textContent).not.toContain('This commit has no changed files.');
    expect(apiGet.mock.calls.some(([p]) => p.includes('/commits'))).toBe(false);
  });

  it('says why the list failed', async () => {
    route(() => {
      throw new Error('boom');
    });
    await mount({ snapshot: SNAP, variant: 'develop' });
    expect(container.textContent).toContain('boom');
  });

  it('reads the files from the snapshot\'s route', async () => {
    route(() => []);
    await mount({ snapshot: SNAP, variant: 'develop' });
    expect(apiGet).toHaveBeenCalledWith(`/api/sessions/1/worktree-changes/${BASE}/${TREE}/files`);
    expect(apiGet.mock.calls.some(([p]) => p === '/api/sessions/1/files')).toBe(false);
  });
});
