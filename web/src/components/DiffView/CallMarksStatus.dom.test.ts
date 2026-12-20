// @vitest-environment happy-dom
//
// docs/design.md §72 「ファイルヘッダの読み込み中の印」「出せない印」: the loading mark waits 0.5s, the unavailable
// mark's title says why (nothing for `disabled` / `no_language`), and FileHeader draws it after the counts.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CallMarksUnavailableReason, FileEntry } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { CALL_MARKS_LOADING_DELAY_MS, CallMarksStatus, type CallMarksHeaderState } from './CallMarksStatus';
import { FileHeader } from './FileHeader';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  useAppStore.setState({ language: 'en' });
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const status = () => container.querySelector<HTMLElement>('[data-call-marks-status]');
const show = (state: CallMarksHeaderState | undefined) => act(() => root.render(createElement(CallMarksStatus, { state })));

describe('CallMarksStatus', () => {
  it('shows the loading mark only after 0.5s of waiting', () => {
    show({ kind: 'loading' });
    expect(status()).toBeNull();
    act(() => vi.advanceTimersByTime(CALL_MARKS_LOADING_DELAY_MS - 1));
    expect(status()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(status()?.getAttribute('data-call-marks-status')).toBe('loading');
    expect(status()?.getAttribute('title')).toBe('Loading call marks');
    expect(status()?.getAttribute('role')).toBe('img');
    expect(status()?.getAttribute('aria-label')).toBe('Loading call marks');
  });

  it('never shows it for an answer that arrives within 0.5s, and starts the delay again for the next wait', () => {
    show({ kind: 'loading' });
    act(() => vi.advanceTimersByTime(300));
    show(undefined);
    act(() => vi.advanceTimersByTime(1000));
    expect(status()).toBeNull();
    show({ kind: 'loading' });
    act(() => vi.advanceTimersByTime(300));
    expect(status()).toBeNull();
    act(() => vi.advanceTimersByTime(200));
    expect(status()).not.toBeNull();
  });

  it('goes away when the answer comes', () => {
    show({ kind: 'loading' });
    act(() => vi.advanceTimersByTime(600));
    expect(status()).not.toBeNull();
    show(undefined);
    expect(status()).toBeNull();
  });

  it('keeps showing while a still pending answer is read again (same state)', () => {
    show({ kind: 'loading' });
    act(() => vi.advanceTimersByTime(600));
    show({ kind: 'loading' });
    expect(status()).not.toBeNull();
  });

  it('says why the marks are unavailable, at once', () => {
    const titles: Record<string, string> = {
      untrusted: 'Call marks unavailable (the repository is not trusted)',
      failed: 'Call marks unavailable (the language server cannot be used)',
      no_room: 'Call marks unavailable (no free language server slot; hover a name to start one)',
      no_worktree: 'Call marks unavailable (no worktree is assigned)',
      worktree_differs: "Call marks unavailable (the worktree's file differs from head)",
      gave_up: 'Call marks unavailable (the language server did not answer)',
      not_served: 'Call marks unavailable (the language server does not serve this file)',
    };
    for (const [reason, title] of Object.entries(titles)) {
      show({ kind: 'unavailable', reason: reason as CallMarksUnavailableReason });
      expect(status()?.getAttribute('data-call-marks-status')).toBe('unavailable');
      expect(status()?.getAttribute('title')).toBe(title);
      expect(status()?.getAttribute('role')).toBe('img');
      expect(status()?.getAttribute('aria-label')).toBe(title);
    }
  });

  it('says nothing for disabled and no_language', () => {
    for (const reason of ['disabled', 'no_language'] as const) {
      show({ kind: 'unavailable', reason });
      expect(status()).toBeNull();
    }
  });

  it('writes the unavailable title in Japanese', () => {
    useAppStore.setState({ language: 'ja' });
    show({ kind: 'unavailable', reason: 'worktree_differs' });
    expect(status()?.getAttribute('title')).toBe('呼び出しの印を出せません（ワークツリーのファイルがheadと違います）');
  });
});

describe('FileHeader', () => {
  const entry: FileEntry = {
    path: 'a.ts',
    kind: { type: 'modified' },
    added: 5,
    removed: 3,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
  };
  const header = (callMarks: CallMarksHeaderState | undefined) => {
    const props = {
      entry,
      expanded: true,
      flash: false,
      current: false,
      stuck: false,
      atEnd: false,
      onToggleExpand: () => undefined,
      onSelectFile: () => undefined,
      onToggleViewed: () => undefined,
      parseError: false,
      stickyUnit: null,
      stickyUnitSinceViewedActive: false,
      onToggleStickyDeclViewed: () => undefined,
      foldAllMode: 'collapse',
      onFoldAll: () => undefined,
      onFoldSticky: () => undefined,
      isMarkdown: false,
      renderedMode: false,
      onSetRenderedMode: () => undefined,
      isSvg: false,
      svgRendered: false,
      onSetSvgRendered: () => undefined,
      hasStories: false,
      storiesOn: false,
      onToggleStories: () => undefined,
      threadCount: 0,
      pendingCount: 0,
      annotations: [],
      hideComments: false,
      matchCount: 0,
      callMarks,
    };
    useAppStore.setState({ selectedSessionId: 1 });
    const qc = new QueryClient();
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            DiffSourceContext.Provider,
            { value: { readOnly: false, commit: null } as never },
            createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileHeader, props as never)),
          ),
        ),
      ),
    );
  };

  it('draws the status right after the counts, inside them', () => {
    header({ kind: 'unavailable', reason: 'failed' });
    const el = status()!;
    expect(el).not.toBeNull();
    expect(el.parentElement?.textContent).toContain('+5');
    expect(el.parentElement?.textContent).toContain('-3');
    expect(el.previousElementSibling?.textContent).toBe('-3');
  });
  it('draws nothing without a state', () => {
    header(undefined);
    expect(status()).toBeNull();
  });
});
