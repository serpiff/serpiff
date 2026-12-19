// @vitest-environment happy-dom
//
// The Setup dialog / automatic Setup body (docs/design.md §18): two sections, "Required" and "Language servers", in English,
// drawn by the same lists as the first-run guide's ③ and ④.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SETUP_OK, withLanguage } from '../../../.storybook/fixtures';
import type { SetupInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { SetupPanel } from './SetupPanel';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: () => Promise.reject(new Error('no server')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render(info: SetupInfo | undefined, checking = false) {
  const container = document.createElement('div');
  const root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(SetupPanel, { info, checking, onRecheck: () => {} })),
    );
  });
  return { container, unmount: () => act(() => root.unmount()) };
}

describe('SetupPanel', () => {
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('has a Required section (git, gh) and a Language servers section, in English', async () => {
    const { container, unmount } = await render(
      withLanguage({ ...SETUP_OK, ready: false, gh: { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' } }, 'go', 'missing'),
    );
    expect([...container.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['Required', 'Language servers']);
    const required = [...container.querySelectorAll('section')[0]!.querySelectorAll('li')].map((li) => li.textContent);
    expect(required[1]).toBe('✕gh2.62.0 — not logged inRun gh auth login in a terminal, then Re-check.');
    expect([...container.querySelectorAll('button')].map((b) => b.textContent)).toContain('Install…');
    expect(container.textContent).toContain('Installed');
    expect([...container.querySelectorAll('button')].at(-1)?.textContent).toBe('Re-check');
    await unmount();
  });

  it('draws the headings, rows and Re-check in Japanese when the UI language is Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    const { container, unmount } = await render(
      withLanguage({ ...SETUP_OK, ready: false, gh: { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' } }, 'go', 'missing'),
    );
    expect([...container.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['必須', '言語サーバー']);
    const required = [...container.querySelectorAll('section')[0]!.querySelectorAll('li')].map((li) => li.textContent);
    expect(required[1]).toBe('✕gh2.62.0・未ログインターミナルでgh auth loginを実行してから、再チェックしてください');
    expect([...container.querySelectorAll('button')].at(-1)?.textContent).toBe('再チェック');
    await unmount();
  });

  it('says it could not check when there is nothing and no probe is running', async () => {
    const { container, unmount } = await render(undefined);
    expect(container.textContent).toContain('Could not check');
    expect(container.querySelector('h3')).toBeNull();
    await unmount();
  });

  describe('Re-check', () => {
    afterEach(() => vi.useRealTimers());

    it('keeps Checking… and aria-disabled for 500ms after a short check, and ignores clicks meanwhile', async () => {
      vi.useFakeTimers();
      const onRecheck = vi.fn();
      const container = document.createElement('div');
      const root = createRoot(container);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const panel = (checking: boolean): ReactElement =>
        createElement(QueryClientProvider, { client: qc }, createElement(SetupPanel, { info: SETUP_OK, checking, onRecheck }));
      const button = () => [...container.querySelectorAll('button')].at(-1)!;
      await act(async () => root.render(panel(false)));
      expect(button().getAttribute('aria-disabled')).toBe('false');
      await act(async () => root.render(panel(true)));
      await act(async () => void vi.advanceTimersByTime(100));
      await act(async () => root.render(panel(false)));
      expect(container.textContent).toContain('Checking…');
      expect(button().getAttribute('aria-disabled')).toBe('true');
      act(() => button().click());
      expect(onRecheck).not.toHaveBeenCalled();
      await act(async () => void vi.advanceTimersByTime(400));
      expect(container.textContent).not.toContain('Checking…');
      expect(button().getAttribute('aria-disabled')).toBe('false');
      act(() => button().click());
      expect(onRecheck).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    });
  });
});
