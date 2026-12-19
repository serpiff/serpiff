// @vitest-environment happy-dom
//
// The keys of the Commits view (docs/design.md §28): `g` switches Changes /
// Commits, `Shift+J` / `Shift+K` step through the commits, the review keys
// (`h` `c` `r` `v` `s`) do nothing in Commits, and the first file of a commit
// is selected once its files load. Same raw `createRoot` setup as the other
// dom tests; the API is mocked by URL.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CommitKeys, GlobalShortcuts, KeyboardNav } from './App';
import { useSelectedCommit } from './lib/useSelectedCommit';
import { DiffSourceProvider } from './components/DiffSourceProvider/DiffSourceProvider';
import { keys } from './api/queries';
import { HelpOverlay } from './components/HelpOverlay/HelpOverlay';
import { CliErrorsDialog } from './components/CliErrorsDialog/CliErrorsDialog';
import { useAppStore } from './store';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHAS = ['c3', 'c2', 'c1'];
const entry = (sha: string) => ({ sha, parents: [], subject: sha, author_name: 'a', author_email: 'a@x', authored_at: '2026-10-03T00:00:00+00:00' });
const file = (path: string) => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  auto_viewed: false,
  generated: false,
  viewed_pattern: false,
  too_large: false,
  // One since-viewed unit, so `s` has something to switch.
  decls: [
    {
      key: 'func:x',
      kind: 'func',
      name: 'x',
      status: 'modified',
      segments: [],
      viewed: false,
      collapsed: false,
      changed_since_viewed: true,
      since_viewed: true,
      name_span: null,
    },
  ],
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function Screen() {
  const view = useAppStore((s) => s.view);
  const commit = useSelectedCommit(1, view === 'commits');
  return createElement(
    DiffSourceProvider,
    { readOnly: view === 'commits', commit } as never,
    createElement(GlobalShortcuts),
    createElement(KeyboardNav, { sessionId: 1 }),
    view === 'commits' ? createElement(CommitKeys, { sessionId: 1 }) : null,
  );
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function press(key: string) {
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
  await settle();
}

beforeEach(async () => {
  apiGet.mockReset();
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm' };
    if (url === '/api/sessions/1/commits') return { merge_base: 'm', commits: SHAS.map(entry) };
    if (url.endsWith('/files')) return [file('a.ts'), file('b.ts')];
    throw new Error(`unexpected ${url}`);
  });
  useAppStore.setState({
    selectedSessionId: 1,
    view: 'changes',
    savedChanges: null,
    selectedCommits: {},
    hideViewed: false,
    hideComments: false,
    reviewOpen: false,
    mergeSessionId: null,
    prActionRequest: null,
    setupOpen: false,
    helpOpen: false,
    whatsNewOpen: false,
    commitCollapsed: {},
    sinceViewedVsBase: new Set(),
    selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 },
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Screen)));
  });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('g', () => {
  it('switches between Changes and Commits', async () => {
    await press('g');
    expect(useAppStore.getState().view).toBe('commits');
    await press('g');
    expect(useAppStore.getState().view).toBe('changes');
  });

  it('is ignored while the what\'s-new dialog is open', async () => {
    await act(async () => {
      useAppStore.setState({ whatsNewOpen: true });
    });
    await press('g');
    expect(useAppStore.getState().view).toBe('changes');
    await press('?');
    expect(useAppStore.getState().helpOpen).toBe(false);
    await act(async () => {
      useAppStore.setState({ whatsNewOpen: false });
    });
    await press('g');
    expect(useAppStore.getState().view).toBe('commits');
  });

  it('is ignored while help is open', async () => {
    await act(async () => {
      useAppStore.setState({ helpOpen: true });
    });
    await press('g');
    expect(useAppStore.getState().view).toBe('changes');
  });
});

describe('Commits', () => {
  beforeEach(async () => {
    await press('g');
  });

  it('selects the newest commit, then the first file of its files', () => {
    expect(useAppStore.getState().selectedCommits[1]).toBe('c3');
    expect(useAppStore.getState().selection.path).toBe('a.ts');
  });

  it('Shift+J goes to the older commit and Shift+K to the newer, clamped, and starts at the first file again', async () => {
    useAppStore.getState().selectPath('b.ts');
    await press('J');
    expect(useAppStore.getState().selectedCommits[1]).toBe('c2');
    expect(useAppStore.getState().selection.path).toBe('a.ts');
    await press('J');
    await press('J');
    expect(useAppStore.getState().selectedCommits[1]).toBe('c1');
    await press('K');
    expect(useAppStore.getState().selectedCommits[1]).toBe('c2');
    await press('K');
    await press('K');
    expect(useAppStore.getState().selectedCommits[1]).toBe('c3');
  });

  it('Shift+J / Shift+K stand down while help is open', async () => {
    await act(async () => {
      useAppStore.setState({ helpOpen: true });
    });
    await press('J');
    expect(useAppStore.getState().selectedCommits[1]).toBe('c3');
  });

  it('j / k still walk the commit\'s files', async () => {
    await press('j');
    expect(useAppStore.getState().selection.path).toBe('b.ts');
  });

  it('h and c do nothing', async () => {
    await press('h');
    await press('c');
    expect(useAppStore.getState().hideViewed).toBe(false);
    expect(useAppStore.getState().hideComments).toBe(false);
  });

  it('r does not open the review of a pull request session', async () => {
    await act(async () => {
      qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request', number: 5 }, head_sha: 'h', merge_base_sha: 'm' });
    });
    await settle();
    await press('r');
    expect(useAppStore.getState().reviewOpen).toBe(false);
  });

  it('v marks nothing Viewed or collapsed, and leaves the selection alone', async () => {
    const before = useAppStore.getState();
    await press('v');
    const after = useAppStore.getState();
    expect(apiPut).not.toHaveBeenCalled();
    expect(after.commitCollapsed).toBe(before.commitCollapsed);
    expect(after.selection).toBe(before.selection);
  });

  it('s leaves the since-viewed switches alone', async () => {
    const before = useAppStore.getState().sinceViewedVsBase;
    await press('s');
    expect(useAppStore.getState().sinceViewedVsBase).toBe(before);
    expect(apiPut).not.toHaveBeenCalled();
  });

  it.each([['review', { reviewOpen: true }], ['setup', { setupOpen: true }], ['merge', { mergeSessionId: 7 }], ['a header button\'s confirmation', { prActionRequest: { sessionId: 7, action: 'close' as const } }]])('Shift+J stands down while %s is open', async (_name, open) => {
    await act(async () => {
      useAppStore.setState(open);
    });
    await press('J');
    expect(useAppStore.getState().selectedCommits[1]).toBe('c3');
  });
});

describe('MergeDialog open (Issue #433)', () => {
  it('stands the page keys down: v, s, r and h', async () => {
    await act(async () => {
      qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request', number: 5 }, head_sha: 'h', merge_base_sha: 'm' });
      useAppStore.setState({ mergeSessionId: 7 });
    });
    await settle();
    await press('s');
    await press('v');
    await press('r');
    await press('h');
    expect(apiPut).not.toHaveBeenCalled();
    expect(useAppStore.getState().reviewOpen).toBe(false);
    expect(useAppStore.getState().hideViewed).toBe(false);
  });

  it('keys work again once it is closed', async () => {
    await act(async () => {
      useAppStore.setState({ mergeSessionId: 7 });
    });
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await press('h');
    expect(useAppStore.getState().hideViewed).toBe(true);
  });
});

describe('Changes', () => {
  it('h, c and r still work there', async () => {
    await press('h');
    await press('c');
    expect(useAppStore.getState().hideViewed).toBe(true);
    expect(useAppStore.getState().hideComments).toBe(true);
    await act(async () => {
      qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request', number: 5 }, head_sha: 'h', merge_base_sha: 'm' });
    });
    await settle();
    await press('r');
    expect(useAppStore.getState().reviewOpen).toBe(true);
  });

  it('s switches the since-viewed units and v marks the file Viewed', async () => {
    const before = useAppStore.getState().sinceViewedVsBase;
    await press('s');
    expect(useAppStore.getState().sinceViewedVsBase).not.toBe(before);
    await press('v');
    expect(apiPut).toHaveBeenCalled();
  });

  it('does not select a file by itself', () => {
    expect(useAppStore.getState().selection.path).toBeNull();
  });
});

describe('v on the last unviewed declaration (Issue #759, docs/design.md §7)', () => {
  it('moves the cursor to the file header and still scrolls there (the keyboard keeps following)', async () => {
    await act(async () => {
      useAppStore.getState().selectDecl('a.ts', 'func:x');
    });
    await press('v');
    expect(apiPut).toHaveBeenCalled();
    const { selection } = useAppStore.getState();
    expect(selection.path).toBe('a.ts');
    expect(selection.decl).toBeNull();
    expect(selection.scroll).toBe(true);
  });
});

// Issue #944 (docs/design.md §7「重なったダイアログのキーとフォーカス」): the serp errors dialog opens over a dialog
// that was already open (Help listens first on the document capture), and takes the keys.
describe('serp errors dialog over an open dialog', () => {
  beforeEach(async () => {
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(Screen),
          createElement(HelpOverlay),
          createElement(CliErrorsDialog),
        ),
      );
    });
    await act(async () => {
      useAppStore.setState({ helpOpen: true });
    });
    await act(async () => {
      useAppStore.setState({ cliErrors: [{ target: '/a', message: 'boom' }] });
    });
    await settle();
  });

  it('Escape closes only the serp errors dialog, not the Help under it', async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(useAppStore.getState().cliErrors).toHaveLength(0);
    expect(useAppStore.getState().helpOpen).toBe(true);
  });

  it('the single-key shortcuts stand down while it is open', async () => {
    await act(async () => {
      useAppStore.setState({ helpOpen: false });
    });
    await press('g');
    expect(useAppStore.getState().view).toBe('changes');
    await act(async () => {
      useAppStore.setState({ cliErrors: [] });
    });
    await press('g');
    expect(useAppStore.getState().view).toBe('commits');
  });
});

describe('a header button\'s confirmation open (Issue #1167)', () => {
  it('stands the page keys down like the merge dialog, and they work again once it is closed', async () => {
    await act(async () => {
      qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request', number: 5 }, head_sha: 'h', merge_base_sha: 'm' });
      useAppStore.setState({ prActionRequest: { sessionId: 7, action: 'close' } });
    });
    await settle();
    await press('s');
    await press('v');
    await press('h');
    expect(apiPut).not.toHaveBeenCalled();
    expect(useAppStore.getState().hideViewed).toBe(false);
    await act(async () => {
      useAppStore.setState({ prActionRequest: null });
    });
    await press('h');
    expect(useAppStore.getState().hideViewed).toBe(true);
  });
});

// docs/design.md §69 「キー」: the Develop changes' diff is read-only like Commits': the navigation keys work, Viewed and since-viewed do not.
describe('a Develop worktree snapshot', () => {
  const BASE = 'b'.repeat(40);
  const TREE = 'c'.repeat(40);
  function SnapshotScreen() {
    return createElement(
      DiffSourceProvider,
      { readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE } } as never,
      createElement(KeyboardNav, { sessionId: 1 }),
    );
  }

  beforeEach(async () => {
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm' };
      if (url === `/api/sessions/1/worktree-changes/${BASE}/${TREE}/files`) return [file('a.ts'), file('b.ts')];
      throw new Error(`unexpected ${url}`);
    });
    useAppStore.setState({ selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 } });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SnapshotScreen)));
    });
    await settle();
  });

  it('selects the first file once its files load', () => {
    expect(useAppStore.getState().selection.path).toBe('a.ts');
  });

  it('j / k walk the files', async () => {
    await press('j');
    expect(useAppStore.getState().selection.path).toBe('b.ts');
    await press('k');
    expect(useAppStore.getState().selection.path).toBe('a.ts');
  });

  it('v and s do nothing: no Viewed, no since-viewed switch', async () => {
    await press('v');
    await press('s');
    expect(apiPut).not.toHaveBeenCalled();
    expect(useAppStore.getState().sinceViewedVsBase.size).toBe(0);
    expect(useAppStore.getState().commitCollapsed).toEqual({});
  });

  it('does not act while a text field has the focus (the chat, the terminal)', async () => {
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    input.remove();
    expect(useAppStore.getState().selection.path).toBe('a.ts');
  });

  it('puts the cursor on the first file when the selected one has left the diff (a snapshot made again)', async () => {
    useAppStore.getState().selectPath('gone.ts');
    await settle();
    expect(useAppStore.getState().selection.path).toBe('a.ts');
  });

  describe('d and u in the Develop mode (docs/design.md §69 「キー」)', () => {
    const state = () => useAppStore.getState();
    function DevelopKeys() {
      return createElement(
        DiffSourceProvider,
        { readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE } } as never,
        createElement(GlobalShortcuts),
        createElement(KeyboardNav, { sessionId: 1 }),
      );
    }
    beforeEach(async () => {
      useAppStore.setState({
        appMode: 'develop',
        developDiffOpen: true,
        developTerminalSession: 1,
        developDialogOpen: false,
        diffLayout: 'split',
        hideViewed: false,
        hideComments: false,
      });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(DevelopKeys)));
      });
      await settle();
    });
    afterEach(() => useAppStore.setState({ appMode: 'review', developDiffOpen: false, developTerminalSession: null, developDialogOpen: false }));

    it('u toggles Split / Unified while the changes show (d is unassigned), and sends no fold or Viewed request', async () => {
      await press('d');
      expect(state().diffLayout).toBe('split');
      await press('u');
      expect(state().diffLayout).toBe('unified');
      expect(apiPut).not.toHaveBeenCalled();
    });

    it('h, c, r and g stay off', async () => {
      await press('h');
      await press('c');
      await press('g');
      await press('r');
      expect(state()).toMatchObject({ hideViewed: false, hideComments: false, view: 'changes', reviewOpen: false });
    });

    const set = async (patch: Partial<ReturnType<typeof useAppStore.getState>>) => {
      await act(async () => useAppStore.setState(patch));
      await settle();
    };

    it('u does nothing while the chat shows, with no worktree open, or behind a Develop dialog', async () => {
      await set({ developDiffOpen: false });
      await press('u');
      expect(state().diffLayout).toBe('split');
      await set({ developDiffOpen: true, developTerminalSession: null });
      await press('u');
      expect(state().diffLayout).toBe('split');
      await set({ developTerminalSession: 1, developDialogOpen: true });
      await press('u');
      await press('j');
      expect(state().diffLayout).toBe('split');
      expect(state().selection.path).toBe('a.ts');
    });
  });
});
