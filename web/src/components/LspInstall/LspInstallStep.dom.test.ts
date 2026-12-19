// @vitest-environment happy-dom
//
// `LspInstallStep`'s live region (Issue #603): one visually hidden `aria-live` line that stays
// the same DOM element from confirm through running to success / failure, and says each state.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { LspInstallUiState } from '../../lib/lspInstall';
import { useAppStore } from '../../store';
import { LspInstallStep } from './LspInstallStep';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMMAND = 'go install golang.org/x/tools/gopls@latest';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(state: LspInstallUiState, installedVersion: string | null = null) {
  act(() =>
    root.render(
      createElement(LspInstallStep, {
        state,
        serverName: 'gopls',
        displayName: 'Go',
        command: COMMAND,
        tool: null,
        targetDir: null,
        installedVersion,
        onCancel: () => {},
        onRun: () => {},
      }),
    ),
  );
}

const live = () => container.querySelectorAll('[aria-live="polite"]');

describe('LspInstallStep live region', () => {
  it('is one element that stays mounted and reads each state', () => {
    render({ status: 'confirm' });
    expect(live()).toHaveLength(1);
    const el = live()[0];
    expect(el.textContent).toBe('');

    render({ status: 'running' });
    expect(live()[0]).toBe(el);
    expect(el.textContent).toBe(`Running ${COMMAND}`);

    render({ status: 'success' }, 'v0.20.0');
    expect(live()[0]).toBe(el);
    expect(el.textContent).toBe('gopls installed');

    render({ status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false });
    expect(live()[0]).toBe(el);
    expect(el.textContent).toBe('go exited with status 1');

    render({ status: 'confirm' });
    expect(live()[0]).toBe(el);
    expect(el.textContent).toBe('');
  });

  it('does not re-read the success line when the version lands', () => {
    render({ status: 'success' });
    expect(live()[0].textContent).toBe('gopls installed');
    render({ status: 'success' }, 'v0.20.0');
    expect(live()[0].textContent).toBe('gopls installed');
  });
});

describe('LspInstallStep in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('words the confirm box, the running line, the live region and the failure', () => {
    render({ status: 'confirm' });
    expect(container.textContent).toContain('serpiffは次のコマンドをこのマシンで実行します：');
    expect([...container.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['キャンセル', '実行']);

    render({ status: 'running' });
    expect(container.querySelector('code')!.nextSibling!.textContent).toBe('を実行しています');
    expect(live()[0].textContent).toBe(`${COMMAND}を実行しています`);

    render({ status: 'success' }, 'v0.20.0');
    expect(container.textContent).toContain('Goファイル向けの言語機能を起動しています');

    render({ status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false });
    expect(container.textContent).toContain('goがステータス1で終了しました');
    expect(container.textContent).toContain('上のエラーを直して再試行するか');
    expect(container.querySelector('button[aria-label="コマンドをコピー"]')).not.toBeNull();
  });
});

describe('LspInstallStep for an update (Issue #1033)', () => {
  const update = { command: 'rustup update stable', latest: '1.98.1', note: 'rust_toolchain' };

  it('shows the update\'s own command, with no Installs to, and Update as the button', () => {
    act(() =>
      root.render(
        createElement(LspInstallStep, {
          state: { status: 'confirm', update },
          serverName: 'rust-analyzer',
          displayName: 'Rust',
          command: 'rustup component add rust-analyzer',
          tool: { name: 'rustup', path: null, version: '1.29.0' },
          targetDir: '/somewhere/bin',
          installedVersion: null,
          onCancel: () => {},
          onRun: () => {},
        }),
      ),
    );
    const text = container.textContent!;
    expect(text).toContain('rustup update stable');
    expect(text).not.toContain('rustup component add');
    expect(text).not.toContain('Installs to');
    expect(text).toContain('rustc and cargo are updated too.');
    expect([...container.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Cancel', 'Update']);
  });

  it('says updated, with the version it went to (not the stale installed one), and that the servers restart', () => {
    act(() =>
      root.render(
        createElement(LspInstallStep, {
          state: { status: 'success', update },
          serverName: 'rust-analyzer',
          displayName: 'Rust',
          command: 'rustup component add rust-analyzer',
          tool: null,
          targetDir: null,
          installedVersion: '1.97.0',
          onCancel: () => {},
          onRun: () => {},
        }),
      ),
    );
    expect(container.textContent).toContain('rust-analyzer 1.98.1');
    expect(container.textContent).not.toContain('1.97.0');
    expect(container.textContent).toContain('Language features for Rust files will restart with the new version.');
    expect(live()[0].textContent).toBe('rust-analyzer updated');
  });

  it('reads the update\'s command in the running live region and the failure line', () => {
    const failed: LspInstallUiState = { status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false, update };
    act(() =>
      root.render(
        createElement(LspInstallStep, {
          state: failed,
          serverName: 'rust-analyzer',
          displayName: 'Rust',
          command: 'rustup component add rust-analyzer',
          tool: null,
          targetDir: null,
          installedVersion: null,
          onCancel: () => {},
          onRun: () => {},
        }),
      ),
    );
    expect(live()[0].textContent).toBe('rustup exited with status 1');
    expect(container.textContent).toContain('rustup update stable');
  });
});
