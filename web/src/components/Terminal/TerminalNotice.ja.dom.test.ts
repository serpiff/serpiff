// @vitest-environment happy-dom
//
// `TerminalNotice` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言"): the notices and the
// retry button read the dictionary's `ja` side; the command and the path stay as they are.
// The English texts are in `lib/terminalConnection.test.ts`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from '../../store';
import { TerminalNotice, type TerminalNoticeState } from './TerminalNotice';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function render(state: TerminalNoticeState) {
  act(() => root.render(createElement(TerminalNotice, { state })));
}

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

describe('TerminalNotice in Japanese', () => {
  it('words each notice in Japanese', () => {
    render({ kind: 'no-token' });
    expect(container.textContent).toContain('ターミナルを使うにはserpiffd serve --token <hex>で起動してください');
    render({ kind: 'worktree-missing', path: '/tmp/wt' });
    expect(container.textContent).toContain('ワークツリーが見つからないため、開けるシェルがありません');
    expect(container.textContent).toContain('/tmp/wt');
    expect(container.textContent).toContain('「ワークツリーが見つかりません」と表示されます');
    render({ kind: 'load-failed' });
    expect(container.textContent).toContain('ターミナルを読み込めませんでした');
    expect(container.querySelector('button')?.textContent).toBe('再試行');
    render({ kind: 'layout-failed' });
    expect(container.textContent).toContain('ターミナルの並びを読み込めませんでした');
    render({ kind: 'layout-refused' });
    expect(container.textContent).toContain('セッションを削除中または停止中のため、開けるシェルがありません');
    render({ kind: 'preparing' });
    expect(container.textContent).toBe('ワークツリーを準備しています…');
    render({ kind: 'reconnecting', attempt: 2, delayMs: 1000 });
    expect(container.textContent).toBe('切断されました。再接続しています…（2回目）');
    render({ kind: 'disconnected', disconnect: { kind: 'lost' } });
    expect(container.textContent).toBe('切断されました（クリックで再接続）');
  });
});
