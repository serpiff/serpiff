// @vitest-environment happy-dom
//
// `NoticesOverflowChip`'s focus hand-off and session-switch close (Issue
// #262 review): renders the real component through `react-dom/client`'s
// `createRoot`, same raw setup as `Markdown/Markdown.dom.test.ts` (no
// testing-library). `.test.ts`, not `.tsx` (`vite.config.ts`'s
// `test.include`), so elements are built with `createElement`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import type { RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LspRetryStartResponse, SessionInfo } from '../../api/types';
import type { Notice } from '../../lib/headerNotices';
import { POPOVER_PLACED_EVENT } from '../../lib/usePopoverPlacement';
import type { LspSetupNoticeLanguage } from '../../lib/lspSetupNotice';
import type { LspTrustNoticeLanguage } from '../../lib/lspTrustNotice';
import { headerNotices } from '../../lib/headerNotices';
import { useAppStore } from '../../store';
import { NoticesOverflowChip } from './NoticesOverflowChip';

// The failed-language row's Retry goes through `useRetryLanguageServer`
// (a POST + an `lsp/status` refetch); replaced here by a controllable
// promise so the row's `Retrying…` state can be observed without a server
// or a `QueryClientProvider`.
const retryCalls: { sessionId: number; lang: string; resolve: (response?: LspRetryStartResponse | null) => void }[] = [];
// `Prepare worktree` (docs/design.md §42) is a touching GET; replaced by a recorder.
const prepareCalls: number[] = [];
vi.mock('../../api/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/queries')>()),
  usePrepareWorktree: (sessionId: number) => ({ isPending: false, mutate: () => prepareCalls.push(sessionId) }),
  useRetryLanguageServer: (sessionId: number) => (lang: string) =>
    new Promise<LspRetryStartResponse | null>((resolve) => {
      retryCalls.push({ sessionId, lang, resolve: (response = null) => resolve(response) });
    }),
}));

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock('../../lib/platform', () => ({
  get isMac() {
    return platform.mac;
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NEW_COMMITS: Notice = { key: 'newCommits', text: 'New commits', tone: 'warn' };

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let pane: HTMLDivElement | null = null;

beforeEach(() => {
  platform.mac = true;
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  pane?.remove();
  container = null;
  root = null;
  pane = null;
  retryCalls.length = 0;
  prepareCalls.length = 0;
  useAppStore.getState().setSelectedSessionId(null);
});

const SESSION_STALE: Notice = { key: 'session', text: 'Session info out of date', tone: 'danger' };

const RUST_FAILED: Notice = {
  key: 'lspFailed',
  lang: 'rust',
  reason: 'rust-analyzer exited',
  code: null,
  text: 'Language server failed — Rust',
  tone: 'danger',
};

const CPP_NO_COMPILE_COMMANDS: Notice = {
  key: 'lspFailed',
  lang: 'cpp',
  reason: 'compile_commands.json not found',
  code: 'cpp_no_compile_commands',
  text: 'C/C++ needs compile_commands.json',
  tone: 'danger',
};

const SWIFT_NEEDS_XCODE: Notice = {
  key: 'lspFailed',
  lang: 'swift',
  reason: 'Xcode is required for Xcode projects',
  code: 'swift_xcode_required',
  text: 'Swift needs Xcode',
  tone: 'danger',
};

const KOTLIN_EXPIRED: Notice = {
  key: 'lspFailed',
  lang: 'kotlin',
  reason: 'kotlin-lsp has expired',
  code: 'kotlin_lsp_expired',
  text: 'kotlin-lsp has expired',
  tone: 'danger',
};

function chip(
  sessionId: number,
  diffPaneRef: RefObject<HTMLElement | null>,
  notices: Notice[] = [NEW_COMMITS],
  onRetrySession: () => Promise<unknown> = () => Promise.resolve(),
  sessionErrorMessage: string | null = null,
  extra: { info?: SessionInfo; onOpenSetupLog?: () => void } = {},
) {
  return createElement(NoticesOverflowChip, {
    notices,
    info: extra.info ?? ({} as SessionInfo),
    onOpenSetupLog: extra.onOpenSetupLog,
    connectionStatus: 'open',
    commentsErrorMessage: null,
    sessionErrorMessage,
    onRetrySession,
    missingLanguages: [],
    untrustedLanguages: [],
    updateLanguages: [],
    sessionId,
    lspTrustAuthorValue: null,
    onDismissLspLanguage: () => {},
    onCheckAgainLsp: async () => true,
    onKeepOffLspTrust: () => {},
    diffPaneRef,
  });
}

function setup() {
  pane = document.createElement('div');
  pane.tabIndex = -1;
  document.body.appendChild(pane);
  const diffPaneRef = createRef<HTMLElement>() as { current: HTMLElement | null };
  diffPaneRef.current = pane;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return diffPaneRef;
}

function chipButton(): HTMLButtonElement {
  return container!.querySelector('button[aria-haspopup="dialog"]') as HTMLButtonElement;
}

describe('NoticesOverflowChip', () => {
  describe('with no notice (docs/design.md §38)', () => {
    const emptyButton = () => container!.querySelector('button[aria-disabled="true"]') as HTMLButtonElement | null;

    it('is a grey ⚠ 0 that says No notices, does not jump, and opens nothing', () => {
      const diffPaneRef = setup();
      act(() => root!.render(chip(1, diffPaneRef, [])));
      const button = emptyButton()!;
      expect(button.textContent).toBe('0');
      expect(button.getAttribute('aria-label')).toBe('No notices');
      expect(button.getAttribute('title')).toBe('No notices');
      expect(button.getAttribute('aria-haspopup')).toBeNull();
      expect(button.className).toContain('chipEmpty');
      expect(button.className).not.toContain('chipJump');
      act(() => button.click());
      expect(container!.querySelector('[role="dialog"]')).toBeNull();
    });

    it('closes the open list, and hands focus inside it to the diff pane, when the last notice goes', () => {
      const diffPaneRef = setup();
      act(() => root!.render(chip(1, diffPaneRef)));
      act(() => chipButton().click());
      (container!.querySelector('[role="dialog"] button') as HTMLButtonElement).focus();

      act(() => root!.render(chip(1, diffPaneRef, [])));
      expect(container!.querySelector('[role="dialog"]')).toBeNull();
      expect(emptyButton()).not.toBeNull();
      expect(document.activeElement).toBe(pane);
    });

    it('hands focus on the chip itself to the diff pane when the last notice goes', () => {
      const diffPaneRef = setup();
      act(() => root!.render(chip(1, diffPaneRef)));
      chipButton().focus();

      act(() => root!.render(chip(1, diffPaneRef, [])));
      expect(document.activeElement).toBe(pane);
    });

    it('jumps and opens again when a notice comes back', () => {
      const diffPaneRef = setup();
      act(() => root!.render(chip(1, diffPaneRef, [])));
      act(() => root!.render(chip(1, diffPaneRef)));
      expect(emptyButton()).toBeNull();
      act(() => chipButton().click());
      expect(container!.querySelector('[role="dialog"]')).not.toBeNull();
    });
  });

  it('opens its list above the chip when the chip is at the bottom of the window (the footer)', () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef)));
    const wrapper = chipButton().parentElement!;
    const height = document.documentElement.clientHeight || window.innerHeight;
    wrapper.getBoundingClientRect = () =>
      ({ left: 100, right: 140, top: height - 26, bottom: height, width: 40, height: 26, x: 100, y: height - 26 }) as DOMRect;
    act(() => chipButton().click());
    const panel = container!.querySelector('[role="dialog"]') as HTMLElement;
    // `placePopover` opens above (its bottom 4px over the chip) when there is under 160px below:
    // the panel's top is then above the chip's top.
    expect(parseFloat(panel.style.top)).toBeLessThan(height - 26);
  });

  it('moves focus to the diff pane when it unmounts while focus is inside its popover', () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef)));
    act(() => chipButton().click());
    const close = container!.querySelector('[role="dialog"] button') as HTMLButtonElement;
    close.focus();
    expect(document.activeElement).toBe(close);

    act(() => root!.render(null));
    expect(document.activeElement).toBe(pane);
  });

  it('leaves focus alone when it unmounts while focus is elsewhere', () => {
    const diffPaneRef = setup();
    const other = document.createElement('button');
    document.body.appendChild(other);
    act(() => root!.render(chip(1, diffPaneRef)));
    other.focus();

    act(() => root!.render(null));
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('closes the list popover when the session changes', () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef)));
    act(() => chipButton().click());
    expect(container!.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => root!.render(chip(2, diffPaneRef)));
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
  });

  it('labels the chip and the list heading with the error/warning breakdown', () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [NEW_COMMITS])));
    expect(chipButton().getAttribute('aria-label')).toBe('1 warnings');
    act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED])));
    expect(chipButton().getAttribute('aria-label')).toBe('1 errors');
    act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED, NEW_COMMITS])));
    expect(chipButton().getAttribute('aria-label')).toBe('1 errors, 1 warnings');
    expect(chipButton().getAttribute('title')).toBe('1 errors, 1 warnings');
    act(() => chipButton().click());
    expect(container!.querySelector('[role="dialog"]')!.textContent).toContain('1 errors, 1 warnings');
  });

  it("shows the session error under 'Session info out of date', and its Retry refetches (busy meanwhile)", async () => {
    const diffPaneRef = setup();
    let finish: () => void = () => {};
    const onRetry = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    act(() => root!.render(chip(1, diffPaneRef, [SESSION_STALE], onRetry, '502 Bad Gateway')));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Session info out of date');
    expect(dialog.textContent).toContain('502 Bad Gateway');
    const retry = () => dialog.querySelector('button[aria-label^="Retry"]') as HTMLButtonElement;
    act(() => retry().click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retry().getAttribute('aria-label')).toBe('Retrying…');
    act(() => retry().click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(retry().getAttribute('aria-label')).toBe('Retry');
  });

  it("gives the 'New commits' row a Refresh button that calls onRefresh, busy while pending (#1417)", () => {
    const diffPaneRef = setup();
    const onRefresh = vi.fn();
    const render = (pending: boolean) =>
      root!.render(createElement(NoticesOverflowChip, { ...(chip(1, diffPaneRef) as { props: object }).props, onRefresh, refreshPending: pending } as never));
    act(() => render(false));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    const button = () => dialog.querySelector('button[aria-label="Refresh"]') as HTMLButtonElement;
    expect(dialog.textContent).toContain('New commits');
    act(() => button().click());
    expect(onRefresh).toHaveBeenCalledTimes(1);
    act(() => render(true));
    const busy = dialog.querySelector('button[aria-label="Refreshing…"]') as HTMLButtonElement;
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    act(() => busy.click());
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("has no Refresh button on the 'New commits' row without onRefresh", () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef)));
    act(() => chipButton().click());
    expect(container!.querySelector('[role="dialog"] button[aria-label="Refresh"]')).toBeNull();
  });

  it("shows 'No worktree' with its description and a Prepare worktree button that touches the session (§42)", () => {
    const diffPaneRef = setup();
    const unassigned: Notice = { key: 'worktreeUnassigned', text: 'No worktree', tone: 'warn' };
    act(() => root!.render(chip(4, diffPaneRef, [unassigned])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('No worktree');
    expect(dialog.textContent).toContain('This session has no worktree right now.');
    expect(dialog.textContent).not.toContain('Worktree missing');
    act(() => (dialog.querySelector('button[aria-label="Prepare worktree"]') as HTMLButtonElement).click());
    expect(prepareCalls).toEqual([4]);
  });

  it("shows a failed language's reason, and Retry (an icon button) goes busy — Retrying…, aria-disabled, focus kept — until the refetch settles", async () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED, NEW_COMMITS])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Language server failed — Rust');
    expect(dialog.textContent).toContain('rust-analyzer exited');

    const retryButton = () =>
      [...dialog.querySelectorAll('button')].find((b) => /^Retry/.test(b.getAttribute('aria-label') ?? '')) as
        | HTMLButtonElement
        | undefined;
    expect(retryButton()!.getAttribute('aria-label')).toBe('Retry');
    expect(retryButton()!.getAttribute('title')).toBe('Retry');
    expect(retryButton()!.getAttribute('aria-disabled')).toBe('false');

    retryButton()!.focus();
    act(() => retryButton()!.click());
    expect(retryCalls.map((c) => c.lang)).toEqual(['rust']);
    expect(retryCalls[0].sessionId).toBe(1);
    expect(retryButton()!.getAttribute('aria-label')).toBe('Retrying…');
    expect(retryButton()!.getAttribute('aria-disabled')).toBe('true');
    // Not `disabled` — so it keeps focus — and a second press is ignored.
    expect(retryButton()!.disabled).toBe(false);
    expect(document.activeElement).toBe(retryButton());
    act(() => retryButton()!.click());
    expect(retryCalls).toHaveLength(1);

    // The retry started the server (`ready`), so the status refetch drops the
    // notice: the row goes away, the popover stays, and focus (which was on
    // the removed Retry button) lands on the popover's Close button.
    act(() => root!.render(chip(1, diffPaneRef, [NEW_COMMITS])));
    await act(async () => retryCalls[0].resolve({ state: 'ready', reason: null }));
    expect(container!.querySelector('[role="dialog"]')).not.toBeNull();
    expect(retryButton()).toBeUndefined();
    expect(document.activeElement).toBe(container!.querySelector('[role="dialog"] button[aria-label="Close"]'));
  });

  describe('Failed again. (Issue #291)', () => {
    function openFailedRow() {
      const diffPaneRef = setup();
      act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED, NEW_COMMITS])));
      act(() => chipButton().click());
      const dialog = container!.querySelector('[role="dialog"]')!;
      const press = () => act(() => (dialog.querySelector('button[aria-label^="Retry"]') as HTMLButtonElement).click());
      const note = () => [...dialog.querySelectorAll('span')].find((e) => e.textContent === 'Failed again.');
      const live = () => dialog.querySelector('[aria-live="polite"]')!.textContent;
      return { press, note, live };
    }

    it('says so, and has the popover read the reason, when the start failed again; the next press clears it', async () => {
      const { press, note, live } = openFailedRow();
      expect(live()).toBe('');
      press();
      expect(note()).toBeUndefined();
      await act(async () => retryCalls[0].resolve({ state: 'failed', reason: 'rust-analyzer exited' }));
      expect(note()).toBeDefined();
      // Not a live region of its own: the popover's hidden one reads it.
      expect(note()!.closest('[aria-live]')).toBeNull();
      expect(note()!.getAttribute('role')).toBeNull();
      expect(live()).toBe('Language server failed again — Rust: rust-analyzer exited');

      press();
      expect(note()).toBeUndefined();
      expect(live()).toBe('');
      await act(async () => retryCalls[1].resolve({ state: 'failed', reason: null }));
      expect(note()).toBeDefined();
      expect(live()).toBe('Language server failed again — Rust');
    });

    it('keeps the note when the status refetch brings a new reason, and shows that reason', async () => {
      const diffPaneRef = setup();
      act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED])));
      act(() => chipButton().click());
      const dialog = container!.querySelector('[role="dialog"]')!;
      act(() => (dialog.querySelector('button[aria-label^="Retry"]') as HTMLButtonElement).click());
      await act(async () => retryCalls[0].resolve({ state: 'failed', reason: 'rust-analyzer exited' }));
      act(() => root!.render(chip(1, diffPaneRef, [{ ...RUST_FAILED, reason: 'spawn failed: no such file' }])));
      expect(dialog.textContent).toContain('Failed again.');
      expect(dialog.textContent).toContain('spawn failed: no such file');
      // The row's own description is the new one (the live region still holds the announced sentence).
      expect(dialog.textContent).toContain('Language server failed — Rustspawn failed: no such file');
    });

    it('is gone after the popover is closed and opened again', async () => {
      const { press, note } = openFailedRow();
      press();
      await act(async () => retryCalls[0].resolve({ state: 'failed', reason: 'x' }));
      expect(note()).toBeDefined();
      act(() => (container!.querySelector('[role="dialog"] button[aria-label="Close"]') as HTMLButtonElement).click());
      expect(container!.querySelector('[role="dialog"]')).toBeNull();
      act(() => chipButton().click());
      expect(container!.querySelector('[role="dialog"]')!.textContent).not.toContain('Failed again.');
      expect(container!.querySelector('[aria-live="polite"]')!.textContent).toBe('');
    });

    it.each(['ready', 'starting', 'off'] as const)('shows nothing for %s', async (state) => {
      const { press, note, live } = openFailedRow();
      press();
      await act(async () => retryCalls[0].resolve({ state, reason: null }));
      expect(note()).toBeUndefined();
      expect(live()).toBe('');
    });

    it('shows nothing when the POST failed (null)', async () => {
      const { press, note, live } = openFailedRow();
      press();
      await act(async () => retryCalls[0].resolve(null));
      expect(note()).toBeUndefined();
      expect(live()).toBe('');
    });
  });

  it('explains a C++ session without compile_commands.json, with the commands to copy and Retry', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [CPP_NO_COMPILE_COMMANDS])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('C/C++ needs compile_commands.json');
    expect(dialog.textContent).toContain('clangd needs a compilation database to find your headers and flags.');
    expect(dialog.textContent).toContain('top level, build/, and two levels down');
    expect(dialog.textContent).toContain('Generate one, then retry:');
    // Not the generic reason/heading.
    expect(dialog.textContent).not.toContain('Language server failed');
    expect([...dialog.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'cmake -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
      'meson setup build',
      'bear -- make',
    ]);
    // Each command has a copy button (serpiff never runs any of them).
    const copy = dialog.querySelector('button[aria-label="Copy meson setup build"]') as HTMLButtonElement;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith('meson setup build');
    // Retry is still there.
    expect(dialog.querySelector('button[aria-label="Retry"]')).not.toBeNull();
  });

  it('explains a Swift session without a usable Xcode, with the commands to copy and Retry', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [SWIFT_NEEDS_XCODE])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Swift needs Xcode');
    expect(dialog.textContent).toContain('This repository has an Xcode project.');
    expect(dialog.textContent).toContain('Install Xcode, then run:');
    expect(dialog.textContent).not.toContain('Language server failed');
    expect([...dialog.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'sudo xcode-select -s /Applications/Xcode.app/Contents/Developer',
      'sudo xcodebuild -runFirstLaunch',
    ]);
    const copy = dialog.querySelector('button[aria-label="Copy sudo xcodebuild -runFirstLaunch"]') as HTMLButtonElement;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith('sudo xcodebuild -runFirstLaunch');
    expect(dialog.querySelector('button[aria-label="Retry"]')).not.toBeNull();
  });

  // Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ".
  it('explains an expired kotlin-lsp with the Homebrew command and the releases link under it (macOS)', () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [KOTLIN_EXPIRED])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('kotlin-lsp has expired');
    expect(dialog.textContent).toContain('If you installed it with Homebrew, run:');
    expect([...dialog.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'brew upgrade --cask kotlin-lsp && xattr -dr com.apple.quarantine "$(brew --prefix)/Caskroom/kotlin-lsp"',
    ]);
    expect(dialog.textContent).toContain('Otherwise, download a new build from https://github.com/Kotlin/kotlin-lsp/releases');
    expect(dialog.querySelector('a')!.getAttribute('href')).toBe('https://github.com/Kotlin/kotlin-lsp/releases');
    expect(dialog.querySelector('button[aria-label="Retry"]')).not.toBeNull();
  });

  it('points an expired kotlin-lsp to the releases page without a command elsewhere', () => {
    platform.mac = false;
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [KOTLIN_EXPIRED])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Download a new build from https://github.com/Kotlin/kotlin-lsp/releases, then retry.');
    expect(dialog.querySelectorAll('code')).toHaveLength(0);
    expect(dialog.querySelector('a')).toBeNull();
    expect(dialog.querySelector('button[aria-label="Retry"]')).not.toBeNull();
  });

  it('shows the plain reason for a Swift failure other than a missing Xcode', () => {
    const diffPaneRef = setup();
    const other: Notice = { ...SWIFT_NEEDS_XCODE, reason: 'xcodebuild failed: exit 65', code: null, text: 'Language server failed — Swift' };
    act(() => root!.render(chip(1, diffPaneRef, [other])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Language server failed — Swift');
    expect(dialog.textContent).toContain('xcodebuild failed: exit 65');
    expect(dialog.querySelectorAll('code')).toHaveLength(0);
  });

  it('shows an lspWarning row as text only (no buttons), with <JDK 21> as literal text', () => {
    const diffPaneRef = setup();
    const warning: Notice = {
      key: 'lspWarning',
      lang: 'java',
      warning: { kind: 'import_failed', reason: "Can't use Java 27 and Gradle 8.5.", java_version: '21' },
      text: 'Java project not fully imported',
      tone: 'warn',
    };
    act(() => root!.render(chip(1, diffPaneRef, [warning])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Java project not fully imported');
    expect(dialog.textContent).toContain('"<JDK 21>/bin/java"');
    expect(dialog.querySelector('JDK')).toBeNull();
    // Only the popover's own Close: no Retry, no Don't show.
    expect([...dialog.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Close']);
  });

  it("shows the setup script's failure with its reason and a View log button that closes the list and opens the log (Issue #416)", () => {
    const diffPaneRef = setup();
    const failed: Notice = { key: 'setupFailed', text: 'Setup script failed (exit 2)', tone: 'danger' };
    const info = { setup: { status: 'failed', exit_code: 2, reason: null, finished_at: '2026-10-14T00:00:00Z' } } as SessionInfo;
    const onOpenSetupLog = vi.fn();
    act(() => root!.render(chip(1, diffPaneRef, [failed], undefined, null, { info, onOpenSetupLog })));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Setup script failed (exit 2)');
    expect(dialog.textContent).toContain('The script exited with an error.');
    const view = dialog.querySelector<HTMLButtonElement>('button[aria-label="View log"]')!;
    expect(view).not.toBeNull();
    act(() => view.click());
    expect(onOpenSetupLog).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
  });

  it('shows the plain reason for a C++ failure other than the missing compile_commands.json', () => {
    const diffPaneRef = setup();
    const other: Notice = { ...CPP_NO_COMPILE_COMMANDS, reason: 'clangd exited', code: null, text: 'Language server failed — C/C++' };
    act(() => root!.render(chip(1, diffPaneRef, [other])));
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Language server failed — C/C++');
    expect(dialog.textContent).toContain('clangd exited');
    expect(dialog.querySelectorAll('code')).toHaveLength(0);
  });

  it('still sends focus to the diff pane (not Close) when the removed row was the last notice', () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED])));
    act(() => chipButton().click());
    const retry = [...container!.querySelectorAll('[role="dialog"] button')].find(
      (b) => b.getAttribute('aria-label') === 'Retry',
    ) as HTMLButtonElement;
    retry.focus();

    // `HeaderBar` stops rendering the chip once there are no notices.
    act(() => root!.render(null));
    expect(document.activeElement).toBe(pane);
  });

  it('does not move focus on a re-render that removes no row, even with focus on <body>', () => {
    const diffPaneRef = setup();
    act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED, NEW_COMMITS])));
    act(() => chipButton().click());
    // Safari/WKWebView: a click leaves focus on <body>.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    // A poll re-renders `DiffView`, which builds a NEW array with the same
    // notices in it.
    act(() => root!.render(chip(1, diffPaneRef, [{ ...RUST_FAILED }, { ...NEW_COMMITS }])));
    expect(container!.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(document.body);

    // A new notice appearing isn't a removal either.
    const connection: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };
    act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED, NEW_COMMITS, connection])));
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves focus alone when a row goes away while focus is elsewhere', () => {
    const diffPaneRef = setup();
    const other = document.createElement('button');
    document.body.appendChild(other);
    act(() => root!.render(chip(1, diffPaneRef, [RUST_FAILED, NEW_COMMITS])));
    act(() => chipButton().click());
    other.focus();

    act(() => root!.render(chip(1, diffPaneRef, [NEW_COMMITS])));
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  describe('the PR promotion row (Issue #47)', () => {
    const PR_PROMOTE: Notice = { key: 'prPromote', text: 'PR #12 was opened for this branch', tone: 'warn' };
    const calls: string[] = [];
    let respond: (url: string) => Response;
    let release: (() => void) | null = null;
    let qc: QueryClient;
    let invalidated: unknown[][];

    beforeEach(() => {
      calls.length = 0;
      release = null;
      respond = () => json(200, {});
      vi.stubGlobal('fetch', (url: string) => {
        calls.push(url);
        // Any refetch the row triggers just never answers.
        if (!url.includes('/promote')) return new Promise<Response>(() => {});
        return new Promise<Response>((resolve) => {
          release = () => resolve(respond(url));
          if (!hold) release();
        });
      });
      qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      invalidated = [];
      const original = qc.invalidateQueries.bind(qc);
      vi.spyOn(qc, 'invalidateQueries').mockImplementation((filters) => {
        invalidated.push([...((filters?.queryKey as unknown[] | undefined) ?? [])]);
        return original(filters);
      });
      hold = false;
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    // `true`: the POST stays pending until `release()` (in-flight checks).
    let hold = false;

    function json(status: number, body: unknown): Response {
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }

    function promoteChip(diffPaneRef: RefObject<HTMLElement | null>, existing: number | null = null) {
      return createElement(
        QueryClientProvider,
        { client: qc },
        createElement(NoticesOverflowChip, {
          notices: [PR_PROMOTE],
          info: {
            pr_candidate: { number: 12, title: 'Fix the parser', existing_session_id: existing },
          } as SessionInfo,
          connectionStatus: 'open',
          commentsErrorMessage: null,
          sessionErrorMessage: null,
          onRetrySession: () => Promise.resolve(),
          missingLanguages: [],
          untrustedLanguages: [],
          updateLanguages: [],
          sessionId: 1,
          lspTrustAuthorValue: null,
          onDismissLspLanguage: () => {},
          onCheckAgainLsp: async () => true,
          onKeepOffLspTrust: () => {},
          diffPaneRef,
        }),
      );
    }

    function buttonText(text: string): HTMLButtonElement | undefined {
      return [...container!.querySelectorAll('button')].find((b) => b.textContent === text);
    }
    function rowButton(label: string): HTMLButtonElement | null {
      return container!.querySelector(`button[aria-label="${label}"]`);
    }
    function nested(): Element | null {
      return container!.querySelector('[role="dialog"][aria-label="PR #12"]');
    }

    async function flush() {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    function openPopover(existing: number | null = null) {
      const diffPaneRef = setup();
      act(() => root!.render(promoteChip(diffPaneRef, existing)));
      act(() => chipButton().click());
      if (existing === null) act(() => rowButton('Switch…')!.click());
      return diffPaneRef;
    }

    it('shows the heading and title in the row, with the choices in a popover from its button', () => {
      const diffPaneRef = setup();
      act(() => root!.render(promoteChip(diffPaneRef)));
      act(() => chipButton().click());
      const list = container!.querySelector('[role="dialog"][aria-label="Notices"]')!;
      expect(list.textContent).toContain('PR #12 was opened for this branch');
      expect(list.textContent).toContain('Fix the parser');
      expect(buttonText('Switch to PR')).toBeUndefined();
      act(() => rowButton('Switch…')!.click());
      expect(nested()!.textContent).toContain('Viewed marks and suggestions are kept.');
      expect(buttonText('Keep as branch')).toBeDefined();
      expect(buttonText('Switch to PR')).toBeDefined();
    });

    it('closes the popover on Escape, returning focus to the row button', () => {
      openPopover();
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(nested()).toBeNull();
      expect(document.activeElement).toBe(rowButton('Switch…'));
    });

    it('offers only an "Open that session" icon button, no popover, when the PR already has a session', () => {
      const diffPaneRef = setup();
      act(() => root!.render(promoteChip(diffPaneRef, 7)));
      act(() => chipButton().click());
      expect(container!.textContent).toContain('PR #12 is already open in another session');
      expect(rowButton('Switch…')).toBeNull();
      act(() => rowButton('Open that session')!.click());
      expect(useAppStore.getState().selectedSessionId).toBe(7);
      // The list closed and the diff pane took focus.
      expect(container!.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(pane);
    });

    it('invalidates the session, the sessions list and the PR picker after a successful Switch', async () => {
      openPopover();
      act(() => buttonText('Switch to PR')!.click());
      await flush();
      expect(calls.some((u) => u.endsWith('/api/sessions/1/promote'))).toBe(true);
      expect(invalidated).toContainEqual(['session', 1]);
      expect(invalidated).toContainEqual(['sessions', 'list']);
      expect(invalidated).toContainEqual(['pullRequestPicker']);
    });

    it('disables both buttons while a Switch is running', async () => {
      hold = true;
      openPopover();
      act(() => buttonText('Switch to PR')!.click());
      await flush();
      expect(buttonText('Switch to PR')!.disabled).toBe(true);
      expect(buttonText('Keep as branch')!.disabled).toBe(true);
      await act(async () => {
        release!();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(buttonText('Switch to PR')?.disabled ?? false).toBe(false);
    });

    it('shows a non-409 failure in the popover and lets the buttons be pressed again', async () => {
      respond = () => json(500, { error: 'could not fetch the PR base' });
      openPopover();
      act(() => buttonText('Switch to PR')!.click());
      await flush();
      expect(nested()!.textContent).toContain('could not fetch the PR base');
      expect(buttonText('Switch to PR')!.disabled).toBe(false);
      expect(buttonText('Keep as branch')!.disabled).toBe(false);
      expect(invalidated).not.toContainEqual(['pullRequestPicker']);
    });

    it('refetches the session on a 409 without an id, and shows its message', async () => {
      respond = () => json(409, { error: 'PR #12 is not the candidate any more' });
      openPopover();
      act(() => buttonText('Switch to PR')!.click());
      await flush();
      expect(invalidated).toContainEqual(['session', 1]);
      expect(invalidated).not.toContainEqual(['sessions', 'list']);
      expect(nested()!.textContent).toContain('PR #12 is not the candidate any more');
    });

    it('turns into "Open that session" on a 409 with an id, closing the popover and focusing that button', async () => {
      respond = () => json(409, { error: 'PR #12 already has a session', existing_session_id: 9 });
      openPopover();
      // happy-dom's click doesn't move focus, so put it where a real press
      // would: on the popover's Switch button, which is gone after the 409.
      buttonText('Switch to PR')!.focus();
      act(() => buttonText('Switch to PR')!.click());
      await flush();
      expect(nested()).toBeNull();
      expect(container!.textContent).toContain('PR #12 is already open in another session');
      expect(rowButton('Switch…')).toBeNull();
      const open = rowButton('Open that session')!;
      expect(document.activeElement).toBe(open);
      act(() => open.click());
      expect(useAppStore.getState().selectedSessionId).toBe(9);
    });

    it('leaves focus alone on a 409 with an id when focus is already elsewhere (the list Close)', async () => {
      respond = () => json(409, { error: 'PR #12 already has a session', existing_session_id: 9 });
      openPopover();
      const close = container!.querySelector('[role="dialog"][aria-label="Notices"] > div button') as HTMLButtonElement;
      act(() => buttonText('Switch to PR')!.click());
      close.focus();
      await flush();
      expect(rowButton('Open that session')).not.toBeNull();
      expect(document.activeElement).toBe(close);
    });

    it('refetches the session after a successful Keep', async () => {
      openPopover();
      act(() => buttonText('Keep as branch')!.click());
      await flush();
      expect(calls.some((u) => u.endsWith('/api/sessions/1/promote/dismiss'))).toBe(true);
      expect(invalidated).toContainEqual(['session', 1]);
    });

    it('shows a failed Keep in the popover and re-enables the buttons', async () => {
      respond = () => json(500, { error: 'could not save the choice' });
      openPopover();
      act(() => buttonText('Keep as branch')!.click());
      await flush();
      expect(nested()!.textContent).toContain('could not save the choice');
      expect(invalidated).not.toContainEqual(['session', 1]);
      expect(buttonText('Keep as branch')!.disabled).toBe(false);
      expect(buttonText('Switch to PR')!.disabled).toBe(false);
    });
  });

  describe('the install and trust rows', () => {
    const GO_MISSING: LspSetupNoticeLanguage = {
      id: 'go',
      state: 'missing',
      name: 'Go',
      server: 'gopls',
      version: null,
      installCommand: 'go install golang.org/x/tools/gopls@latest',
      installSupported: true,
      missingReason: null,
    };
    const RUST_UNTRUSTED: LspTrustNoticeLanguage = { id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' };
    const LSP: Notice = { key: 'lsp', text: 'gopls not installed', tone: 'warn' };
    const LSP_TRUST: Notice = { key: 'lspTrust', text: 'Rust features off', tone: 'warn' };

    // The nested popovers read react-query (`useSetup`, `useLspInstallPlan`),
    // so these rows need a provider; nothing here waits on a response, so
    // `fetch` just never answers (no server to refuse the connection).
    beforeEach(() => {
      vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function lspChip(diffPaneRef: RefObject<HTMLElement | null>, trustOpenRequested = false) {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return createElement(
        QueryClientProvider,
        { client: qc },
        createElement(NoticesOverflowChip, {
          notices: [LSP, LSP_TRUST],
          info: { head_sha: 'a'.repeat(40) } as SessionInfo,
          connectionStatus: 'open',
          commentsErrorMessage: null,
          sessionErrorMessage: null,
          onRetrySession: () => Promise.resolve(),
          missingLanguages: [GO_MISSING],
          untrustedLanguages: [RUST_UNTRUSTED],
          updateLanguages: [],
          sessionId: 1,
          lspTrustAuthorValue: null,
          onDismissLspLanguage: () => {},
          onCheckAgainLsp: async () => true,
          onKeepOffLspTrust: () => {},
          trustOpenRequested,
          diffPaneRef,
        }),
      );
    }

    function buttonLabelled(label: string): HTMLButtonElement {
      return container!.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
    }

    it('gives each row a described, non-button body and one labelled icon button', () => {
      const diffPaneRef = setup();
      act(() => root!.render(lspChip(diffPaneRef)));
      act(() => chipButton().click());
      const list = container!.querySelector('[role="dialog"][aria-label="Notices"]')!;
      expect(list.textContent).toContain('Hover, peek, and Calls for Go files need gopls.');
      expect(list.textContent).toContain('Hover, peek, and Calls start only after you trust this PR.');
      // The rows themselves are no longer buttons: only the icon buttons are.
      const label = [...list.querySelectorAll('span')].find((el) => el.textContent === 'gopls not installed')!;
      expect(label.closest('button')).toBeNull();

      expect(buttonLabelled('Install…').getAttribute('title')).toBe('Install…');
      expect(buttonLabelled('Turn on…').getAttribute('title')).toBe('Turn on…');
    });

    it('opens the install popover from its button, and returns focus to that button on Close', () => {
      const diffPaneRef = setup();
      act(() => root!.render(lspChip(diffPaneRef)));
      act(() => chipButton().click());
      const install = buttonLabelled('Install…');
      expect(install.getAttribute('aria-expanded')).toBe('false');
      act(() => install.click());
      expect(install.getAttribute('aria-expanded')).toBe('true');
      const nested = container!.querySelector('[role="dialog"][aria-label="Language server setup"]')!;
      expect(nested).not.toBeNull();

      act(() => (nested.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
      expect(container!.querySelector('[role="dialog"][aria-label="Language server setup"]')).toBeNull();
      expect(document.activeElement).toBe(install);
    });

    it('opens the trust popover from its button', () => {
      const diffPaneRef = setup();
      act(() => root!.render(lspChip(diffPaneRef)));
      act(() => chipButton().click());
      act(() => buttonLabelled('Turn on…').click());
      expect(container!.querySelector('[role="dialog"][aria-label="Rust trust"]')).not.toBeNull();
    });

    describe('Escape and presses with a nested popover open (docs/design.md §49)', () => {
      const dialogs = () => [...container!.querySelectorAll('[role="dialog"]')].map((d) => d.getAttribute('aria-label'));
      function escape() {
        act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
      }

      it('closes only the nested popover on Escape (focus on its row button), then the list (focus on the chip)', () => {
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => chipButton().click());
        const install = buttonLabelled('Install…');
        act(() => install.click());
        expect(dialogs()).toEqual(['Notices', 'Language server setup']);

        escape();
        expect(dialogs()).toEqual(['Notices']);
        expect(document.activeElement).toBe(install);

        escape();
        expect(dialogs()).toEqual([]);
        expect(document.activeElement).toBe(chipButton());
      });

      it('closes only the trust popover on Escape when it opened in the same commit as the list (trustOpenRequested)', () => {
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef, true)));
        expect(dialogs()).toEqual(['Notices', 'Rust trust']);
        // The request is consumed (`onTrustOpenHandled`), or the row would reopen the popover at once.
        act(() => root!.render(lspChip(diffPaneRef, false)));

        escape();
        expect(dialogs()).toEqual(['Notices']);
      });

      it('closes only the nested popover on a press inside the list but outside it', () => {
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => chipButton().click());
        act(() => buttonLabelled('Install…').click());
        const list = container!.querySelector('[role="dialog"][aria-label="Notices"]')!;
        act(() => void list.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true })));
        expect(dialogs()).toEqual(['Notices']);
      });
    });

    describe('placement (happy-dom has no layout, so rects are stubbed)', () => {
      let chipLeft = 100;
      // The Install button sits inside the list popover, so its rect
      // follows wherever the list panel was last placed.
      function stubRects(listScrollTop = 0) {
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
          const rect = (left: number, top: number, bottom: number) =>
            ({ left, top, bottom, right: left + 24, width: 24, height: bottom - top, x: left, y: top }) as DOMRect;
          if (this === chipButton().parentElement) return rect(chipLeft, 10, 30);
          if (this.getAttribute('aria-label') === 'Install…') {
            const list = container!.querySelector('[role="dialog"][aria-label="Notices"]') as HTMLElement;
            return rect(parseFloat(list.style.left || '0') + 250, 100 - listScrollTop, 124 - listScrollTop);
          }
          if (this.classList.length > 0 && this.parentElement?.getAttribute('aria-label') === 'Notices') {
            // The list's scrolling body.
            return rect(0, 60, 300);
          }
          return rect(0, 0, 0);
        });
      }
      afterEach(() => {
        vi.restoreAllMocks();
        chipLeft = 100;
      });

      function nestedPanel(): HTMLElement | null {
        return container!.querySelector('[role="dialog"][aria-label="Language server setup"]');
      }
      function listPanel(): HTMLElement {
        return container!.querySelector('[role="dialog"][aria-label="Notices"]') as HTMLElement;
      }

      it('keeps the nested popover under its button when the list moves (the child measures before its parent)', () => {
        stubRects();
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => chipButton().click());
        act(() => buttonLabelled('Install…').click());
        expect(listPanel().style.left).toBe('100px');
        expect(nestedPanel()!.style.left).toBe('350px');

        // The chip moves (the sidebar opened, say): on the next render the
        // nested popover measures first, while the list is still at 100.
        chipLeft = 300;
        act(() => root!.render(lspChip(diffPaneRef)));
        expect(listPanel().style.left).toBe('300px');
        expect(nestedPanel()!.style.left).toBe('550px');
      });

      it('never touches the style (so never lifts the max-height cap) on a re-measure that changes nothing', async () => {
        // Lifting the cap to measure let the body stop overflowing for a
        // moment, and the browser reset its scroll to the top.
        stubRects();
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => chipButton().click());
        const panel = listPanel();
        const body = panel.children[1] as HTMLElement;
        expect(panel.style.maxHeight).not.toBe('');

        const mutations: MutationRecord[] = [];
        const mo = new MutationObserver((records) => mutations.push(...records));
        mo.observe(panel, { attributes: true, attributeFilter: ['style'] });
        body.scrollTop = 50;

        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => {
          body.dispatchEvent(new Event('scroll'));
        });
        window.dispatchEvent(new CustomEvent(POPOVER_PLACED_EVENT, { detail: { panel: document.createElement('div') } }));
        await act(async () => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        });
        mo.disconnect();
        expect(mutations).toEqual([]);
        expect(body.scrollTop).toBe(50);
      });

      it('re-measures on another popover moving, but ignores its own event', () => {
        stubRects();
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => chipButton().click());
        expect(listPanel().style.left).toBe('100px');

        // The chip moves with no re-render of the list.
        chipLeft = 200;
        window.dispatchEvent(new CustomEvent(POPOVER_PLACED_EVENT, { detail: { panel: listPanel() } }));
        expect(listPanel().style.left).toBe('100px');
        window.dispatchEvent(new CustomEvent(POPOVER_PLACED_EVENT, { detail: { panel: document.createElement('div') } }));
        expect(listPanel().style.left).toBe('200px');
      });

      it('still re-measures on a scroll that hides an anchor with no scrolled-out handler (the list itself)', async () => {
        stubRects();
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => chipButton().click());
        expect(listPanel().style.left).toBe('100px');

        // `container` holds the chip; its stubbed rect is empty, so the chip
        // reads as scrolled out of it — the list has no handler for that
        // and must just re-measure.
        chipLeft = 240;
        container!.dispatchEvent(new Event('scroll'));
        await act(async () => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        });
        expect(listPanel()).not.toBeNull();
        expect(listPanel().style.left).toBe('240px');
      });

      it('closes the nested popover once its button scrolls out of the list, moving focus to the list Close', () => {
        stubRects();
        const diffPaneRef = setup();
        act(() => root!.render(lspChip(diffPaneRef)));
        act(() => chipButton().click());
        act(() => buttonLabelled('Install…').click());
        (nestedPanel()!.querySelector('button[aria-label="Close"]') as HTMLButtonElement).focus();

        // Scrolled a little: the button is still in view, nothing closes.
        vi.restoreAllMocks();
        stubRects(20);
        const body = listPanel().children[1] as HTMLElement;
        act(() => {
          body.dispatchEvent(new Event('scroll'));
        });
        expect(nestedPanel()).not.toBeNull();

        // Scrolled past it: the button is above the body's top edge.
        vi.restoreAllMocks();
        stubRects(80);
        act(() => {
          body.dispatchEvent(new Event('scroll'));
        });
        expect(nestedPanel()).toBeNull();
        expect(document.activeElement).toBe(listPanel().querySelector('button[aria-label="Close"]'));
      });
    });
  });
});

describe('NoticesOverflowChip in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));
  afterEach(() => useAppStore.setState({ language: 'en' }));

  const RUST_UNTRUSTED: LspTrustNoticeLanguage = { id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' };
  const GO_MISSING: LspSetupNoticeLanguage = {
    id: 'go',
    state: 'missing',
    name: 'Go',
    server: 'gopls',
    version: null,
    installCommand: 'go install golang.org/x/tools/gopls@latest',
    installSupported: true,
    missingReason: null,
  };

  it('words the chip label, the list heading, a plain row and the failed language row', () => {
    const diffPaneRef = setup();
    const notices = headerNotices('ja', 'ok', 'closed', { state: 'clean', error: null, enabled: false, longPending: false }, null, null, [], [], [{ id: 'rust', reason: 'boom', code: null }]);
    act(() => root!.render(chip(1, diffPaneRef, notices)));
    expect(chipButton().getAttribute('aria-label')).toBe('エラー1件、警告1件');
    act(() => chipButton().click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('お知らせ');
    expect(dialog.querySelector('button[aria-label="閉じる"]')).not.toBeNull();
    expect(dialog.textContent).toContain('ライブ更新オフ');
    expect(dialog.textContent).toContain('ライブ更新：接続済み');
    expect(dialog.textContent).toContain('Rustの言語サーバーが失敗しました');
    expect(dialog.querySelector('button[aria-label="再試行"]')).not.toBeNull();
  });

  it('words the setup row and its popover', () => {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const diffPaneRef = setup();
    const notices = headerNotices('ja', 'ok', 'open', { state: 'clean', error: null, enabled: false, longPending: false }, null, null, [GO_MISSING]);
    const el = chip(1, diffPaneRef, notices);
    act(() => root!.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(NoticesOverflowChip, { ...el.props, missingLanguages: [GO_MISSING] }))));
    act(() => chipButton().click());
    expect(container!.textContent).toContain('goplsが未インストール');
    act(() => (container!.querySelector('button[aria-label="インストール…"]') as HTMLButtonElement).click());
    const popover = container!.querySelector('[aria-label="言語サーバーのセットアップ"]')!;
    expect(popover.textContent).toContain('goplsはインストールされていません');
    expect(popover.textContent).toContain('Goを表示しない');
    expect([...popover.querySelectorAll('button')].map((b) => b.textContent)).toContain('再チェック');
    vi.unstubAllGlobals();
  });

  it('words the trust row and its popover', () => {
    const diffPaneRef = setup();
    const notices = headerNotices('ja', 'ok', 'open', { state: 'clean', error: null, enabled: false, longPending: false }, null, null, [], [RUST_UNTRUSTED]);
    const el = chip(1, diffPaneRef, notices);
    act(() => root!.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(NoticesOverflowChip, { ...el.props, untrustedLanguages: [RUST_UNTRUSTED], lspTrustAuthorValue: 'mika-dev', info: { head_sha: 'abcdef0123' } as SessionInfo }))));
    act(() => chipButton().click());
    expect(container!.textContent).toContain('Rustの機能がオフ');
    expect(container!.textContent).toContain('ホバー、ピーク、CallsはこのPRを信頼してから始まります');
    act(() => (container!.querySelector('button[aria-label="オンにする…"]') as HTMLButtonElement).click());
    const popover = container!.querySelector('[aria-label="Rustの信頼"]')!;
    expect(popover.textContent).toContain('Rustの機能はこのPRでオフです');
    expect(popover.textContent).toContain('作成者mika-dev');
    expect([...popover.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['', 'オフのままにする', 'このPRを信頼']);
  });
});
