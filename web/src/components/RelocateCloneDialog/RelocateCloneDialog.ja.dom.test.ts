// @vitest-environment happy-dom
//
// `RelocateCloneDialog` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言").

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { RelocateCloneDialog } from './RelocateCloneDialog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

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

describe('RelocateCloneDialog in Japanese', () => {
  it('words the title, the note and the buttons, and the error of an empty path', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(RelocateCloneDialog, { repo: REPO, onClose: vi.fn() })));
    });
    expect(container.querySelector('h2')!.textContent).toBe(`${REPO.owner}/${REPO.name}のクローンの場所を指定`);
    expect(container.textContent).toContain(`以前の場所：${REPO.display_path}`);
    expect(container.querySelector('input')!.getAttribute('aria-label')).toBe('ローカルのクローンのパス');
    expect([...container.querySelectorAll('button')].map((b) => b.textContent).slice(-2)).toEqual(['キャンセル', '指定する']);
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('form')!.textContent).toContain('ローカルのリポジトリのパスを入力してください');
  });
});
