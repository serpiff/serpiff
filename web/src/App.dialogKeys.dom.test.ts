// @vitest-environment happy-dom
//
// docs/design.md §85: the App's keys (`GlobalShortcuts`, `KeyboardNav`, `CommitKeys`, the terminal keys) do nothing while a dialog
// (`aria-modal` in the DOM, whatever holds its open state) is open, in Review and in Develop; `?` while Help is open
// closes it, unless another dialog is over Help. The dialog is a bare `aria-modal` element here, plus the real `HelpOverlay`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CommitKeys, GlobalShortcuts, KeyboardNav } from './App';
import { DiffSourceProvider } from './components/DiffSourceProvider/DiffSourceProvider';
import { HelpOverlay } from './components/HelpOverlay/HelpOverlay';
import { useAppStore } from './store';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  decls: [],
});

const entry = (sha: string) => ({ sha, parents: [], subject: sha, author_name: 'a', author_email: 'a@x', authored_at: '2026-10-03T00:00:00+00:00' });

let container: HTMLDivElement;
let root: Root;
let dialog: HTMLElement | null = null;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function press(init: KeyboardEventInit) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });
  await settle();
}

const openDialog = () => {
  dialog = document.createElement('div');
  dialog.setAttribute('aria-modal', 'true');
  document.body.appendChild(dialog);
};
const closeDialog = () => {
  dialog?.remove();
  dialog = null;
};

const state = () => useAppStore.getState();
const ctrlBackquote = { key: '`', code: 'Backquote', ctrlKey: true };

beforeEach(async () => {
  // Reads that do not go through the mocked `apiGet` (as in `App.appMenu.dom.test.ts`) must not reach a real socket.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockReset();
  apiPut.mockReset().mockResolvedValue({});
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'pull_request', number: 1 }, head_sha: 'h', merge_base_sha: 'm' };
    if (url === '/api/sessions/1/commits') return { merge_base: 'm', commits: ['c3', 'c2'].map(entry) };
    if (url.endsWith('/files')) return [file('a.ts'), file('b.ts')];
    return new Promise(() => {});
  });
  useAppStore.setState({
    appMode: 'review',
    selectedSessionId: 1,
    view: 'changes',
    helpOpen: false,
    reviewOpen: false,
    setupOpen: false,
    settingsOpen: false,
    terminalOpen: false,
    developTerminalOpen: false,
    developTerminalSession: null,
    developDialogOpen: false,
    developDiffOpen: false,
    developPanelAvailable: true,
    developPanel: null,
    developLastPanel: 'conversation',
    sidebarPanel: 'files',
    windowWidth: 1600,
    selectedCommits: {},
    diffLayout: 'split',
    selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(DiffSourceProvider, { readOnly: false, commit: null } as never, createElement(GlobalShortcuts), createElement(KeyboardNav, { sessionId: 1 }), createElement(CommitKeys, { sessionId: 1 })),
        createElement(HelpOverlay),
      ),
    );
  });
  await settle();
});

afterEach(() => {
  vi.unstubAllGlobals();
  closeDialog();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ appMode: 'review', helpOpen: false, reviewOpen: false, settingsOpen: false, terminalOpen: false, developTerminalOpen: false });
});

describe('Review keys under an aria-modal dialog (§85)', () => {
  it('b, `,`, r, Ctrl+`, j, v and ? do nothing while it is open', async () => {
    useAppStore.getState().selectPath('a.ts');
    openDialog();
    for (const init of [{ key: 'b' }, { key: ',' }, { key: 'r' }, ctrlBackquote, { key: 'j' }, { key: 'v' }, { key: '?' }]) await press(init);
    expect(state().sidebarPanel).toBe('files');
    expect(state().settingsOpen).toBe(false);
    expect(state().reviewOpen).toBe(false);
    expect(state().terminalOpen).toBe(false);
    expect(state().helpOpen).toBe(false);
    expect(state().selection.path).toBe('a.ts');
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('they work again once it is gone', async () => {
    useAppStore.getState().selectPath('a.ts');
    openDialog();
    await press({ key: 'j' });
    closeDialog();
    await press({ key: ',' });
    expect(state().settingsOpen).toBe(true);
    await press({ key: ',' });
    await press({ key: 'r' });
    expect(state().reviewOpen).toBe(true);
    act(() => useAppStore.setState({ reviewOpen: false }));
    await press({ key: 'b' });
    expect(state().sidebarPanel).toBeNull();
    await press(ctrlBackquote);
    expect(state().terminalOpen).toBe(true);
    await press({ key: 'j' });
    expect(state().selection.path).toBe('b.ts');
    await press({ key: 'v' });
    expect(apiPut).toHaveBeenCalled();
  });

  it('J / K in Commits stand down under it and step without it', async () => {
    act(() => useAppStore.setState({ view: 'commits', selectedCommits: { 1: 'c3' } }));
    openDialog();
    await press({ key: 'J' });
    expect(state().selectedCommits[1]).toBe('c3');
    closeDialog();
    await press({ key: 'J' });
    expect(state().selectedCommits[1]).toBe('c2');
  });

  it('`?` opens Help and closes it again; the other keys stand down meanwhile', async () => {
    await press({ key: '?' });
    expect(state().helpOpen).toBe(true);
    await press({ key: 'b' });
    expect(state().sidebarPanel).toBe('files');
    await press({ key: '?' });
    expect(state().helpOpen).toBe(false);
  });

  it('`?` does not close Help while another dialog is over it', async () => {
    await press({ key: '?' });
    openDialog();
    await press({ key: '?' });
    expect(state().helpOpen).toBe(true);
    closeDialog();
    await press({ key: '?' });
    expect(state().helpOpen).toBe(false);
  });
});

describe('Develop keys under an aria-modal dialog (§85)', () => {
  beforeEach(() => act(() => useAppStore.setState({ appMode: 'develop', developTerminalSession: 7, developDiffOpen: true })));

  it('b, `,`, Ctrl+`, j, u and ? do nothing while it is open', async () => {
    useAppStore.getState().selectPath('a.ts');
    openDialog();
    for (const init of [{ key: 'b' }, { key: ',' }, ctrlBackquote, { key: 'j' }, { key: 'u' }, { key: '?' }]) await press(init);
    expect(state().developPanel).toBeNull();
    expect(state().settingsOpen).toBe(false);
    expect(state().developTerminalOpen).toBe(false);
    expect(state().selection.path).toBe('a.ts');
    expect(state().diffLayout).toBe('split');
    expect(state().helpOpen).toBe(false);
  });

  it('they work again once it is gone', async () => {
    useAppStore.getState().selectPath('a.ts');
    openDialog();
    await press({ key: 'b' });
    closeDialog();
    await press({ key: 'b' });
    expect(state().developPanel).not.toBeNull();
    await press({ key: ',' });
    expect(state().settingsOpen).toBe(true);
    await press({ key: ',' });
    await press(ctrlBackquote);
    expect(state().developTerminalOpen).toBe(true);
    await press({ key: 'j' });
    expect(state().selection.path).toBe('b.ts');
    await press({ key: 'u' });
    expect(state().diffLayout).toBe('unified');
  });

  it('`?` opens Help and closes it again, but not with another dialog over it', async () => {
    await press({ key: '?' });
    expect(state().helpOpen).toBe(true);
    openDialog();
    await press({ key: '?' });
    expect(state().helpOpen).toBe(true);
    closeDialog();
    await press({ key: '?' });
    expect(state().helpOpen).toBe(false);
  });
});

// A dialog under Help in the DOM, and the store flag of the what's-new dialog: Help is in front, so `?` closes it.
describe.each(['review', 'develop'] as const)('`?` closes Help in front of a flagged dialog (%s, §85)', (mode) => {
  it('closes Help; a dialog over Help stops it', async () => {
    act(() => useAppStore.setState({ appMode: mode, developTerminalSession: 7, developDiffOpen: true, whatsNewOpen: true }));
    dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.insertBefore(dialog, container);
    act(() => useAppStore.setState({ helpOpen: true }));
    await settle();
    await press({ key: '?' });
    expect(state().helpOpen).toBe(false);
    act(() => useAppStore.setState({ helpOpen: true, whatsNewOpen: false }));
    await settle();
    const over = document.createElement('div');
    over.setAttribute('aria-modal', 'true');
    document.body.appendChild(over);
    await press({ key: '?' });
    over.remove();
    expect(state().helpOpen).toBe(true);
  });

  afterEach(() => act(() => useAppStore.setState({ whatsNewOpen: false })));
});

