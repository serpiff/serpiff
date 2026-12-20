// @vitest-environment happy-dom
//
// The footer's left (Issue #743, docs/design.md §38 「左: いま何を見ているか」): base…head and SHA (the SHA
// copies), Synced (30 s redraw, Auto-update off, Not synced yet), the language servers and Preparing.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BRANCH_INFO, LSP_STATUS, SESSION_INFO, lspStatusWith } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { LspStatusResponse, SessionInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { DiffFooterLeft, SYNCED_TICK_MS } from './DiffFooterLeft';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Every language off (`lspStatusWith` changes TypeScript only). */
const ALL_OFF: LspStatusResponse = {
  ...LSP_STATUS,
  languages: Object.fromEntries(Object.entries(LSP_STATUS.languages).map(([id, l]) => [id, { ...l, state: 'off' as const }])),
};

const NOW = new Date('2026-10-13T12:00:00Z');
const FULL_SHA = SESSION_INFO.head_sha;
const PR_NUMBER = SESSION_INFO.kind.type === 'pull_request' ? SESSION_INFO.kind.number : 0;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function mount(info: SessionInfo, opts: { sha?: string; lsp?: LspStatusResponse; files?: string[]; onOpenSetupLog?: () => void } = {}) {
  // A fresh tree per call: the query observers are bound to the client they first saw.
  await act(async () => root.render(null));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(info.id), opts.lsp ?? LSP_STATUS);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(DiffFooterLeft, {
          sessionId: info.id,
          info,
          sha: opts.sha ?? info.head_sha,
          filePaths: opts.files ?? ['a.ts', 'b.go'],
          onOpenSetupLog: opts.onOpenSetupLog,
        }),
      ),
    );
  });
}

const text = () => container.textContent ?? '';
const shaButton = () => container.querySelector<HTMLButtonElement>('button[title^="Copy "]')!;
const seps = () => container.querySelectorAll('[data-footer-sep]').length;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ toasts: [], polledAt: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('a session without a worktree (docs/design.md §42)', () => {
  it('shows Preparing worktree… while its own slot is being assigned, even with the language servers off', async () => {
    await mount({ ...SESSION_INFO, worktree_status: 'preparing', worktree_path: '' }, { lsp: { ...ALL_OFF, enabled: false } });
    expect(text()).toContain('Preparing worktree…');
  });

  it('shows No worktree for an unassigned session, in place of the language servers', async () => {
    await mount({ ...SESSION_INFO, worktree_status: 'unassigned', worktree_path: '' });
    expect(text()).toContain('No worktree');
    expect(text()).not.toContain('Preparing worktree…');
    expect(container.querySelector('[role="group"][aria-label="Language servers"]')).toBeNull();
  });

  it('shows No worktree from lsp/status worktree_unassigned too', async () => {
    await mount(SESSION_INFO, { lsp: { ...LSP_STATUS, worktree_unassigned: true } });
    expect(text()).toContain('No worktree');
  });
});

describe('base…head and SHA', () => {
  it('shows main…head_label and the 7-digit SHA for a PR', async () => {
    await mount({ ...SESSION_INFO, base_ref: 'origin/main', head_label: 'mika-dev/storybook' });
    expect(text()).toContain('main…mika-dev/storybook' + FULL_SHA.slice(0, 7));
    expect(text()).not.toContain('origin/');
  });

  it('falls back to #<number> while head_label is null', async () => {
    await mount({ ...SESSION_INFO, head_label: null });
    expect(text()).toContain(`main…#${PR_NUMBER}`);
  });

  it('shows the branch name of a local_branch session', async () => {
    await mount(BRANCH_INFO);
    expect(text()).toContain('main…noi/i394-storybook');
  });

  it('shows the given SHA (a selected commit)', async () => {
    const sha = '7d1e0b94a2c35f68e0d9b1c4a7f3e2d5c6b8a901';
    await mount(SESSION_INFO, { sha });
    expect(shaButton().textContent).toBe('7d1e0b9');
    expect(shaButton().getAttribute('aria-label')).toBe('Copy commit SHA 7d1e0b9');
  });

  it('copies the whole SHA and toasts it', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await mount(SESSION_INFO);
    await act(async () => shaButton().click());
    expect(writeText).toHaveBeenCalledWith(FULL_SHA);
    expect(useAppStore.getState().toasts.map((t) => t.text)).toEqual([`Copied ${FULL_SHA}`]);
  });
});

describe('Synced', () => {
  it('shows a relative time with the absolute time as the title, redrawn every 30 s', async () => {
    await mount({ ...SESSION_INFO, polled_at: '2026-10-13T11:58:30Z' });
    expect(text()).toContain('Synced 1m ago');
    const el = [...container.querySelectorAll('span')].find((e) => e.textContent?.startsWith('Synced'))!;
    expect(el.getAttribute('title')).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(SYNCED_TICK_MS * 2);
    });
    expect(text()).toContain('Synced 2m ago');
  });

  it('shows the newer of the session time and a pushed one, without the session query changing', async () => {
    await mount({ ...SESSION_INFO, polled_at: '2026-10-13T11:50:00Z' });
    expect(text()).toContain('Synced 10m ago');
    await act(async () => useAppStore.getState().notePolled(SESSION_INFO.id, '2026-10-13T11:59:00Z'));
    expect(text()).toContain('Synced 1m ago');
    // Dropping the pushed time (a reconnect) falls back to the session's own.
    await act(async () => useAppStore.getState().forgetPolled(SESSION_INFO.id));
    expect(text()).toContain('Synced 10m ago');
  });

  it('says Not synced yet for null and Auto-update off when the poller does not follow', async () => {
    await mount({ ...SESSION_INFO, polled_at: null });
    expect(text()).toContain('Not synced yet');
    await mount({ ...SESSION_INFO, auto_update: false, polled_at: '2026-10-13T11:58:30Z' });
    expect(text()).toContain('Auto-update off');
    expect(text()).not.toContain('Synced');
  });
});

describe('language servers', () => {
  const title = (name: string) => container.querySelector(`[role="img"][aria-label^="${name}:"]`)?.getAttribute('title') ?? null;

  it('shows the listed languages with their state and reason on hover', async () => {
    await mount(SESSION_INFO, { lsp: lspStatusWith('failed', 'exited with code 1') });
    expect(text()).toContain('TypeScript');
    expect(text()).toContain('Go');
    expect(title('TypeScript')).toBe('TypeScript: failed (exited with code 1)');
    expect(title('Go')).toBe('Go: ready');
  });

  it('lists the languages of the diff files or neither off nor untrusted, and no column at all when there are none', async () => {
    const off = ALL_OFF;
    await mount(SESSION_INFO, { lsp: off, files: ['x.ts'] });
    expect(text()).toContain('TypeScript');
    expect(text()).not.toContain('Go');
    await mount(SESSION_INFO, { lsp: off, files: ['README.md'] });
    expect(container.querySelector('[role="group"]')).toBeNull();
    await mount(SESSION_INFO, { lsp: { ...LSP_STATUS, enabled: false } });
    expect(container.querySelector('[role="group"]')).toBeNull();
  });

  it('marks untrusted with a lock, and starting with a ring', async () => {
    await mount(SESSION_INFO, { lsp: lspStatusWith('untrusted') });
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    await mount(SESSION_INFO, { lsp: lspStatusWith('starting') });
    expect(container.querySelectorAll('svg')).toHaveLength(0);
    expect(title('TypeScript')).toBe('TypeScript: starting');
  });

  it('shows one Preparing worktree… in place of the languages while preparing', async () => {
    await mount(SESSION_INFO, { lsp: { ...lspStatusWith('starting'), preparing: true } });
    expect(text()).toContain('Preparing worktree…');
    expect(text()).not.toContain('TypeScript');
    expect(container.querySelector('[aria-label="Preparing worktree"]')).not.toBeNull();
  });

  it('is not a button', async () => {
    await mount(SESSION_INFO);
    expect(container.querySelectorAll('button')).toHaveLength(1); // the SHA only
  });
});

describe('separators', () => {
  const lsp = LSP_STATUS;
  const noLsp = ALL_OFF;
  it('goes between all three when everything is drawn', async () => {
    await mount(SESSION_INFO, { lsp });
    expect(seps()).toBe(2);
  });
  it('has just one when only the ref and Synced are drawn', async () => {
    await mount(SESSION_INFO, { lsp: noLsp, files: ['README.md'] });
    expect(seps()).toBe(1);
    const last = container.lastElementChild!;
    expect(last.hasAttribute('data-footer-sep')).toBe(false);
  });
});

describe('Running setup script… (Issue #416, docs/design.md §39)', () => {
  const running = { ...SESSION_INFO, setup: { status: 'running' as const, exit_code: null, reason: null, finished_at: null } };

  it('takes the place of the languages while the script runs', async () => {
    await mount(running);
    expect(text()).toContain('Running setup script…');
    expect(text()).not.toContain('TypeScript');
    expect(container.querySelector('[aria-label="Running setup script"]')).not.toBeNull();
  });

  it('is a button that opens the log', async () => {
    const onOpenSetupLog = vi.fn();
    await act(async () => root.render(null));
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.lspStatus(running.id), LSP_STATUS);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(DiffFooterLeft, { sessionId: running.id, info: running, sha: running.head_sha, filePaths: ['a.ts'], onOpenSetupLog }),
        ),
      );
    });
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Running setup script"]')!.click());
    expect(onOpenSetupLog).toHaveBeenCalledTimes(1);
  });

  // docs/design.md §96: over remote access the log cannot be opened, so the words stand without a button.
  it('is plain text, not a button, over remote access', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    try {
      await mount(running, { onOpenSetupLog: vi.fn() });
      expect(text()).toContain('Running setup script…');
      expect(container.querySelector('button[aria-label="Running setup script"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('has aria-haspopup=dialog', async () => {
    await mount(running, { onOpenSetupLog: vi.fn() });
    expect(container.querySelector('button[aria-label="Running setup script"]')!.getAttribute('aria-haspopup')).toBe('dialog');
  });

  it('keeps the languages while a commit is selected (its servers do not wait for the script)', async () => {
    const sha = 'c'.repeat(40);
    await act(async () => root.render(null));
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.commitLspStatus(running.id, sha), LSP_STATUS);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            DiffSourceProvider,
            { readOnly: true, commit: sha } as ComponentProps<typeof DiffSourceProvider>,
            createElement(DiffFooterLeft, { sessionId: running.id, info: running, sha, filePaths: ['a.ts'] }),
          ),
        ),
      );
    });
    expect(text()).not.toContain('Running setup script');
    expect(text()).toContain('TypeScript');
  });

  it('gives way to the languages once it has ended, however it ended', async () => {
    for (const status of ['succeeded', 'failed', 'canceled'] as const) {
      await mount({ ...SESSION_INFO, setup: { status, exit_code: status === 'failed' ? 1 : null, reason: null, finished_at: '2026-10-13T11:59:00Z' } });
      expect(text()).not.toContain('Running setup script');
      expect(text()).toContain('TypeScript');
    }
  });

  it('shows Preparing worktree… first when a commit worktree is being prepared at the same time', async () => {
    await mount(running, { lsp: { ...lspStatusWith('starting'), preparing: true } });
    expect(text()).toContain('Preparing worktree…');
    expect(text()).not.toContain('Running setup script');
  });
});

describe('in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('words the SHA button and Synced', async () => {
    await mount({ ...SESSION_INFO, polled_at: '2026-10-13T11:58:30Z' });
    expect(text()).toContain('最終同期：1分前');
    const sha = container.querySelector('button[aria-label^="コミットのSHA"]')!;
    expect(sha.getAttribute('aria-label')).toBe('コミットのSHA（3f9a1c2）をコピー');
    expect(sha.getAttribute('title')).toBe(`${FULL_SHA}をコピー`);
    await mount({ ...SESSION_INFO, polled_at: null });
    expect(text()).toContain('まだ同期されていません');
    await mount({ ...SESSION_INFO, auto_update: false });
    expect(text()).toContain('自動更新オフ');
  });

  it('words the language servers and the worktree states', async () => {
    await mount(SESSION_INFO, { lsp: lspStatusWith('failed', 'exited with code 1') });
    expect(container.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe('言語サーバー');
    expect(container.querySelector('[role="img"][aria-label^="TypeScript"]')!.getAttribute('title')).toBe('TypeScript：失敗（exited with code 1）');
    await mount(SESSION_INFO, { lsp: { ...lspStatusWith('starting'), preparing: true } });
    expect(text()).toContain('ワークツリーを準備しています…');
    await mount({ ...SESSION_INFO, worktree_status: 'unassigned', worktree_path: '' });
    expect(text()).toContain('ワークツリーがありません');
    await mount({ ...SESSION_INFO, setup: { status: 'running' } as never }, { onOpenSetupLog: () => {} });
    expect(container.querySelector('button[title="セットアップスクリプトを実行しています。ログを表示"]')).not.toBeNull();
  });
});
