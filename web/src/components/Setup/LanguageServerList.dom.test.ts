// @vitest-environment happy-dom
//
// The language server rows (docs/design.md §22 「初回起動の案内」 ④): ✓ with the version, `Install…` only
// where serpiff can install and the tool is there, a link where it cannot, `無効`, and the install step in the row.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETUP_OK, withDotnetRuntimeMissing, withLanguage } from '../../../.storybook/fixtures';
import { useRecheckLanguageServers, useSetup } from '../../api/queries';
import type { LspInstallPlan, SetupInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { LanguageServerList } from './LanguageServerList';

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock('../../lib/platform', () => ({
  get isMac() {
    return platform.mac;
  },
}));

const runInstall = vi.fn<(qc: unknown, id: string) => Promise<void>>();
const runUpdate = vi.fn<(qc: unknown, id: string, update: unknown) => Promise<void>>();
vi.mock('../../lib/lspInstall', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lspInstall')>()),
  runLspInstall: (qc: unknown, id: string) => runInstall(qc, id),
  runLspUpdate: (qc: unknown, id: string, update: unknown) => runUpdate(qc, id, update),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: async () => undefined,
}));

const openExternal = vi.fn<(href: string, isApp: boolean) => void>();
vi.mock('../../lib/externalLink', () => ({
  openExternal: (href: string, app: boolean) => openExternal(href, app),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GO_PLAN: LspInstallPlan = {
  command: 'go install golang.org/x/tools/gopls@latest',
  tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.24.2' },
  target_dir: '/Users/me/go/bin',
};

let container: HTMLDivElement;
let root: Root;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
const item = (name: string) =>
  [...container.querySelectorAll('li')].find((li) => li.querySelector('span')?.textContent === name)!;

async function mount(info: SetupInfo) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(LanguageServerList, { info })));
  });
  await settle();
}

async function mountEn(info: SetupInfo) {
  useAppStore.setState({ language: 'en' });
  await mount(info);
}

beforeEach(() => {
  platform.mac = true;
  useAppStore.setState({ ...useAppStore.getInitialState(), language: 'ja' }, true);
  apiGet.mockReset();
  runInstall.mockReset();
  runUpdate.mockReset();
  runInstall.mockImplementation(async (_qc, id) => {
    useAppStore.getState().setLspInstallState(id, { status: 'running' });
  });
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/lsp/go/install-plan') return GO_PLAN;
    if (path === '/api/lsp/rust/install-plan') return { command: 'rustup component add rust-analyzer', tool: null, target_dir: null };
    if (path === '/api/lsp/typescript/install-plan') return { command: 'npm i -g typescript', tool: null, target_dir: null };
    throw new Error(`unexpected GET ${path}`);
  });
  openExternal.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

const extras: HTMLElement[] = [];

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  for (const el of extras.splice(0)) el.remove();
});

const UPDATES = {
  checked_at: '2026-11-10T00:12:34Z',
  checking: false,
  languages: {
    go: { current: 'v0.18.1', latest: 'v0.24.0', update_command: 'go install golang.org/x/tools/gopls@latest' },
    rust: { current: '1.84.0', latest: '1.98.1', update_command: 'rustup update stable', note: 'rust_toolchain' },
  },
};

describe('an installed server with a newer version (Issue #1033)', () => {
  beforeEach(() => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/lsp/updates') return UPDATES;
      if (path === '/api/lsp/go/install-plan') return GO_PLAN;
      if (path === '/api/lsp/rust/install-plan') {
        return { command: 'rustup component add rust-analyzer', tool: { name: 'rustup', path: '/Users/me/.cargo/bin/rustup', version: '1.29.0' }, target_dir: null };
      }
      throw new Error(`unexpected GET ${path}`);
    });
  });

  it('shows the installed version, → <new> が利用できます and Update… on that row only', async () => {
    await mount(SETUP_OK);
    const text = item('Go').textContent!;
    expect(text).toContain('v0.18.1');
    expect(text).toContain('→ v0.24.0が利用できます');
    const update = item('Go').querySelector('button')!;
    expect(update.textContent).toBe('更新…');
    expect(update.getAttribute('aria-label')).toBe('goplsを更新');
    // TypeScript has no newer version: ✓ and its version only.
    expect(item('TypeScript').textContent).not.toContain('利用できます');
    expect(item('TypeScript').querySelector('button')).toBeNull();
  });

  it('says it in English', async () => {
    useAppStore.setState({ language: 'en' });
    await mount(SETUP_OK);
    expect(item('Go').textContent).toContain('→ v0.24.0 available');
    expect(item('Go').querySelector('button')!.textContent).toBe('Update…');
  });

  it('shows nothing for a language that is not ok, even with an update listed', async () => {
    await mount(withLanguage(SETUP_OK, 'go', 'too_old', 'v0.1.0'));
    expect(item('Go').textContent).not.toContain('利用できます');
  });

  it('Update… takes the command, the version and the note into the shared state and shows the confirm step', async () => {
    await mount(SETUP_OK);
    await click(item('Rust').querySelector('button')!);
    expect(useAppStore.getState().lspInstall.rust).toEqual({
      status: 'confirm',
      update: { command: 'rustup update stable', latest: '1.98.1', note: 'rust_toolchain' },
    });
    await settle();
    const text = item('Rust').textContent!;
    expect(text).toContain('rustup update stable');
    expect(text).toContain('/Users/me/.cargo/bin/rustup (1.29.0)');
    expect(text).toContain('動いているrust-analyzerは更新の後に起動し直します');
    expect(text).toContain('rustcとcargoも更新されます');
    // An update does not say where it installs to.
    expect(text).not.toContain('インストール先');
    // The right side is the step's now, not the version / Update… again.
    expect(text).not.toContain('→ v');
    expect(apiGet).toHaveBeenCalledWith('/api/lsp/rust/install-plan');
  });

  it('shows the install row, not the update failure, once the language went missing', async () => {
    const update = { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null };
    useAppStore.getState().setLspInstallState('go', { status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false, update });
    await mount(withLanguage(SETUP_OK, 'go', 'missing'));
    expect(item('Go').textContent).not.toContain('更新できませんでした');
    expect(item('Go').querySelector('button')!.textContent).toBe('インストール…');
    expect(useAppStore.getState().lspInstall.go).toBeDefined();
  });

  it('hands focus to the language name when Update… is pressed, and back to Update… after Cancel', async () => {
    await mount(SETUP_OK);
    const goUpdate = item('Go').querySelector('button')!;
    goUpdate.focus();
    await click(goUpdate);
    await settle();
    expect(document.activeElement).toBe(item('Go').querySelector('span'));
    const cancel = [...item('Go').querySelectorAll('button')].find((b) => b.textContent === 'キャンセル')!;
    await click(cancel);
    await settle();
    expect(document.activeElement).toBe(item('Go').querySelector('button'));
    expect(document.activeElement?.textContent).toBe('更新…');
  });

  it('shows the configured command when it is an absolute path, and not a bare command name', async () => {
    const info = { ...SETUP_OK, languages: { ...SETUP_OK.languages, go: { ...SETUP_OK.languages.go!, command: '/opt/tools/gopls' } } };
    await mount(info);
    await click(item('Go').querySelector('button')!);
    await settle();
    expect(item('Go').textContent).toContain('設定のコマンド');
    expect(item('Go').textContent).toContain('/opt/tools/gopls');
    await click(item('Rust').querySelector('button')!);
    await settle();
    expect(item('Rust').textContent).not.toContain('設定のコマンド');
  });

  it('does not fetch an install plan until Update… is pressed', async () => {
    await mount(SETUP_OK);
    expect(apiGet).not.toHaveBeenCalledWith('/api/lsp/go/install-plan');
  });

  it('runs the update (not an install) from the confirm step, and Cancel puts the row back', async () => {
    await mount(SETUP_OK);
    await click(item('Go').querySelector('button')!);
    await settle();
    const buttons = [...item('Go').querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['キャンセル', '更新']);
    await click(buttons[1]);
    expect(runInstall).not.toHaveBeenCalled();
    expect(runUpdate).toHaveBeenCalledWith(expect.anything(), 'go', {
      command: 'go install golang.org/x/tools/gopls@latest',
      latest: 'v0.24.0',
      note: null,
    });
    useAppStore.getState().setLspInstallState('go', undefined);
    await settle();
    expect(item('Go').textContent).toContain('→ v0.24.0が利用できます');
  });

  it('after a failed update, Try again… asks for the confirmation again with the same update', async () => {
    await mount(SETUP_OK);
    const update = { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null };
    await act(async () => {
      useAppStore.getState().setLspInstallState('go', { status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false, update });
    });
    await settle();
    expect(item('Go').textContent).toContain('goがステータス1で終了しました');
    const retry = [...item('Go').querySelectorAll('button')].find((b) => b.textContent === '再試行…')!;
    await click(retry);
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'confirm', update });
  });
});

describe('LanguageServerList', () => {
  it('shows ✓ and the version of a server that is there, and ✓ alone without a version', async () => {
    await mount(withLanguage(SETUP_OK, 'rust', 'ok', null));
    expect(item('Go').textContent).toContain('gopls');
    expect(item('Go').textContent).toContain('✓');
    expect(item('Go').textContent).toContain('v0.18.1');
    expect(item('Rust').textContent).toContain('✓');
    expect(item('Rust').textContent).not.toMatch(/\d/);
    expect(container.querySelector('button')).toBeNull();
  });

  it('offers Install… where serpiff can install and the tool is there, and runs the step in the row', async () => {
    await mount(withLanguage(SETUP_OK, 'go', 'missing'));
    const install = item('Go').querySelector('button')!;
    expect(install.textContent).toBe('インストール…');
    expect(install.getAttribute('aria-label')).toBe('goplsをインストール');
    await click(install);
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'confirm' });
    expect(item('Go').textContent).toContain('go install golang.org/x/tools/gopls@latest');
    expect(item('Go').textContent).toContain('/Users/me/go/bin');
    // Another language's row is left alone.
    expect(item('TypeScript').textContent).not.toContain('Install');
  });

  it('hands focus to the language name when Install… is pressed, and back to Install… after Cancel', async () => {
    await mount(withLanguage(SETUP_OK, 'go', 'missing'));
    await click(item('Go').querySelector('button')!);
    await settle();
    expect(document.activeElement).toBe(item('Go').querySelector('span'));
    const cancel = [...item('Go').querySelectorAll('button')].find((b) => b.textContent === 'キャンセル')!;
    await click(cancel);
    await settle();
    expect(document.activeElement?.textContent).toBe('インストール…');
  });

  it('shows the command instead when the install tool is not on the PATH', async () => {
    await mount(withLanguage(SETUP_OK, 'rust', 'missing'));
    expect(item('Rust').querySelector('button')).toBeNull();
    expect(item('Rust').textContent).toContain('rustup component add rust-analyzer');
  });

  it('links to the install page when serpiff cannot install and install_command is a URL', async () => {
    const info = withLanguage(SETUP_OK, 'swift', 'missing');
    info.languages.swift = { ...info.languages.swift!, install_command: 'https://www.swift.org/install/' };
    await mount(info);
    expect(item('Swift').querySelector('button')).toBeNull();
    const link = item('Swift').querySelector('a')!;
    expect(link.getAttribute('href')).toBe('https://www.swift.org/install/');
    await click(link);
    expect(openExternal).toHaveBeenCalledWith('https://www.swift.org/install/', false);
  });

  it('shows the command when serpiff cannot install and install_command is a command (macOS)', async () => {
    await mount(withLanguage(SETUP_OK, 'swift', 'missing'));
    expect(item('Swift').querySelector('a, button')).toBeNull();
    expect(item('Swift').textContent).toContain('ターミナルでxcode-select --install' + 'を実行してください');
  });

  describe('Kotlin whose build has expired (Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ")', () => {
    const expired = (): SetupInfo => {
      const info = withLanguage(SETUP_OK, 'kotlin', 'ok', '271.2085.0-EAP');
      info.languages.kotlin = { ...info.languages.kotlin!, expired: true };
      return info;
    };

    it('shows 期限切れ（版） in place of the check, with the update command to copy (macOS)', async () => {
      await mount(expired());
      const kotlin = item('Kotlin');
      expect(kotlin.textContent).toContain('期限切れ（271.2085.0-EAP）');
      expect(kotlin.textContent).not.toContain('✓');
      expect([...kotlin.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
        'brew upgrade --cask kotlin-lsp && xattr -dr com.apple.quarantine "$(brew --prefix)/Caskroom/kotlin-lsp"',
      ]);
      expect(kotlin.querySelector('a')).toBeNull();
    });

    it('links to the releases page instead of a command elsewhere', async () => {
      platform.mac = false;
      await mount(expired());
      const kotlin = item('Kotlin');
      expect(kotlin.textContent).toContain('期限切れ（271.2085.0-EAP）');
      expect(kotlin.querySelectorAll('code')).toHaveLength(0);
      const link = kotlin.querySelector('a')!;
      expect(link.getAttribute('href')).toBe('https://github.com/Kotlin/kotlin-lsp/releases');
      expect(link.getAttribute('aria-label')).toBe('kotlin-lspの新しい版を入れる（外部サイト）');
      expect(link.textContent).toContain('新しい版を入れる');
      await click(link);
      expect(openExternal).toHaveBeenCalledWith('https://github.com/Kotlin/kotlin-lsp/releases', false);
    });

    it('offers no Update… over an expired build even when the updates list has Kotlin', async () => {
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/lsp/updates') {
          return { ...UPDATES, languages: { kotlin: { current: '271.2085.0-EAP', latest: '999.0.0', update_command: 'brew upgrade kotlin-lsp' } } };
        }
        throw new Error(`unexpected GET ${path}`);
      });
      await mount(expired());
      expect(item('Kotlin').textContent).not.toContain('999.0.0');
      expect([...item('Kotlin').querySelectorAll('button')].map((b) => b.textContent)).not.toContain('更新…');
      expect(item('Kotlin').textContent).toContain('期限切れ');
    });

    it('keeps ✓ for a Kotlin that has not expired', async () => {
      await mount(withLanguage(SETUP_OK, 'kotlin', 'ok', '271.2085.0-EAP'));
      expect(item('Kotlin').textContent).toContain('271.2085.0-EAP');
      expect(item('Kotlin').textContent).not.toContain('期限切れ');
    });
  });

  describe('C# missing the .NET runtime (docs/design.md §8 "C#")', () => {
    it('shows the need and the link in Japanese, with no Install…, no command and no install-plan fetch', async () => {
      await mount(withDotnetRuntimeMissing(SETUP_OK));
      const row = item('C#');
      expect(row.querySelector('button')).toBeNull();
      expect(row.textContent).toContain('.NET 10が必要');
      expect(row.textContent).toContain('入れ方');
      const link = row.querySelector('a')!;
      expect(link.getAttribute('href')).toBe('https://dotnet.microsoft.com/download');
      expect(link.getAttribute('aria-label')).toBe('.NET SDKの入れ方（外部サイト）');
      expect(row.textContent).toContain(
        'roslyn-language-serverは入っていますが、動かすには.NET 10のランタイムが要ります。.NET SDK 10以上を入れてから、再チェックしてください',
      );
      expect(row.textContent).not.toContain('dotnet tool install');
      expect(apiGet).not.toHaveBeenCalledWith('/api/lsp/csharp/install-plan');
      await click(link);
      expect(openExternal).toHaveBeenCalledWith('https://dotnet.microsoft.com/download', false);
    });

    it('says it in English when the UI language is English', async () => {
      useAppStore.setState({ language: 'en' });
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: qc }, createElement(LanguageServerList, { info: withDotnetRuntimeMissing(SETUP_OK) })),
        );
      });
      await settle();
      const row = item('C#');
      expect(row.textContent).toContain('.NET 10 needed');
      expect(row.textContent).toContain('How to install');
      expect(row.querySelector('a')!.getAttribute('aria-label')).toBe('How to install .NET SDK (external site)');
      expect(row.textContent).toContain('roslyn-language-server is installed but needs the .NET 10 runtime. Install .NET SDK 10 or later, then Re-check.');
      expect(row.querySelector('button')).toBeNull();
    });

    it('keeps the ordinary missing C# as it was: the plan is asked and Install… is offered', async () => {
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/lsp/csharp/install-plan') {
          return { command: 'dotnet tool install --global roslyn-language-server', tool: { name: 'dotnet', path: '/usr/local/bin/dotnet', version: '10.0.100' }, target_dir: '/Users/me/.dotnet/tools' };
        }
        throw new Error(`unexpected GET ${path}`);
      });
      await mount(withLanguage(SETUP_OK, 'csharp', 'missing'));
      expect(apiGet).toHaveBeenCalledWith('/api/lsp/csharp/install-plan');
      expect(item('C#').querySelector('button')!.textContent).toBe('インストール…');
      expect(item('C#').textContent).not.toContain('.NET 10');
    });
  });

  it('says 古い版 for a too_old server even without a version, and adds the pnpm/yarn hint for TypeScript', async () => {
    await mount(withLanguage(SETUP_OK, 'typescript', 'too_old', null));
    const text = item('TypeScript').textContent!;
    expect(text).toContain('古い版');
    expect(text).not.toContain('古い版（');
    expect(text).toContain('[lsp.servers.typescript].command' + 'にネイティブのtsc.exeを直接指定');
    // With a version the shim is not the cause: no hint.
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(withLanguage(SETUP_OK, 'typescript', 'too_old', '4.9.5'));
    expect(item('TypeScript').textContent).toContain('古い版（4.9.5）');
    expect(item('TypeScript').textContent).not.toContain('tsc.exe');
  });

  it('keeps the bare command and Node.js is needed when the TypeScript install plan could not be fetched', async () => {
    apiGet.mockRejectedValue(new Error('down'));
    await mount(withLanguage(SETUP_OK, 'typescript', 'missing'));
    expect(item('TypeScript').querySelector('button')).toBeNull();
    expect(item('TypeScript').querySelector('a')).toBeNull();
    expect(item('TypeScript').textContent).toContain('npm install -g typescript' + 'を実行してください（Node.jsが必要です）');
    expect(item('Rust').textContent).not.toContain('Node.js');
  });

  it('names the switch that disabled a language on hover', async () => {
    await mount(withLanguage(SETUP_OK, 'go', 'disabled'));
    const label = item('Go').querySelector('[title]')!;
    expect(label.getAttribute('title')).toBe('[lsp.servers.go] enabled = false in config.toml');
    expect(label.textContent).toBe('無効: [lsp.servers.go] enabled = false in config.toml');
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount({ ...withLanguage(SETUP_OK, 'go', 'disabled'), lsp_enabled: false });
    const again = item('Go').querySelector('[title]')!;
    expect(again.getAttribute('title')).toBe('[lsp] enabled = false in config.toml');
  });

  it('says Node.js is required in a sentence of its own in English when the plan could not be fetched', async () => {
    apiGet.mockRejectedValue(new Error('down'));
    await mountEn(withLanguage(SETUP_OK, 'typescript', 'missing'));
    expect(item('TypeScript').textContent).toContain('Run npm install -g typescript in a terminal. Node.js is required.');
  });

  describe('the install tool is not on PATH (Issue #1656)', () => {
    const NO_TOOL = (command: string) => ({ command, tool: null, target_dir: null });
    const CASES = [
      { id: 'go', name: 'Go', tool: 'go', cmd: 'go install golang.org/x/tools/gopls@latest', ja: 'Go', en: 'Go', url: 'https://go.dev/doc/install' },
      { id: 'typescript', name: 'TypeScript', tool: 'npm', cmd: 'npm i -g typescript', ja: 'Node.js', en: 'Node.js', url: 'https://nodejs.org/en/download' },
      { id: 'rust', name: 'Rust', tool: 'rustup', cmd: 'rustup component add rust-analyzer', ja: 'rustup', en: 'rustup', url: 'https://rustup.rs' },
      { id: 'csharp', name: 'C#', tool: 'dotnet', cmd: 'dotnet tool install --global roslyn-language-server --prerelease', ja: '.NET SDK 10以降', en: '.NET SDK 10 or later', url: 'https://dotnet.microsoft.com/download' },
      { id: 'python', name: 'Python', tool: 'uv', cmd: 'uv tool install ty@latest', ja: 'uv', en: 'uv', url: 'https://docs.astral.sh/uv/getting-started/installation/' },
      { id: 'perl', name: 'Perl', tool: 'cargo', cmd: 'cargo install --locked perl-lsp', ja: 'cargoを含むRust', en: 'Rust with cargo', url: 'https://rustup.rs' },
    ];
    // The row as the server reports it (`install_command` from `LspLanguage::install_command`; `SETUP_OK` has older words, and no Perl).
    const missingRow = (c: (typeof CASES)[number], state: 'missing' | 'too_old' = 'missing', version: string | null = null): SetupInfo => {
      const base = SETUP_OK.languages[c.id] ?? { ...SETUP_OK.languages.go!, name: c.name, server: 'perl-lsp' };
      return { ...SETUP_OK, languages: { ...SETUP_OK.languages, [c.id]: { ...base, install_command: c.cmd, state, version, missing_reason: null } } };
    };
    beforeEach(() => {
      apiGet.mockImplementation(async (path) => {
        const c = CASES.find((k) => path === `/api/lsp/${k.id}/install-plan`);
        if (c) return NO_TOOL(c.cmd);
        throw new Error(`unexpected GET ${path}`);
      });
    });

    it('offers Install… and no PATH guidance for a tool found on PATH whose version check failed (Issue #1662)', async () => {
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/lsp/go/install-plan') {
          return { command: CASES[0]!.cmd, tool: { name: 'go', path: '/opt/homebrew/bin/go', version: null }, target_dir: null };
        }
        throw new Error(`unexpected GET ${path}`);
      });
      await mount(missingRow(CASES[0]!));
      const row = item('Go');
      expect(row.querySelector('button')!.textContent).toBe('インストール…');
      expect(row.textContent).not.toContain('PATHに見つかりません');
    });

    it.each(CASES)('$name: names $tool, what to install and the page, in Japanese', async (c) => {
      await mount(missingRow(c));
      const row = item(c.name);
      expect(row.querySelector('button')).toBeNull();
      const link = row.querySelector('a')!;
      expect(link.getAttribute('href')).toBe(c.url);
      expect(link.getAttribute('aria-label')).toBe(`${c.ja}の入れ方（外部サイト）`);
      expect(link.textContent).toContain('入れ方');
      expect(row.textContent).toContain(`${c.tool}がPATHに見つかりません。${c.ja}を入れてから、ターミナルで${c.cmd}を実行してください`);
      expect([...row.querySelectorAll('code')].map((e) => e.textContent)).toEqual([c.tool, c.cmd]);
      expect(row.textContent).not.toContain('（Node.jsが必要です）');
      await click(link);
      expect(openExternal).toHaveBeenCalledWith(link.href, false);
    });

    it.each(CASES)('$name: says it in English', async (c) => {
      await mountEn(missingRow(c));
      const row = item(c.name);
      expect(row.querySelector('a')!.getAttribute('aria-label')).toBe(`How to install ${c.en} (external site)`);
      expect(row.querySelector('a')!.textContent).toContain('How to install');
      expect(row.textContent).toContain(`${c.tool} was not found on PATH. Install ${c.en}, then run ${c.cmd} in a terminal.`);
      expect(row.textContent).not.toContain('Node.js is required.');
    });

    it('also says it for a too_old server, beside 古い版', async () => {
      await mount(withLanguage(SETUP_OK, 'python', 'too_old', '0.0.0'));
      const row = item('Python');
      expect(row.textContent).toContain('古い版（0.0.0）');
      expect(row.querySelector('a')!.getAttribute('href')).toBe('https://docs.astral.sh/uv/getting-started/installation/');
      expect(row.textContent).toContain('uvがPATHに見つかりません。uvを入れてから');
    });

    it('does not say it while the plan is on its way, nor when a tool is there (Install… instead)', async () => {
      apiGet.mockImplementation(() => new Promise(() => {}));
      await mount(withLanguage(SETUP_OK, 'python', 'missing'));
      expect(item('Python').querySelector('a')).toBeNull();
      expect(item('Python').textContent).not.toContain('PATH');
      await act(async () => root.unmount());
      root = createRoot(container);
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/lsp/python/install-plan') return { command: 'uv tool install ty@latest', tool: { name: 'uv', path: '/usr/bin/uv', version: '0.5.0' }, target_dir: null };
        throw new Error(`unexpected GET ${path}`);
      });
      await mount(withLanguage(SETUP_OK, 'python', 'missing'));
      expect(item('Python').querySelector('button')!.textContent).toBe('インストール…');
      expect(item('Python').querySelector('a')).toBeNull();
      expect(item('Python').textContent).not.toContain('PATH');
    });

    it('turns into Install… after Re-check once the tool is on PATH, through the real useRecheckLanguageServers', async () => {
      const info = withLanguage(SETUP_OK, 'python', 'missing');
      let toolThere = false;
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/setup') return info;
        if (path === '/api/lsp/python/install-plan') {
          return { command: 'uv tool install ty@latest', tool: toolThere ? { name: 'uv', path: '/usr/bin/uv', version: '0.5.0' } : null, target_dir: null };
        }
        throw new Error(`unexpected GET ${path}`);
      });
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      function Harness() {
        useSetup();
        const recheck = useRecheckLanguageServers();
        return createElement(
          'div',
          null,
          createElement('button', { id: 'recheck', onClick: () => void recheck() }, 'recheck'),
          createElement(LanguageServerList, { info }),
        );
      }
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
      });
      await settle();
      expect(item('Python').querySelector('a')).not.toBeNull();
      expect(item('Python').querySelector('button')).toBeNull();
      toolThere = true;
      await click(container.querySelector('#recheck')!);
      await settle();
      expect(item('Python').querySelector('button')!.textContent).toBe('インストール…');
      expect(item('Python').querySelector('a')).toBeNull();
      expect(item('Python').textContent).not.toContain('PATH');
    });

    describe('a Re-check that fails', () => {
      const info = withLanguage(SETUP_OK, 'python', 'missing');
      async function mountWithRecheck(qc: QueryClient) {
        function Harness() {
          useSetup();
          const recheck = useRecheckLanguageServers();
          return createElement(
            'div',
            null,
            createElement('button', { id: 'recheck', onClick: () => void recheck() }, 'recheck'),
            createElement(LanguageServerList, { info }),
          );
        }
        await act(async () => {
          root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
        });
        await settle();
        expect(item('Python').querySelector('a')).not.toBeNull();
      }
      const stillGuided = () => {
        expect(item('Python').querySelector('a')).not.toBeNull();
        expect(item('Python').textContent).toContain('uvがPATHに見つかりません');
        expect(item('Python').querySelector('button')).toBeNull();
      };

      it('keeps the guidance when the install plan cannot be fetched again', async () => {
        let planFails = false;
        apiGet.mockImplementation(async (path) => {
          if (path === '/api/setup') return info;
          if (path === '/api/lsp/python/install-plan') {
            if (planFails) throw new Error('down');
            return NO_TOOL('uv tool install ty@latest');
          }
          throw new Error(`unexpected GET ${path}`);
        });
        await mountWithRecheck(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
        planFails = true;
        await click(container.querySelector('#recheck')!);
        await settle();
        stillGuided();
      });

      it('keeps the guidance when setup cannot be fetched again', async () => {
        let setupFails = false;
        apiGet.mockImplementation(async (path) => {
          if (path === '/api/setup') {
            if (setupFails) throw new Error('down');
            return info;
          }
          if (path === '/api/lsp/python/install-plan') return NO_TOOL('uv tool install ty@latest');
          throw new Error(`unexpected GET ${path}`);
        });
        await mountWithRecheck(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
        setupFails = true;
        await click(container.querySelector('#recheck')!);
        await settle();
        stillGuided();
      });
    });

    it('shows neither the link nor the sentence while the install step is on', async () => {
      await mount(withLanguage(SETUP_OK, 'python', 'missing'));
      expect(item('Python').querySelector('a')).not.toBeNull();
      await act(async () => useAppStore.getState().setLspInstallState('python', { status: 'confirm' }));
      expect(item('Python').querySelector('a')).toBeNull();
      expect(item('Python').textContent).not.toContain('PATHに見つかりません');
    });

    it('leaves the C# row that needs the .NET runtime as it was, and a language serpiff cannot install (Kotlin)', async () => {
      await mount(withLanguage(withDotnetRuntimeMissing(SETUP_OK), 'kotlin', 'missing'));
      expect(item('C#').textContent).toContain('.NET 10が必要');
      expect(item('C#').textContent).not.toContain('PATHに見つかりません');
      expect(item('C#').querySelector('a')!.getAttribute('aria-label')).toBe('.NET SDKの入れ方（外部サイト）');
      expect(item('Kotlin').textContent).not.toContain('PATHに見つかりません');
    });
  });

  it('says 無効 for a disabled language and 古い版 for one that is too old', async () => {
    await mount(withLanguage(withLanguage(SETUP_OK, 'kotlin', 'disabled'), 'typescript', 'too_old', '4.9.5'));
    expect(item('Kotlin').textContent).toContain('無効');
    expect(item('Kotlin').querySelector('button, a')).toBeNull();
    expect(item('TypeScript').textContent).toContain('古い版（4.9.5）');
  });

  describe('focus around Run (Issue #603)', () => {
    const FAILED = { status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false } as const;
    const name = (li: Element) => li.querySelector('span')!;
    const buttonNamed = (li: Element, text: string) => [...li.querySelectorAll('button')].find((b) => b.textContent === text)!;
    const setGo = (state: Parameters<ReturnType<typeof useAppStore.getState>['setLspInstallState']>[1]) =>
      act(async () => useAppStore.getState().setLspInstallState('go', state));

    async function run() {
      await mount(withLanguage(SETUP_OK, 'go', 'missing'));
      await click(item('Go').querySelector('button')!);
      await click(buttonNamed(item('Go'), '実行'));
    }

    it('moves focus to the language name when Run is pressed', async () => {
      await mount(withLanguage(SETUP_OK, 'go', 'missing'));
      await click(item('Go').querySelector('button')!);
      buttonNamed(item('Go'), '実行').focus();
      await click(buttonNamed(item('Go'), '実行'));
      expect(runInstall).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(name(item('Go')));
      expect(name(item('Go')).getAttribute('tabindex')).toBe('-1');
    });

    it('hands focus to the retry button on failure', async () => {
      await run();
      await setGo(FAILED);
      expect(document.activeElement).toBe(buttonNamed(item('Go'), '再試行…'));
    });

    it('leaves focus alone on failure when the reader moved it', async () => {
      await run();
      const other = document.createElement('button');
      document.body.appendChild(other);
      extras.push(other);
      other.focus();
      await setGo(FAILED);
      expect(document.activeElement).toBe(other);
    });

    it('does not take focus for a failure that comes after a run ended in success', async () => {
      await run();
      await setGo({ status: 'success' });
      name(item('Go')).focus();
      await setGo(FAILED);
      expect(document.activeElement).toBe(name(item('Go')));
    });

    it('does not move focus when the row mounts on an error already showing', async () => {
      useAppStore.getState().setLspInstallState('go', FAILED);
      await mount(withLanguage(SETUP_OK, 'go', 'missing'));
      // The reader parks focus on the name; an unrelated re-render must not take it away.
      name(item('Go')).focus();
      await act(async () => useAppStore.getState().setLspInstallState('rust', { status: 'confirm' }));
      await mount(withLanguage(SETUP_OK, 'go', 'missing'));
      expect(document.activeElement).toBe(name(item('Go')));
    });

    it('hands focus to the retry button again on a second failure', async () => {
      await run();
      await setGo(FAILED);
      const retry = () => buttonNamed(item('Go'), '再試行…');
      await click(retry());
      await click(buttonNamed(item('Go'), '実行'));
      expect(document.activeElement).toBe(name(item('Go')));
      await setGo(FAILED);
      expect(document.activeElement).toBe(retry());
    });

    it('reads the state in a live region that stays the same element', async () => {
      await mount(withLanguage(SETUP_OK, 'go', 'missing'));
      await click(item('Go').querySelector('button')!);
      const live = item('Go').querySelector('[aria-live="polite"]')!;
      expect(live.textContent).toBe('');
      await click(buttonNamed(item('Go'), '実行'));
      expect(item('Go').querySelector('[aria-live="polite"]')).toBe(live);
      expect(live.textContent).toBe(`${GO_PLAN.command}を実行しています`);
      await setGo(FAILED);
      expect(item('Go').querySelector('[aria-live="polite"]')).toBe(live);
      expect(live.textContent).toBe('goがステータス1で終了しました');
    });
  });
});
