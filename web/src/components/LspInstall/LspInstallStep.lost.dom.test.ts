// @vitest-environment happy-dom
//
// `LspInstallStep` after a lost connection (Issue #854): the state keeps a mark, not a sentence, so the
// text follows the language of the moment it is drawn in.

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
  useAppStore.setState({ language: 'ja' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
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

describe('LspInstallStep with a lost connection', () => {
  it('words the lost connection in the language it is drawn in', () => {
    render({ status: 'error', exitCode: null, outputTail: '', timedOut: false, lostConnection: true });
    expect(container.textContent).toContain('終わったか確認できないまま接続が切れました');
    act(() => useAppStore.setState({ language: 'en' }));
    expect(container.textContent).toContain('Lost the connection before learning whether this finished');
  });
});
