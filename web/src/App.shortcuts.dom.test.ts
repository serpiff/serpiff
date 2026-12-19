// @vitest-environment happy-dom
//
// The global single-key shortcuts stand down while a dialog covers the diff (docs/design.md §16
// "Conversation" ポップアウト, §29 "詳細のダイアログ"): `b` toggles the sidebar only when neither
// the Conversation pop-out nor a check run's detail dialog is open.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CommitKeys, GlobalShortcuts, KeyboardNav } from './App';
import { registerTerminalCommands } from './lib/terminalCommands';
import { useAppStore } from './store';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  apiGet.mockReset().mockImplementation(() => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: 1, windowWidth: 1600, sidebarPanel: 'files', conversationDialogOpen: false, checkDialogRunId: null, cliErrors: [], helpOpen: false, reviewRequestsOpen: false, selection: useAppStore.getInitialState().selection });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: new QueryClient() }, createElement(GlobalShortcuts)),
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function pressB() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true }));
  });
}

describe('GlobalShortcuts under a diff-covering dialog', () => {
  it('toggles the sidebar with b when nothing covers the diff', () => {
    pressB();
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });

  it('does nothing while a check run dialog is open', () => {
    act(() => useAppStore.getState().setCheckDialogRunId(5));
    pressB();
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();
  });

  it('does nothing while the Conversation dialog is open', () => {
    act(() => useAppStore.getState().setConversationDialogOpen(true));
    pressB();
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();
  });

  it('does nothing while the serp errors dialog is open (b, ?)', () => {
    act(() => useAppStore.getState().addCliErrors([{ target: 't', message: 'm' }]));
    pressB();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();
    expect(useAppStore.getState().helpOpen).toBe(false);
    act(() => useAppStore.getState().clearCliErrors());
    pressB();
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });
});

describe('GlobalShortcuts under the review-request dialog (§34)', () => {
  it('does nothing while it is open, wherever focus is (b, ?)', () => {
    act(() => useAppStore.getState().setReviewRequestsOpen(true));
    expect(document.activeElement).toBe(document.body);
    pressB();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().sidebarPanel).not.toBeNull();
    expect(useAppStore.getState().helpOpen).toBe(false);
    act(() => useAppStore.getState().setReviewRequestsOpen(false));
    pressB();
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });
});

describe('KeyboardNav, Ctrl+` and CommitKeys under the serp errors dialog', () => {
  const entry = (path: string) => ({
    path,
    kind: { type: 'modified' },
    added: 1,
    removed: 0,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
  });

  async function flush() {
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  function press(init: KeyboardEventInit) {
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });
  }

  async function mountNav() {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/sessions/1/files') return [entry('a.go'), entry('b.go')];
      if (path === '/api/sessions/1/commits') return { commits: [{ sha: 'c1' }, { sha: 'c2' }] };
      return new Promise(() => {});
    });
    useAppStore.setState({ selectedSessionId: 1, terminalOpen: false, selectedCommits: {} });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(GlobalShortcuts),
          createElement(KeyboardNav, { sessionId: 1 }),
          createElement(CommitKeys, { sessionId: 1 }),
        ),
      );
    });
    await flush();
  }

  it('j, Ctrl+` and J work with no dialog (control)', async () => {
    await mountNav();
    press({ key: 'j' });
    expect(useAppStore.getState().selection.path).toBe('a.go');
    press({ key: '`', code: 'Backquote', ctrlKey: true });
    expect(useAppStore.getState().terminalOpen).toBe(true);
    press({ key: 'J' });
    expect(useAppStore.getState().selectedCommits[1]).toBe('c2');
  });

  it('j, v, Ctrl+` and J do nothing while the dialog is open', async () => {
    await mountNav();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    act(() => useAppStore.getState().addCliErrors([{ target: 't', message: 'm' }]));
    const before = useAppStore.getState().selection.path;
    const commitBefore = useAppStore.getState().selectedCommits[1];
    press({ key: 'j' });
    press({ key: 'v' });
    press({ key: '`', code: 'Backquote', ctrlKey: true });
    press({ key: 'J' });
    expect(useAppStore.getState().selection.path).toBe(before);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().terminalOpen).toBe(false);
    expect(useAppStore.getState().selectedCommits[1]).toBe(commitBefore);
    fetchSpy.mockRestore();
  });

  it('j, v, Ctrl+` and J do nothing while the review-request dialog is open', async () => {
    await mountNav();
    act(() => useAppStore.getState().setReviewRequestsOpen(true));
    const before = useAppStore.getState().selection.path;
    const commitBefore = useAppStore.getState().selectedCommits[1];
    press({ key: 'j' });
    press({ key: '`', code: 'Backquote', ctrlKey: true });
    press({ key: 'J' });
    expect(useAppStore.getState().selection.path).toBe(before);
    expect(useAppStore.getState().terminalOpen).toBe(false);
    expect(useAppStore.getState().selectedCommits[1]).toBe(commitBefore);
    act(() => useAppStore.getState().setReviewRequestsOpen(false));
    press({ key: 'j' });
    expect(useAppStore.getState().selection.path).toBe('a.go');
  });
});

// docs/design.md §13「リサイザのドラッグ」(Issue #992): `u` does nothing while a column resizer is dragged.
describe('u during a column resizer drag', () => {
  function pressU() {
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', bubbles: true, cancelable: true }));
    });
  }

  afterEach(() => {
    useAppStore.getState().endColumnDrag();
    useAppStore.setState({ diffLayout: 'split' });
  });

  it('switches the layout outside a drag but not during one', () => {
    useAppStore.setState({ diffLayout: 'split' });
    act(() => useAppStore.getState().beginColumnDrag());
    pressU();
    expect(useAppStore.getState().diffLayout).toBe('split');
    act(() => useAppStore.getState().endColumnDrag());
    pressU();
    expect(useAppStore.getState().diffLayout).toBe('unified');
  });
});

// docs/design.md §59: the keys that act on the Review mode's (hidden) selected session stand down in
// the Develop mode; Help stays.
describe('GlobalShortcuts in the Develop mode', () => {
  beforeEach(() => act(() => useAppStore.setState({ appMode: 'develop' })));
  afterEach(() =>
    act(() =>
      useAppStore.setState({
        appMode: 'review',
        terminalOpen: false,
        developTerminalOpen: false,
        developTerminalSession: null,
        developDialogOpen: false,
        terminalNewTabPending: null,
        helpOpen: false,
      }),
    ),
  );

  const press = (init: KeyboardEventInit) =>
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });

  it('b, d, g, u and Ctrl+` do nothing', () => {
    const before = { ...useAppStore.getState() };
    for (const init of [{ key: 'b' }, { key: 'd' }, { key: 'h' }, { key: 'c' }, { key: 'u' }, { key: '`', ctrlKey: true }]) press(init);
    const after = useAppStore.getState();
    expect(after.sidebarPanel).toBe(before.sidebarPanel);
    expect(after.hideViewed).toBe(before.hideViewed);
    expect(after.diffLayout).toBe(before.diffLayout);
    expect(after.settingsOpen).toBe(before.settingsOpen);
    expect(after.terminalOpen).toBe(before.terminalOpen);
  });

  it('? still opens Help', () => {
    press({ key: '?' });
    expect(useAppStore.getState().helpOpen).toBe(true);
  });

  // docs/design.md §83: `,` opens and closes the settings popover in the Develop mode too (outside a text field).
  describe('`,`', () => {
    afterEach(() => act(() => useAppStore.setState({ settingsOpen: false, developDialogOpen: false })));

    it('toggles the settings popover', () => {
      press({ key: ',' });
      expect(useAppStore.getState().settingsOpen).toBe(true);
      press({ key: ',' });
      expect(useAppStore.getState().settingsOpen).toBe(false);
    });

    it('does nothing under a dialog that is in no store flag (aria-modal)', () => {
      const dialog = document.createElement('div');
      dialog.setAttribute('aria-modal', 'true');
      document.body.appendChild(dialog);
      press({ key: ',' });
      dialog.remove();
      expect(useAppStore.getState().settingsOpen).toBe(false);
      press({ key: ',' });
      expect(useAppStore.getState().settingsOpen).toBe(true);
    });

    it('does nothing while Setup covers the screens, in either mode', async () => {
      apiGet.mockImplementation((path) => (path === '/api/setup' ? Promise.resolve({ ready: false }) : new Promise(() => {})));
      // A fresh tree, so the setup answer is read.
      act(() => root.unmount());
      root = createRoot(container);
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(GlobalShortcuts)));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      press({ key: ',' });
      expect(useAppStore.getState().settingsOpen).toBe(false);
      act(() => useAppStore.setState({ appMode: 'review' }));
      press({ key: ',' });
      expect(useAppStore.getState().settingsOpen).toBe(false);
    });

    it('does nothing in a text field, with a modifier, or under Help or a Develop dialog', () => {
      const input = document.createElement('input');
      document.body.appendChild(input);
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: ',', bubbles: true, cancelable: true }));
      });
      input.remove();
      press({ key: ',', metaKey: true });
      act(() => useAppStore.setState({ helpOpen: true }));
      press({ key: ',' });
      act(() => useAppStore.setState({ helpOpen: false, developDialogOpen: true }));
      press({ key: ',' });
      expect(useAppStore.getState().settingsOpen).toBe(false);
    });
  });
});

// Issue #1167 (docs/design.md §68 「画面」): `b` opens and closes the Develop screen's right panel.
describe('GlobalShortcuts b in the Develop mode', () => {
  const press = (init: KeyboardEventInit = {}, target: EventTarget = window) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true, ...init }));
    });
  const state = () => useAppStore.getState();

  beforeEach(() =>
    act(() =>
      useAppStore.setState({
        appMode: 'develop',
        developPanelAvailable: true,
        developPanel: null,
        developLastPanel: 'conversation',
        developDialogOpen: false,
        helpOpen: false,
        sidebarPanel: 'files',
      }),
    ),
  );
  afterEach(() =>
    act(() =>
      useAppStore.setState({
        appMode: 'review',
        developPanelAvailable: false,
        developPanel: null,
        developLastPanel: 'reviewers',
        developDialogOpen: false,
        helpOpen: false,
        mergeSessionId: null,
        sidebarPanel: 'files',
      }),
    ),
  );

  it('opens the last panel, then closes it, and leaves the Review sidebar alone', () => {
    press();
    expect(state().developPanel).toBe('conversation');
    press();
    expect(state().developPanel).toBeNull();
    expect(state().developLastPanel).toBe('conversation');
    expect(state().sidebarPanel).toBe('files');
  });

  it('does nothing when the worktree has no pull request', () => {
    act(() => useAppStore.setState({ developPanelAvailable: false }));
    press();
    expect(state().developPanel).toBeNull();
  });

  it.each([
    ['Help', { helpOpen: true }],
    ['a Develop dialog', { developDialogOpen: true }],
    ['the merge dialog', { mergeSessionId: 7 }],
    ['a header button\'s confirmation', { prActionRequest: { sessionId: 7, action: 'draft' as const } }],
    ['the Conversation pop-out', { conversationDialogOpen: true }],
    ['a check run\'s dialog', { checkDialogRunId: 5 }],
  ])('does nothing while %s is open', (_name, open) => {
    act(() => useAppStore.setState(open));
    press();
    expect(state().developPanel).toBeNull();
    act(() => useAppStore.setState({ helpOpen: false, developDialogOpen: false, mergeSessionId: null, prActionRequest: null, conversationDialogOpen: false, checkDialogRunId: null }));
    press();
    expect(state().developPanel).toBe('conversation');
  });

  it('does nothing in a text field, or with a modifier', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    press({}, input);
    input.remove();
    press({ metaKey: true });
    press({ ctrlKey: true });
    expect(state().developPanel).toBeNull();
  });
});

// docs/design.md §59 「ターミナル」: Ctrl+` and the tab / split keys work in the Develop mode, aimed at the
// worktree the Develop screen reports, with the Develop mode's own flag.
describe('GlobalShortcuts terminal keys in the Develop mode', () => {
  const press = (init: KeyboardEventInit) =>
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });
  const ctrlBackquote = { key: '`', code: 'Backquote', ctrlKey: true };
  const ctrlShiftBackquote = { key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true };

  beforeEach(() =>
    act(() =>
      useAppStore.setState({
        appMode: 'develop',
        selectedSessionId: 1,
        developTerminalSession: 7,
        developDialogOpen: false,
        terminalOpen: false,
        developTerminalOpen: false,
        terminalNewTabPending: null,
        helpOpen: false,
      }),
    ),
  );
  afterEach(() =>
    act(() =>
      useAppStore.setState({
        appMode: 'review',
        terminalOpen: false,
        developTerminalOpen: false,
        developTerminalSession: null,
        developDialogOpen: false,
        terminalNewTabPending: null,
        helpOpen: false,
      }),
    ),
  );

  it('Ctrl+` opens and closes the Develop terminal, and leaves the Review one alone', () => {
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(true);
    expect(useAppStore.getState().terminalOpen).toBe(false);
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
  });

  it('is independent of the Review terminal being open', () => {
    act(() => useAppStore.getState().setTerminalOpen(true));
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(true);
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    expect(useAppStore.getState().terminalOpen).toBe(true);
  });

  it('Ctrl+Shift+` on a closed terminal opens it and asks for a new tab for the Develop worktree', () => {
    press(ctrlShiftBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(true);
    expect(useAppStore.getState().terminalNewTabPending).toBe(7);
    expect(useAppStore.getState().terminalOpen).toBe(false);
  });

  it('does nothing with no worktree to aim at (none chosen, being made)', () => {
    act(() => useAppStore.setState({ developTerminalSession: null }));
    press(ctrlBackquote);
    press(ctrlShiftBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });

  it('does nothing while a New worktree / delete dialog or Help is open', () => {
    act(() => useAppStore.setState({ developDialogOpen: true }));
    press(ctrlBackquote);
    press(ctrlShiftBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
    act(() => useAppStore.setState({ developDialogOpen: false, helpOpen: true }));
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    act(() => useAppStore.setState({ helpOpen: false }));
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(true);
  });

  it('runs the tab / split commands on the open Develop terminal, and not while it is closed', () => {
    const run = vi.fn();
    const unregister = registerTerminalCommands(run);
    press({ key: '\\', code: 'Backslash', metaKey: true });
    expect(run).not.toHaveBeenCalled();
    act(() => useAppStore.getState().setDevelopTerminalOpen(true));
    press({ key: '\\', code: 'Backslash', metaKey: true });
    expect(run).toHaveBeenCalledWith('split');
    unregister();
  });

  it('does nothing while the Setup dialog (opened from the … menu) or the review dialog is open', () => {
    act(() => useAppStore.setState({ setupOpen: true }));
    press(ctrlBackquote);
    press(ctrlShiftBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
    act(() => useAppStore.setState({ setupOpen: false, reviewOpen: true }));
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    act(() => useAppStore.setState({ reviewOpen: false }));
    press(ctrlBackquote);
    expect(useAppStore.getState().developTerminalOpen).toBe(true);
  });

  it('the Review mode ignores the Develop state', () => {
    act(() => useAppStore.setState({ appMode: 'review', developTerminalSession: 7, developDialogOpen: true }));
    press(ctrlBackquote);
    expect(useAppStore.getState().terminalOpen).toBe(true);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
  });
});
