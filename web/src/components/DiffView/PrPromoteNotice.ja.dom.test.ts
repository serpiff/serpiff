// @vitest-environment happy-dom
//
// `PrPromoteNoticeView` and `StoryFrame` in Japanese (Issue #854, docs/design.md §44 "差分の画面の文言").

import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { PrPromoteNoticeView } from './PrPromoteNotice';
import { StoryFrame } from './StoryFrame';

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

function view(existing: number | null, error: string | null = null) {
  act(() =>
    root.render(
      createElement(PrPromoteNoticeView, {
        candidate: { number: 12, title: 'Fix it', existing_session_id: existing },
        conflictSessionId: null,
        busy: false,
        error,
        tone: 'warn',
        listCloseRef: createRef<HTMLButtonElement>(),
        onKeep: vi.fn(),
        onSwitch: vi.fn(),
        onOpenExisting: vi.fn(),
        defaultOpen: true,
      }),
    ),
  );
}

describe('PrPromoteNoticeView in Japanese', () => {
  it('words the row and the popover', () => {
    view(null);
    expect(container.textContent).toContain('このブランチにPR #12が作られました');
    expect(container.querySelector('button[aria-label="切り替え…"]')).not.toBeNull();
    const popover = container.querySelector('[role="dialog"]')!;
    expect(popover.getAttribute('aria-label')).toBe('PR #12');
    expect(popover.textContent).toContain('Viewedの印と提案は引き継がれます');
    expect([...popover.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['', 'ブランチのまま残す', 'PRに切り替え']);
  });

  it('words the row of a PR open in another session', () => {
    view(5);
    expect(container.textContent).toContain('PR #12は別のセッションで開かれています');
    expect(container.querySelector('button[aria-label="そのセッションを開く"]')).not.toBeNull();
  });
});

describe('StoryFrame in Japanese', () => {
  it('words the badge, the link and the titles', () => {
    act(() =>
      root.render(
        createElement(StoryFrame, {
          story: { id: 'a--b', title: 'Button', name: 'Primary', head: true, base: false },
          base: { state: 'ready', url: 'about:blank#/' },
          head: { state: 'ready', url: 'about:blank#/' },
        } as never),
      ),
    );
    expect(container.textContent).toContain('追加');
    expect(container.textContent).toContain('ブラウザで開く');
    expect(container.querySelector('iframe')!.title).toBe('Button · Primary（head）');
    expect(container.querySelector('[role="separator"]')!.getAttribute('aria-label')).toBe('Button · Primaryのプレビューの高さを変更');
  });
});
