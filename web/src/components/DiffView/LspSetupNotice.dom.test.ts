// @vitest-environment happy-dom
//
// `LspSetupPopover`'s focus hand-offs for the install step (Issue #603): Run moves focus to ×
// (the pressed button vanishes with the confirm body), a failure hands it to that section's
// Try again… unless the reader moved it, and a popover opened on an error already showing leaves
// focus alone. Same raw `createRoot` setup as `LspTrustNotice.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETUP_OK } from '../../../.storybook/fixtures';
import { apiGet } from '../../api/client';
import { keys } from '../../api/queries';
import type { LspInstallUiState } from '../../lib/lspInstall';
import type { LspSetupNoticeLanguage } from '../../lib/lspSetupNotice';
import { useAppStore } from '../../store';
import { LspSetupNoticeRow } from './LspSetupNotice';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: vi.fn(async (path: string) => {
    if (path === '/api/setup') return SETUP_OK;
    return { command: 'cmd', tool: { name: 'go', path: null, version: null }, target_dir: null };
  }),
}));

// The real `runLspInstall` POSTs; here it only records `running`, and each test drives the later
// transitions through the store itself.
const runCalls: string[] = [];
vi.mock('../../lib/lspInstall', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lspInstall')>()),
  runLspInstall: vi.fn(async (_qc: unknown, id: string) => {
    runCalls.push(id);
    useAppStore.getState().setLspInstallState(id, { status: 'running' });
  }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lang = (id: string, name: string, server: string): LspSetupNoticeLanguage => ({
  id,
  name,
  server,
  state: 'missing',
  version: null,
  installCommand: `install ${server}`,
  installSupported: true,
  missingReason: null,
});
const GO = lang('go', 'Go', 'gopls');
const TS = lang('typescript', 'TypeScript', 'tsc');
const FAILED: LspInstallUiState = { status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false };

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const extras: HTMLElement[] = [];

beforeEach(() => {
  runCalls.length = 0;
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  for (const el of extras.splice(0)) el.remove();
  act(() => {
    for (const id of ['go', 'typescript', 'kotlin']) useAppStore.getState().setLspInstallState(id, undefined);
  });
});

function rowElement(languages: LspSetupNoticeLanguage[]) {
  return createElement(
    QueryClientProvider,
    { client: qc },
    createElement(LspSetupNoticeRow, {
      languages,
      onDismiss: () => {},
      onCheckAgain: async () => true,
      tone: 'warn',
      listCloseRef: createRef<HTMLButtonElement>(),
    }),
  );
}

let qc: QueryClient;

function open(languages: LspSetupNoticeLanguage[]) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(rowElement(languages)));
  act(() => (container!.querySelector('button[aria-label="Install…"]') as HTMLButtonElement).click());
}

const dialog = () => container!.querySelector('[role="dialog"]') as HTMLElement;
// The install step's own live region (inside a section), as opposed to the popover's (its direct child).
const installLive = () => [...dialog().querySelectorAll('[aria-live="polite"]')].find((e) => e.parentElement !== dialog());
const closeButton = () => dialog().querySelector('button[aria-label="Close"]') as HTMLButtonElement;
const buttons = (text: string) => [...dialog().querySelectorAll('button')].filter((b) => b.textContent === text);
const set = (id: string, state: LspInstallUiState | undefined) =>
  act(() => useAppStore.getState().setLspInstallState(id, state));

describe('LspSetupPopover install focus', () => {
  it('moves focus to × when Run is pressed', async () => {
    open([GO]);
    set('go', { status: 'confirm' });
    buttons('Run')[0].focus();
    await act(async () => buttons('Run')[0].click());
    expect(runCalls).toEqual(['go']);
    expect(document.activeElement).toBe(closeButton());
  });

  it('hands focus to Try again… on failure', async () => {
    open([GO]);
    set('go', { status: 'confirm' });
    await act(async () => buttons('Run')[0].click());
    set('go', FAILED);
    expect(document.activeElement).toBe(buttons('Try again…')[0]);
  });

  it('leaves focus alone on failure when the reader moved it off ×', async () => {
    open([GO]);
    set('go', { status: 'confirm' });
    await act(async () => buttons('Run')[0].click());
    const other = document.createElement('button');
    document.body.appendChild(other);
    extras.push(other);
    other.focus();
    set('go', FAILED);
    expect(document.activeElement).toBe(other);
  });

  it('hands focus to the Try again… of the section whose Run was pressed (two languages)', async () => {
    open([GO, TS]);
    set('go', { status: 'confirm' });
    set('typescript', { status: 'confirm' });
    await act(async () => buttons('Run')[1].click());
    expect(runCalls).toEqual(['typescript']);
    set('typescript', FAILED);
    const tryAgain = buttons('Try again…');
    expect(tryAgain).toHaveLength(1);
    expect(document.activeElement).toBe(tryAgain[0]);
  });

  it('does not move focus when the popover opens on an error already showing', () => {
    useAppStore.getState().setLspInstallState('go', FAILED);
    open([GO]);
    expect(buttons('Try again…')).toHaveLength(1);
    // The reader parks focus on ×; an unrelated re-render must not take it away.
    closeButton().focus();
    act(() => useAppStore.getState().setLspInstallState('typescript', { status: 'confirm' }));
    act(() => root!.render(rowElement([{ ...GO }])));
    expect(document.activeElement).toBe(closeButton());
  });

  it('does not take focus for a section whose Run was not pressed (reopened while another runs)', async () => {
    useAppStore.getState().setLspInstallState('typescript', { status: 'running' });
    open([GO, TS]);
    set('go', { status: 'confirm' });
    await act(async () => buttons('Run')[0].click());
    expect(document.activeElement).toBe(closeButton());
    set('typescript', FAILED);
    expect(document.activeElement).toBe(closeButton());
  });

  it('keeps the live region on the same element from confirm through Run to a failure', async () => {
    open([GO]);
    set('go', { status: 'confirm' });
    const live = installLive()!;
    expect(live.textContent).toBe('');
    await act(async () => buttons('Run')[0].click());
    expect(installLive()).toBe(live);
    set('go', FAILED);
    expect(installLive()).toBe(live);
    expect(live.textContent).toBe('cmd exited with status 1');
  });
});

// -- Check again feedback (Issue #274) ---------------------------------------

const KOTLIN: LspSetupNoticeLanguage = { ...lang('kotlin', 'Kotlin', 'kotlin-lsp'), installSupported: false };

describe('LspSetupPopover Check again feedback', () => {
  function openWith(languages: LspSetupNoticeLanguage[], onCheckAgain: () => Promise<boolean>) {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(LspSetupNoticeRow, {
            languages,
            onDismiss: () => {},
            onCheckAgain,
            tone: 'warn',
            listCloseRef: createRef<HTMLButtonElement>(),
          }),
        ),
      ),
    );
    act(() => (container!.querySelector('button[aria-label="Install…"]') as HTMLButtonElement).click());
  }
  // The visible lines sit in the button rows; the screen-reader text is the always-mounted live region.
  const lines = () => [...dialog().querySelectorAll('span')].filter((e) => e.className.includes('recheckResult')).map((e) => e.textContent);
  const live = () => dialog().querySelector(':scope > [aria-live="polite"]')!.textContent;
  const press = (n = 0) => act(async () => buttons(buttons('Check again').length ? 'Check again' : 'Checking…')[n].click());
  const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('marks every Check again aria-disabled as Checking… for at least 500ms, then says Still not found.', async () => {
    const onCheckAgain = vi.fn(async () => true);
    openWith([KOTLIN], onCheckAgain);
    await press();
    expect(buttons('Checking…')).toHaveLength(1);
    expect(buttons('Checking…')[0].getAttribute('aria-disabled')).toBe('true');
    // A click while checking does nothing.
    act(() => buttons('Checking…')[0].click());
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([]);
    expect(live()).toBe('');
    await tick(499);
    expect(buttons('Checking…')).toHaveLength(1);
    expect(lines()).toEqual([]);
    expect(live()).toBe('');
    await tick(1);
    expect(buttons('Checking…')).toHaveLength(0);
    expect(buttons('Check again')[0].getAttribute('aria-disabled')).toBe('false');
    expect(lines()).toEqual(['Still not found.']);
    expect(live()).toBe('Still not found.');
    expect(dialog().querySelector('[role="status"]')).toBeNull();
  });

  it('shows the result as soon as a check that resolves after 500ms lands', async () => {
    let resolve!: (ok: boolean) => void;
    openWith([KOTLIN], () => new Promise<boolean>((r) => (resolve = r)));
    await press();
    await tick(800);
    expect(buttons('Checking…')).toHaveLength(1);
    expect(lines()).toEqual([]);
    await act(async () => resolve(true));
    await tick(0);
    expect(buttons('Checking…')).toHaveLength(0);
    expect(lines()).toEqual(['Still not found.']);
  });

  it('says Could not check once when the re-check fails', async () => {
    const tooOld: LspSetupNoticeLanguage = { ...lang('typescript', 'TypeScript', 'tsc'), installSupported: false };
    openWith([KOTLIN, tooOld], async () => false);
    await press();
    await tick(500);
    expect(lines()).toEqual(['Could not check — is the server running?', 'Could not check — is the server running?']);
    expect(live()).toBe('Could not check — is the server running?');
  });

  it('clears the line while the next check runs', async () => {
    openWith([KOTLIN], async () => true);
    await press();
    await tick(500);
    await press();
    expect(lines()).toEqual([]);
    expect(live()).toBe('');
  });

  it('shows each section its own result, from its own state, and reads them with language names', async () => {
    const tooOld: LspSetupNoticeLanguage = { ...lang('typescript', 'TypeScript', 'tsc'), state: 'too_old', version: '4.9.5', installSupported: false };
    openWith([KOTLIN, tooOld], async () => true);
    await press(0);
    expect(buttons('Checking…')).toHaveLength(2);
    await tick(500);
    expect(lines()).toEqual(['Still not found.', 'Still tsc 4.9.5 — 7+ required.']);
    expect(live()).toBe('Kotlin: Still not found. TypeScript: Still tsc 4.9.5 — 7+ required.');
  });

  it('words the result from the state after the check when a language went missing to too_old', async () => {
    let resolve!: (ok: boolean) => void;
    openWith([KOTLIN], () => new Promise<boolean>((r) => (resolve = r)));
    await press();
    // The re-check turned the language into a too_old one before the popover re-rendered with the result.
    act(() => root!.render(rowElement([{ ...KOTLIN, state: 'too_old', version: '1.2.3' }])));
    await act(async () => resolve(true));
    await tick(500);
    expect(lines()).toEqual(['Still kotlin-lsp 1.2.3 — 7+ required.']);
  });

  it('does not throw when the check resolves after the popover closed', async () => {
    let resolve!: (ok: boolean) => void;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    openWith([KOTLIN], () => new Promise<boolean>((r) => (resolve = r)));
    await press();
    act(() => closeButton().click());
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => resolve(true));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('leaves a language in an install step out of the live region, and names none when one line is left', async () => {
    const ts: LspSetupNoticeLanguage = lang('typescript', 'TypeScript', 'tsc');
    openWith([KOTLIN, ts], async () => true);
    set('typescript', { status: 'confirm' });
    await press();
    await tick(500);
    expect(lines()).toEqual(['Still not found.']);
    expect(live()).toBe('Still not found.');
  });

  it('names no language when the others are already ok', async () => {
    const ok: LspSetupNoticeLanguage = { ...KOTLIN, id: 'swift', name: 'Swift', server: 'sourcekit-lsp', state: 'ok' };
    openWith([KOTLIN, ok], async () => true);
    await press();
    await tick(500);
    expect(live()).toBe('Still not found.');
  });

  const TS_INSTALLABLE = lang('typescript', 'TypeScript', 'tsc');

  it('keeps the live region text fixed when an install starts after the result', async () => {
    openWith([KOTLIN, TS_INSTALLABLE], async () => true);
    await press();
    await tick(500);
    expect(lines()).toEqual(['Still not found.', 'Still not found.']);
    expect(live()).toBe('Kotlin: Still not found. TypeScript: Still not found.');
    set('typescript', { status: 'confirm' });
    expect(lines()).toEqual(['Still not found.']);
    expect(live()).toBe('Kotlin: Still not found. TypeScript: Still not found.');
  });

  // The UI never writes an install state for a manual language; this pins `recheckLineFor`'s
  // `installSupported` check against a store that holds one anyway.
  it('keeps a manual language\'s line whatever the install store holds for it', async () => {
    openWith([KOTLIN], async () => true);
    set('kotlin', { status: 'confirm' });
    await press();
    await tick(500);
    expect(lines()).toEqual(['Still not found.']);
    expect(live()).toBe('Still not found.');
  });

  it('reads a failure once, and a language in an install step has no visible line for it', async () => {
    openWith([KOTLIN, TS_INSTALLABLE], async () => false);
    set('typescript', { status: 'confirm' });
    await press();
    await tick(500);
    expect(lines()).toEqual(['Could not check — is the server running?']);
    expect(live()).toBe('Could not check — is the server running?');
  });

  it('replaces the live text when a second check fails after a first one succeeded', async () => {
    const check = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    openWith([KOTLIN], check);
    await press();
    await tick(500);
    expect(live()).toBe('Still not found.');
    await press();
    await tick(500);
    expect(live()).toBe('Could not check — is the server running?');
  });
});

// -- C# with its server installed but no .NET 10 runtime (docs/design.md §8 "C#") ----------------

describe('LspSetupPopover for a missing .NET runtime', () => {
  const CSHARP: LspSetupNoticeLanguage = {
    ...lang('csharp', 'C#', 'roslyn-language-server'),
    installCommand: 'dotnet tool install --global roslyn-language-server --prerelease',
    missingReason: 'dotnet_runtime',
  };
  const lines = () => [...dialog().querySelectorAll('span')].filter((e) => e.className.includes('recheckResult')).map((e) => e.textContent);

  beforeEach(() => vi.mocked(apiGet).mockClear());

  it('shows the heading, the sentence and only Don\'t show / Check again: no Install…, no command, no install-plan', async () => {
    open([CSHARP]);
    expect(dialog().textContent).toContain('.NET 10 is required');
    expect(dialog().textContent).toContain(
      'roslyn-language-server is installed, but it needs the .NET 10 runtime. Hover, peek, and Calls for C# files need it. Install .NET SDK 10 or later (https://dotnet.microsoft.com/download), then Check again.',
    );
    expect([...dialog().querySelectorAll('button')].map((b) => b.textContent)).toEqual(['', 'Don\u2019t show for C#', 'Check again']);
    expect(dialog().querySelector('code')).toBeNull();
    expect(dialog().textContent).not.toContain('Install it');
    expect(vi.mocked(apiGet).mock.calls.map((c) => c[0])).not.toContain('/api/lsp/csharp/install-plan');
  });

  it('keeps the .NET heading and row text when a failed install is left in the store', () => {
    set('csharp', FAILED);
    open([CSHARP]);
    expect(container!.textContent).not.toContain("Couldn't install");
    expect(dialog().querySelector('[class*="heading"]')!.textContent).toBe('.NET 10 is required');
    expect(container!.textContent).toContain('C# needs .NET 10');
    set('csharp', undefined);
  });

  it('says Still needs .NET 10. after Check again', async () => {
    vi.useFakeTimers();
    try {
      open([CSHARP]);
      await act(async () => buttons('Check again')[0].click());
      await act(async () => void vi.advanceTimersByTime(500));
      expect(lines()).toEqual(['Still needs .NET 10.']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still asks for the plan and offers Install… for an ordinary missing C#', async () => {
    open([{ ...CSHARP, missingReason: null }]);
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(vi.mocked(apiGet).mock.calls.map((c) => c[0])).toContain('/api/lsp/csharp/install-plan');
    expect(buttons('Install…')).toHaveLength(1);
  });
});

describe('the missing tool in the popover (Issue #1656)', () => {
  const PYTHON = { ...lang('python', 'Python', 'ty'), installCommand: 'uv tool install ty@latest' };
  const GO_CMD = { ...GO, installCommand: 'go install golang.org/x/tools/gopls@latest' };
  const INTRO = 'Install it, then check again:';
  const noToolFor = (ids: string[]) =>
    vi.mocked(apiGet).mockImplementation((async (path: string) => {
      if (path === '/api/setup') return SETUP_OK;
      const id = path.split('/')[3];
      return { command: 'cmd', tool: ids.includes(id) ? null : { name: 'go', path: null, version: null }, target_dir: null };
    }) as typeof apiGet);
  const settleAll = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  const text = () => dialog().textContent!;
  const UV_LINE = "serpiff couldn't find `uv` on PATH, so it can't install ty for you. Install uv (https://docs.astral.sh/uv/getting-started/installation/), then run:";
  const GO_LINE = "serpiff couldn't find `go` on PATH, so it can't install gopls for you. Install Go, then run:";

  afterEach(() => {
    vi.mocked(apiGet).mockImplementation((async (path: string) => {
      if (path === '/api/setup') return SETUP_OK;
      return { command: 'cmd', tool: { name: 'go', path: null, version: null }, target_dir: null };
    }) as typeof apiGet);
  });

  it('says it for one language without repeating Install it, then check again: after it', async () => {
    noToolFor(['python']);
    open([PYTHON]);
    await settleAll();
    expect(text()).toContain(UV_LINE);
    expect(text()).not.toContain(INTRO);
  });

  it('keeps the intro and the plain description when a tool is there', async () => {
    noToolFor([]);
    open([PYTHON]);
    await settleAll();
    expect(text()).not.toContain('on PATH');
    expect(text()).toContain(INTRO);
    expect(buttons('Install…')).toHaveLength(1);
  });

  it('offers Install… and no PATH sentence for a tool on PATH whose version could not be read (Issue #1662)', async () => {
    vi.mocked(apiGet).mockImplementation((async (path: string) => {
      if (path === '/api/setup') return SETUP_OK;
      return { command: 'cmd', tool: { name: 'uv', path: '/usr/local/bin/uv', version: null }, target_dir: null };
    }) as typeof apiGet);
    open([PYTHON]);
    await settleAll();
    expect(text()).not.toContain('on PATH');
    expect(text()).toContain(INTRO);
    expect(buttons('Install…')).toHaveLength(1);
  });

  it('keeps the intro and no tool sentence while the plan has not answered yet', async () => {
    vi.mocked(apiGet).mockImplementation((async (path: string) => {
      if (path === '/api/setup') return SETUP_OK;
      return new Promise(() => {});
    }) as typeof apiGet);
    open([PYTHON]);
    await settleAll();
    expect(text()).not.toContain('on PATH');
    expect(text()).toContain(INTRO);
    expect(buttons('Check again')).toHaveLength(1);
  });

  it('keeps the intro and no tool sentence when the plan could not be fetched; two languages keep their status lines', async () => {
    vi.mocked(apiGet).mockImplementation((async (path: string) => {
      if (path === '/api/setup') return SETUP_OK;
      throw new Error('down');
    }) as typeof apiGet);
    open([PYTHON]);
    await settleAll();
    expect(text()).not.toContain('on PATH');
    expect(text()).toContain(INTRO);
    act(() => root!.unmount());
    container!.remove();
    open([GO_CMD, PYTHON]);
    await settleAll();
    expect(text()).not.toContain('on PATH');
    expect(text()).toContain('gopls not installed');
    expect(text()).toContain('ty not installed');
    expect(text()).not.toContain(INTRO);
  });

  it('turns Check again into the same Install… button, focus kept, when the plan finds its tool', async () => {
    noToolFor(['python']);
    open([PYTHON]);
    await settleAll();
    const button = buttons('Check again')[0];
    button.focus();
    expect(document.activeElement).toBe(button);
    noToolFor([]);
    await act(async () => {
      button.click();
      await qc.invalidateQueries({ queryKey: keys.lspInstallPlan('python') });
    });
    await settleAll();
    expect(buttons('Check again')).toHaveLength(0);
    expect(buttons('Install…')[0]).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(text()).not.toContain('Run');
    expect(useAppStore.getState().lspInstall['python']).toBeUndefined();
  });

  it('says it for two or more languages in place of the status line, under each heading', async () => {
    noToolFor(['python', 'go']);
    open([GO_CMD, PYTHON]);
    await settleAll();
    expect(text()).toContain(GO_LINE);
    expect(text()).toContain(UV_LINE);
    expect(text()).not.toContain('not installed');
    expect(text()).not.toContain(INTRO);
  });

  it('shows the status line only for the language whose tool is there', async () => {
    noToolFor(['python']);
    open([GO_CMD, PYTHON]);
    await settleAll();
    expect(text()).toContain(UV_LINE);
    expect(text()).not.toContain('`go`');
    expect(text()).toContain('gopls not installed');
  });
});
