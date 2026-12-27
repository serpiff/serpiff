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

import { BRANCH_INFO, LSP_STATUS, SESSION_INFO, SETUP_OK, lspStatusWith } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { LspLanguageStatus, LspStatusResponse, SessionInfo } from '../../api/types';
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

async function mount(info: SessionInfo, opts: { sha?: string; lsp?: LspStatusResponse; files?: string[]; onOpenSetupLog?: () => void; diffPane?: HTMLElement } = {}) {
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
          diffPaneRef: { current: opts.diffPane ?? null },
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
  const title = (name: string) => container.querySelector(`button[aria-label^="${name}:"]`)?.getAttribute('title') ?? null;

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

  it('marks untrusted with a lock, and starting with a ring and the word', async () => {
    await mount(SESSION_INFO, { lsp: lspStatusWith('untrusted') });
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    await mount(SESSION_INFO, { lsp: lspStatusWith('starting') });
    expect(container.querySelectorAll('svg')).toHaveLength(1); // the turning ring
    expect(container.querySelector('button[aria-label^="TypeScript:"]')!.textContent).toBe('TypeScriptstarting');
    expect(title('TypeScript')).toBe('TypeScript: starting');
  });

  it('shows one Preparing worktree… in place of the languages while preparing', async () => {
    await mount(SESSION_INFO, { lsp: { ...lspStatusWith('starting'), preparing: true } });
    expect(text()).toContain('Preparing worktree…');
    expect(text()).not.toContain('TypeScript');
    expect(container.querySelector('[aria-label="Preparing worktree"]')).not.toBeNull();
  });

  it('draws each language as a button that opens a dialog', async () => {
    await mount(SESSION_INFO);
    const buttons = [...container.querySelectorAll('button[aria-haspopup="dialog"]')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Go', 'TypeScript']);
    expect(buttons.map((b) => b.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
  });
});

/** The fixtures' status with Go and TypeScript changed. */
const lspWith = (go: Partial<LspLanguageStatus>, typescript: Partial<LspLanguageStatus> = {}): LspStatusResponse => ({
  ...LSP_STATUS,
  languages: {
    ...LSP_STATUS.languages,
    go: { ...LSP_STATUS.languages.go, ...go },
    typescript: { ...LSP_STATUS.languages.typescript, ...typescript },
  },
});
const QUEUE = {
  running: [
    { path: 'internal/limiter/limit.go', done: 8, total: 23 },
    { path: 'main.go', done: 0, total: 2 },
  ],
  waiting: ['internal/server/server.go', 'internal/config/config.go'],
};

const langButton = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')].find((b) => b.textContent?.startsWith(name))!;
/** What the language's button says after its name. */
const work = (name: string) => langButton(name).textContent!.slice(name.length);

describe('what a language server is doing (Issue #1691)', () => {
  it('shows the progress of a starting server: the count, else the percentage, else the title alone', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ state: 'starting', progress: { title: 'indexing', done: 1, total: 3, percentage: 33 } }) });
    expect(work('Go')).toBe('indexing 1/3');
    expect(langButton('Go').getAttribute('aria-label')).toBe('Go: starting — indexing 1/3');
    await mount(SESSION_INFO, { lsp: lspWith({ state: 'starting', progress: { title: 'Fetching', percentage: 40 } }) });
    expect(work('Go')).toBe('Fetching 40%');
    await mount(SESSION_INFO, { lsp: lspWith({ state: 'starting', progress: { title: 'Setting up workspace' } }) });
    expect(work('Go')).toBe('Loading packages');
  });

  it('counts the files resolving and waiting of a ready server, with a ring in place of the dot', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }) });
    expect(work('Go')).toBe('Processing 2 files, 2 waiting');
    expect(langButton('Go').querySelectorAll('svg')).toHaveLength(1);
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: { running: QUEUE.running.slice(0, 1), waiting: [] } }) });
    expect(work('Go')).toBe('Processing 1 file');
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: { running: [], waiting: QUEUE.waiting } }) });
    expect(work('Go')).toBe('2 waiting');
    await mount(SESSION_INFO, { lsp: lspWith({}) });
    expect(work('Go')).toBe('');
    expect(langButton('Go').querySelectorAll('svg')).toHaveLength(0);
  });

  it('puts a ready server\'s own progress before the files', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ progress: { title: 'Setting up workspace' }, call_marks: QUEUE }) });
    expect(work('Go')).toBe('Loading packages');
  });

  it('says starting, not the files, while the server is not ready', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ state: 'starting', call_marks: QUEUE }) });
    expect(work('Go')).toBe('starting');
  });

  it('says it in Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    try {
      await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }) });
      expect(work('Go')).toBe('2ファイルを処理中・待ち2');
      await mount(SESSION_INFO, { lsp: lspWith({ state: 'starting' }) });
      expect(work('Go')).toBe('起動中');
    } finally {
      useAppStore.setState({ language: 'en' });
    }
  });
});

describe('the list of a language server\'s files (Issue #1691)', () => {
  const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[data-lsp-file]')];
  const rowTexts = () => rows().map((r) => r.textContent);
  const open = (name: string) => act(async () => langButton(name).click());
  const push = (lsp: LspStatusResponse) =>
    act(async () => {
      qc.setQueryData(keys.lspStatus(SESSION_INFO.id), lsp);
      // The query client tells its observers on a timer.
      await new Promise((r) => setTimeout(r, 0));
    });

  it('opens with the name, server and state, the resolving files then the waiting ones', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }) });
    qc.setQueryData(keys.setup(), SETUP_OK);
    await open('Go');
    expect(langButton('Go').getAttribute('aria-expanded')).toBe('true');
    expect(dialog()!.getAttribute('aria-label')).toBe('Go: files being processed');
    expect(dialog()!.textContent).toContain('Gogoplsready');
    expect(rows().map((r) => r.dataset.lspFile)).toEqual([...QUEUE.running.map((f) => f.path), ...QUEUE.waiting]);
    expect(rowTexts()).toEqual([
      'internal/limiter/limit.go8/23',
      'main.go0/2',
      'internal/server/server.goWaiting, #1',
      'internal/config/config.goWaiting, #2',
    ]);
  });

  it('says every file waits for the server while it is starting, and why it failed', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ state: 'starting', call_marks: QUEUE }) });
    await open('Go');
    expect(rows().every((r) => r.textContent!.endsWith('Waiting for the server'))).toBe(true);
    await push(lspWith({ state: 'failed', reason: 'exited with code 1', call_marks: QUEUE }));
    expect(dialog()!.textContent).toContain('failed');
    expect(dialog()!.textContent).toContain('exited with code 1');
    // Not waiting for a server that is not coming: the rows say their own values.
    expect(rowTexts()[0]).toBe('internal/limiter/limit.go8/23');
    expect(dialog()!.textContent).not.toContain('Waiting for the server');
    await push(lspWith({ state: 'off', call_marks: QUEUE }));
    expect(dialog()!.textContent).not.toContain('Waiting for the server');
  });

  it('follows the status while open, and says when there is nothing', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }) });
    await open('Go');
    await push(lspWith({ call_marks: { running: [{ path: 'main.go', done: 1, total: 2 }], waiting: [] } }));
    expect(rowTexts()).toEqual(['main.go1/2']);
    await push(lspWith({}));
    expect(rows()).toHaveLength(0);
    expect(dialog()!.textContent).toContain('No files are being processed');
  });

  it('gives Close the focus when the focused row goes away', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }) });
    await open('Go');
    act(() => rows()[0].focus());
    await push(lspWith({}));
    expect(document.activeElement).toBe(dialog()!.querySelector('button[aria-label="Close"]'));
  });

  it('leaves the focus alone after a press that left the row, which is still there', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }) });
    await open('Go');
    act(() => rows()[0].focus());
    // A press on the heading or a margin: the row loses the focus to `<body>`.
    act(() => rows()[0].blur());
    await push(lspWith({ call_marks: { running: QUEUE.running, waiting: [] } }));
    expect(document.activeElement).toBe(document.body);
  });

  it('closes when the session or the selected commit changes', async () => {
    const sha = 'c'.repeat(40);
    const other = { ...SESSION_INFO, id: SESSION_INFO.id + 1 };
    const lsp = lspWith({ call_marks: QUEUE });
    await mount(SESSION_INFO, { lsp });
    qc.setQueryData(keys.lspStatus(other.id), lsp);
    qc.setQueryData(keys.commitLspStatus(other.id, sha), lsp);
    const show = (info: SessionInfo, commit: string | null) =>
      act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(
              DiffSourceProvider,
              { readOnly: commit !== null, commit } as ComponentProps<typeof DiffSourceProvider>,
              createElement(DiffFooterLeft, { sessionId: info.id, info, sha: info.head_sha, filePaths: ['a.ts', 'b.go'] }),
            ),
          ),
        );
      });
    await show(SESSION_INFO, null);
    await open('Go');
    await show(other, null);
    expect(dialog()).toBeNull();
    await open('Go');
    await show(other, sha);
    expect(dialog()).toBeNull();
  });

  it('closes on Escape with the focus back on the button, and on a press outside', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }) });
    await open('Go');
    act(() => rows()[0].focus());
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(langButton('Go'));
    await open('Go');
    await act(async () => void document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(dialog()).toBeNull();
  });

  it('moves to the pressed file, closes, and leaves the focus on the diff pane', async () => {
    const diffPane = document.createElement('div');
    diffPane.tabIndex = -1;
    document.body.appendChild(diffPane);
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }), diffPane });
    await open('Go');
    act(() => rows()[2].focus());
    await act(async () => rows()[2].click());
    expect(dialog()).toBeNull();
    expect(useAppStore.getState().selection.path).toBe('internal/server/server.go');
    expect(document.activeElement).toBe(diffPane);
    diffPane.remove();
  });

  it('closes with the language leaving the footer', async () => {
    await mount(SESSION_INFO, { lsp: lspWith({ call_marks: QUEUE }), files: ['a.ts'] });
    await open('Go');
    await push({ ...LSP_STATUS, languages: { typescript: LSP_STATUS.languages.typescript } });
    expect(dialog()).toBeNull();
    expect(container.textContent).not.toContain('Go');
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
    expect(container.querySelector('button[aria-label^="TypeScript"]')!.getAttribute('title')).toBe('TypeScript：失敗（exited with code 1）');
    await mount(SESSION_INFO, { lsp: { ...lspStatusWith('starting'), preparing: true } });
    expect(text()).toContain('ワークツリーを準備しています…');
    await mount({ ...SESSION_INFO, worktree_status: 'unassigned', worktree_path: '' });
    expect(text()).toContain('ワークツリーがありません');
    await mount({ ...SESSION_INFO, setup: { status: 'running' } as never }, { onOpenSetupLog: () => {} });
    expect(container.querySelector('button[title="セットアップスクリプトを実行しています。ログを表示"]')).not.toBeNull();
  });
});
