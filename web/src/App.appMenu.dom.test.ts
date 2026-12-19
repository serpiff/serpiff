// @vitest-environment happy-dom
//
// The "…" button at the right end of the home screen's header and of the Develop header (docs/design.md §18
// 「手動」, §7 「「…」メニュー」, §59): Setup… and Keyboard shortcuts only, the focus back on "…" when the dialog or
// the menu closes, and never on the automatic Setup screen.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETUP_OK } from '../.storybook/fixtures';
import { App } from './App';
import { useAppStore } from './store';

const setup = vi.hoisted(() => ({ ready: true, withWorktree: false }));
const WORKTREE = {
  id: 1,
  repo_id: 1,
  kind: { type: 'local_branch', name: 'noi/fix-login' },
  title: null,
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  merge_base_sha: 'b'.repeat(40),
  worktree_path: '/d/serpiff/fix-login',
  worktree_mode: 'develop',
  develop: true,
  branch_pr: null,
  created_at: '2026-09-01T09:00:00Z',
  updated_at: '2026-09-01T09:00:00Z',
  last_opened_at: '2026-09-01T09:00:00Z',
  remote_head: null,
  review_state: null,
  pr_state: null,
  head_label: null,
  setup: null,
};
const REPO = {
  id: 1,
  path: '/r',
  owner: 'noi',
  name: 'serpiff',
  worktree_root: null,
  created_at: '2026-09-01T09:00:00Z',
  effective_worktree_root: '/w',
  develop_worktree_dir: '/d/serpiff',
  develop_worktree_dir_display: '~/d/serpiff',
  clone_branch: null,
  clone_session_id: null,
  clone_missing: false,
  display_path: '/r',
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
};
// The chat and the terminal are their own screens (WebSockets, xterm); here only that something with a focusable
// control is mounted next to the header matters.
vi.mock('./components/ClaudeChat/ClaudeChat', () => ({
  ClaudeChat: () => createElement('textarea', { 'data-chat-input': '' }),
}));
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => {
    if (path === '/api/setup') return Promise.resolve({ ...SETUP_OK, ready: setup.ready });
    if (path === '/api/repos') return Promise.resolve(setup.withWorktree ? [REPO] : []);
    if (path === '/api/sessions') return Promise.resolve(setup.withWorktree ? [WORKTREE] : []);
    if (path === '/api/develop/status') return Promise.resolve([]);
    return new Promise(() => {});
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(App)));
  });
  await settle();
}

const more = () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
const menu = () => container.querySelector('[role="menu"]');
const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const row = (label: string) => rows().find((b) => b.textContent!.startsWith(label))!;
const escape = () =>
  act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  setup.ready = true;
  setup.withWorktree = false;
  useAppStore.setState({ ...useAppStore.getInitialState(), selectedSessionId: null, appMode: 'review' });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  useAppStore.setState({ ...useAppStore.getInitialState() });
});

describe.each([
  ['the home screen', 'review'],
  ['the Develop screen with no worktree', 'develop'],
] as const)('%s', (_name, mode) => {
  beforeEach(async () => {
    useAppStore.setState({ appMode: mode });
    await mount();
  });

  it('has the … button with the menu of Setup… and Keyboard shortcuts', async () => {
    expect(more()).not.toBeNull();
    expect(more()!.getAttribute('aria-haspopup')).toBe('menu');
    expect(more()!.getAttribute('aria-expanded')).toBe('false');
    await act(async () => more()!.click());
    expect(more()!.getAttribute('aria-expanded')).toBe('true');
    // The home screen's menu also has `Connect from phone…` (docs/design.md §91); the Develop screen's does not.
    expect(rows().map((b) => b.textContent)).toEqual(mode === 'review' ? ['Connect from phone…', 'Setup…', 'Keyboard shortcuts?'] : ['Setup…', 'Keyboard shortcuts?']);
  });

  it('Setup… opens the Setup dialog and closes the menu; the focus returns to … when it is closed', async () => {
    await act(async () => more()!.click());
    await act(async () => row('Setup…').click());
    expect(useAppStore.getState().setupOpen).toBe(true);
    expect(menu()).toBeNull();
    await escape();
    expect(useAppStore.getState().setupOpen).toBe(false);
    expect(document.activeElement).toBe(more());
  });

  it('Keyboard shortcuts opens the help; the focus returns to … when it is closed', async () => {
    await act(async () => more()!.click());
    await act(async () => row('Keyboard shortcuts').click());
    expect(useAppStore.getState().helpOpen).toBe(true);
    expect(menu()).toBeNull();
    await escape();
    expect(useAppStore.getState().helpOpen).toBe(false);
    expect(document.activeElement).toBe(more());
  });

  it('Escape closes the menu and gives the focus back to …', async () => {
    await act(async () => more()!.click());
    expect(menu()).not.toBeNull();
    await escape();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(more());
  });

  // Focus must be on "…" first: a dialog taking the focus from a row would close the menu through its own focusout,
  // which is not what this is about (the real case: Shift+Tab from the first row back to "…" keeps the menu open).
  it('closes when the help opens from outside (the ? key) while the menu stays open', async () => {
    await act(async () => more()!.click());
    await act(async () => more()!.focus());
    expect(menu()).not.toBeNull();
    await act(async () => useAppStore.getState().setHelpOpen(true));
    expect(menu()).toBeNull();
  });

  it('closes when Setup opens from outside while the menu stays open', async () => {
    await act(async () => more()!.click());
    await act(async () => more()!.focus());
    expect(menu()).not.toBeNull();
    await act(async () => useAppStore.getState().setSetupOpen(true));
    expect(menu()).toBeNull();
  });

  // docs/design.md §83: the settings popover (`,`) must not stack on the menu.
  it('closes when the settings open from outside (the , key) while the menu stays open', async () => {
    await act(async () => more()!.click());
    expect(menu()).not.toBeNull();
    await act(async () => useAppStore.getState().setSettingsOpen(true));
    expect(menu()).toBeNull();
    await act(async () => useAppStore.getState().setSettingsOpen(false));
  });
});

describe('Connect from phone… (docs/design.md §91)', () => {
  it('on the home screen opens the dialog, which is drawn once, and closes the menu', async () => {
    await mount();
    await act(async () => more()!.click());
    await act(async () => row('Connect from phone…').click());
    expect(useAppStore.getState().remoteAccessOpen).toBe(true);
    expect(menu()).toBeNull();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.body.textContent).toContain('Accept connections from phones');
    await escape();
    expect(useAppStore.getState().remoteAccessOpen).toBe(false);
    expect(document.activeElement).toBe(more());
  });

  it('is not in the menu on a phone\'s page', async () => {
    vi.stubGlobal('location', { ...location, hostname: 'mac.tail1.ts.net' });
    await mount();
    await act(async () => more()!.click());
    // 「通知…」 (§97) is the phone's own row.
    expect(rows().map((b) => b.textContent)).toEqual(['Notifications…', 'Keyboard shortcuts?']);
    await act(async () => rows()[0]!.click());
    expect(useAppStore.getState().pushSheetOpen).toBe(true);
    expect(menu()).toBeNull();
  });
});

describe('the automatic Setup screen', () => {
  it.each(['review', 'develop'] as const)('has no … button in the %s mode', async (mode) => {
    setup.ready = false;
    useAppStore.setState({ appMode: mode });
    await mount();
    expect(more()).toBeNull();
  });
});

// The Develop screen with a worktree open: the chat is mounted, and the dialogs still give the focus back to "…".
describe('the Develop screen with a worktree open', () => {
  it.each([
    ['Keyboard shortcuts', 'helpOpen'],
    ['Setup…', 'setupOpen'],
  ] as const)('%s from the … menu gives the focus back to … when Escape closes it', async (label, flag) => {
    setup.withWorktree = true;
    useAppStore.setState({ appMode: 'develop', developSessionId: 1 });
    await mount();
    expect(container.querySelector('textarea[data-chat-input]')).not.toBeNull();
    await act(async () => more()!.click());
    await act(async () => row(label).click());
    expect(useAppStore.getState()[flag]).toBe(true);
    await escape();
    expect(useAppStore.getState()[flag]).toBe(false);
    expect(document.activeElement).toBe(more());
  });
});
