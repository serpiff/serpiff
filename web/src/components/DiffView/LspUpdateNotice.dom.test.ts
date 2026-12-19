// @vitest-environment happy-dom
//
// The footer's "a newer language server is available" row (Issue #1033, docs/design.md §8 「入っている言語
// サーバーの更新」 → 画面): its text and description, `Later`, and `Update…` with the shared install step in a
// popover. Rendered through `NoticesOverflowChip`, the way the footer does.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LspInstallPlan, SessionInfo } from '../../api/types';
import { headerNotices } from '../../lib/headerNotices';
import type { Notice } from '../../lib/headerNotices';
import type { LspUpdateNoticeLanguage } from '../../lib/lspUpdateNotice';
import { useAppStore } from '../../store';
import { NoticesOverflowChip } from './NoticesOverflowChip';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

const runUpdate = vi.fn<(qc: unknown, id: string, update: unknown) => Promise<void>>();
vi.mock('../../lib/lspInstall', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lspInstall')>()),
  runLspUpdate: (qc: unknown, id: string, update: unknown) => runUpdate(qc, id, update),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GO_PLAN: LspInstallPlan = {
  command: 'go install golang.org/x/tools/gopls@latest',
  tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.25.3' },
  target_dir: '/Users/me/go/bin',
};

const UPDATE = { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null };
const GO: LspUpdateNoticeLanguage = {
  id: 'go',
  name: 'Go',
  server: 'gopls',
  current: 'v0.23.0',
  latest: 'v0.24.0',
  configuredCommand: null,
  update: UPDATE,
};
const RUST: LspUpdateNoticeLanguage = {
  id: 'rust',
  name: 'Rust',
  server: 'rust-analyzer',
  current: '1.97.0',
  latest: '1.98.1',
  configuredCommand: null,
  update: { command: 'rustup update stable', latest: '1.98.1', note: 'rust_toolchain' },
};
const QUIET = { state: 'clean' as const, error: null, enabled: false, longPending: false };

let container: HTMLDivElement;
let root: Root;
let pane: HTMLDivElement;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

async function mount(languages: LspUpdateNoticeLanguage[], uiLang = 'en', override?: (n: Notice) => Notice) {
  const notices = headerNotices(uiLang, 'ok', 'open', QUIET, null, null, [], [], [], null, null, null, null, [], null, languages).map(
    (n) => (override ? override(n) : n),
  );
  const diffPaneRef = createRef<HTMLElement>() as { current: HTMLElement | null };
  diffPaneRef.current = pane;
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(NoticesOverflowChip, {
          notices,
          info: {} as SessionInfo,
          connectionStatus: 'open',
          commentsErrorMessage: null,
          sessionErrorMessage: null,
          onRetrySession: () => Promise.resolve(),
          missingLanguages: [],
          untrustedLanguages: [],
          updateLanguages: languages,
          sessionId: 1,
          lspTrustAuthorValue: null,
          onDismissLspLanguage: () => {},
          onCheckAgainLsp: async () => true,
          onKeepOffLspTrust: () => {},
          diffPaneRef,
        }),
      ),
    );
  });
}

const chip = () => container.querySelector('button[aria-haspopup="dialog"]') as HTMLButtonElement;
const list = () => container.querySelector('[role="dialog"]') as HTMLElement;
const titled = (title: string) => [...container.querySelectorAll('button')].find((b) => b.title === title) as HTMLButtonElement;
const openList = () => act(async () => chip().click());

beforeEach(() => {
  useAppStore.setState({ ...useAppStore.getInitialState(), language: 'en' }, true);
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/lsp/go/install-plan') return GO_PLAN;
    if (path === '/api/lsp/rust/install-plan') return { command: 'rustup component add rust-analyzer', tool: { name: 'rustup', path: null, version: '1.29.0' }, target_dir: null };
    throw new Error(`unexpected GET ${path}`);
  });
  runUpdate.mockReset();
  pane = document.createElement('div');
  pane.tabIndex = -1;
  document.body.appendChild(pane);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  pane.remove();
});

describe('the lspUpdate row', () => {
  it('counts in N as updates, in the info colour, and reads <server> <new> is available with what is installed under it', async () => {
    await mount([GO, RUST]);
    expect(chip().textContent).toBe('2');
    expect(chip().getAttribute('aria-label')).toBe('2 updates');
    expect(chip().className).toContain('noticeInfo');
    // Nothing to ask attention for: it does not jump.
    expect(chip().className).not.toContain('chipJump');
    await openList();
    expect(list().textContent).toContain('gopls v0.24.0 is available');
    expect(list().textContent).toContain('Go: v0.23.0 installed');
    expect(list().textContent).toContain('rust-analyzer 1.98.1 is available');
    expect(titled('Later')).toBeDefined();
    expect(titled('Later').getAttribute('aria-label')).toBe('Later: hide the gopls update until next launch');
    expect(titled('Update…').getAttribute('aria-label')).toBe('Update gopls');
  });

  it('is warn-coloured as soon as a warning is in the list too', async () => {
    const notices: Notice[] = [{ key: 'newCommits', text: 'New commits', tone: 'warn' }];
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(NoticesOverflowChip, {
            notices: [...notices, { key: 'lspUpdate', lang: 'go', text: 'gopls v0.24.0 is available', tone: 'info' }],
            info: {} as SessionInfo,
            connectionStatus: 'open',
            commentsErrorMessage: null,
            sessionErrorMessage: null,
            onRetrySession: () => Promise.resolve(),
            missingLanguages: [],
            untrustedLanguages: [],
            updateLanguages: [GO],
            sessionId: 1,
            lspTrustAuthorValue: null,
            onDismissLspLanguage: () => {},
            onCheckAgainLsp: async () => true,
            onKeepOffLspTrust: () => {},
            diffPaneRef: { current: pane },
          }),
        ),
      );
    });
    expect(chip().className).toContain('noticeWarn');
    expect(chip().className).toContain('chipJump');
    expect(chip().getAttribute('aria-label')).toBe('1 warnings, 1 updates');
  });

  it('Later remembers (language, version) in the store and takes the row out for that version', async () => {
    await mount([GO]);
    await openList();
    await act(async () => titled('Later').click());
    expect(useAppStore.getState().lspUpdateLater).toEqual({ go: 'v0.24.0' });
  });

  it('Update… starts the confirm step in a popover: command, tool, restart note and the note', async () => {
    await mount([RUST]);
    await openList();
    await act(async () => titled('Update…').click());
    await settle();
    expect(useAppStore.getState().lspInstall.rust).toEqual({ status: 'confirm', update: RUST.update });
    const popover = container.querySelector('[aria-label="Language server update"]') as HTMLElement;
    expect(popover.textContent).toContain('rustup update stable');
    expect(popover.textContent).toContain('rustup (1.29.0)');
    expect(popover.textContent).toContain('Running rust-analyzer servers restart after the update.');
    expect(popover.textContent).toContain('rustc and cargo are updated too.');
    expect(popover.textContent).not.toContain('Installs to');
    expect([...popover.querySelectorAll('button')].map((b) => b.textContent).filter(Boolean)).toEqual(['Cancel', 'Update']);
  });

  it('Update runs the update with the state\'s update info', async () => {
    await mount([GO]);
    await openList();
    await act(async () => titled('Update…').click());
    await settle();
    const popover = container.querySelector('[aria-label="Language server update"]') as HTMLElement;
    const run = [...popover.querySelectorAll('button')].find((b) => b.textContent === 'Update')!;
    await act(async () => run.click());
    expect(runUpdate).toHaveBeenCalledWith(expect.anything(), 'go', UPDATE);
  });

  it('Cancel drops the state and closes the popover', async () => {
    await mount([GO]);
    await openList();
    await act(async () => titled('Update…').click());
    await settle();
    const cancel = [...container.querySelectorAll('[aria-label="Language server update"] button')].find((b) => b.textContent === 'Cancel')!;
    await act(async () => (cancel as HTMLButtonElement).click());
    expect(useAppStore.getState().lspInstall.go).toBeUndefined();
    expect(container.querySelector('[aria-label="Language server update"]')).toBeNull();
    // Update… is closed and has the focus back, not <body>.
    expect(titled('Update…').getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(titled('Update…'));
  });

  it('does not open by itself when an update for the language starts from elsewhere after a Cancel', async () => {
    await mount([GO]);
    await openList();
    await act(async () => titled('Update…').click());
    await settle();
    const cancel = [...container.querySelectorAll('[aria-label="Language server update"] button')].find((b) => b.textContent === 'Cancel')!;
    await act(async () => (cancel as HTMLButtonElement).click());
    await act(async () => useAppStore.getState().setLspInstallState('go', { status: 'confirm', update: UPDATE }));
    expect(container.querySelector('[aria-label="Language server update"]')).toBeNull();
    expect(titled('Update…').getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps Later for a confirm step left by Setup, and for a failure; Later then drops the state too', async () => {
    useAppStore.getState().setLspInstallState('go', { status: 'confirm', update: UPDATE });
    await mount([GO]);
    await openList();
    expect(titled('Later')).toBeDefined();
    await act(async () => titled('Later').click());
    expect(useAppStore.getState().lspInstall.go).toBeUndefined();
    expect(useAppStore.getState().lspUpdateLater).toEqual({ go: 'v0.24.0' });
    const failed = { status: 'error' as const, exitCode: 1, outputTail: '', timedOut: false, update: UPDATE };
    await act(async () => useAppStore.getState().setLspInstallState('go', failed));
    await mount([GO], 'en', (n) => n);
    expect(titled('Later')).toBeDefined();
    await act(async () => useAppStore.getState().setLspInstallState('go', { status: 'success', update: UPDATE }));
    expect(titled('Later')).toBeUndefined();
  });

  it('Update… starts an update even while an install of the same language shows its success', async () => {
    useAppStore.getState().setLspInstallState('go', { status: 'success' });
    await mount([GO]);
    await openList();
    await act(async () => titled('Update…').click());
    await settle();
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'confirm', update: UPDATE });
    expect(container.querySelector('[aria-label="Language server update"]')).not.toBeNull();
  });

  it('does not replace a running install of the same language when Update… is pressed', async () => {
    useAppStore.getState().setLspInstallState('go', { status: 'running' });
    await mount([GO]);
    await openList();
    await act(async () => titled('Update…').click());
    await settle();
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'running' });
    expect(container.querySelector('[aria-label="Language server update"]')).toBeNull();
    // And it is not a row to put off either.
    expect(titled('Later')).toBeUndefined();
  });

  it('shows the configured command in the confirm step', async () => {
    await mount([{ ...GO, configuredCommand: '/opt/tools/gopls' }]);
    await openList();
    await act(async () => titled('Update…').click());
    await settle();
    const text = container.querySelector('[aria-label="Language server update"]')!.textContent!;
    expect(text).toContain('Configured command');
    expect(text).toContain('/opt/tools/gopls');
  });

  it('has no Later while an update is under way, and Update… opens its popover again without restarting it', async () => {
    useAppStore.getState().setLspInstallState('go', { status: 'running', update: UPDATE });
    await mount([GO], 'en', (n) => (n.key === 'lspUpdate' ? { ...n, text: 'Updating gopls' } : n));
    await openList();
    expect(list().textContent).toContain('Updating gopls');
    expect(titled('Later')).toBeUndefined();
    await act(async () => titled('Update…').click());
    await settle();
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'running', update: UPDATE });
    expect(container.querySelector('[aria-label="Language server update"]')!.textContent).toContain(`Running ${UPDATE.command}`);
  });

  it('is worded in Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    await mount([GO], 'ja');
    expect(chip().getAttribute('aria-label')).toBe('更新1件');
    await openList();
    expect(list().textContent).toContain('gopls v0.24.0が利用できます');
    expect(list().textContent).toContain('Go：v0.23.0が入っています');
    expect(titled('後で').getAttribute('aria-label')).toBe('後で：goplsの更新を次の起動まで隠す');
    await act(async () => titled('更新…').click());
    await settle();
    const popover = container.querySelector('[aria-label="言語サーバーの更新"]') as HTMLElement;
    expect(popover.textContent).toContain('動いているgoplsは更新の後に起動し直します');
    expect([...popover.querySelectorAll('button')].map((b) => b.textContent).filter(Boolean)).toEqual(['キャンセル', '更新']);
  });
});
