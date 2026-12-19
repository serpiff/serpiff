// @vitest-environment happy-dom
//
// `ViewedPatternsConfirmDialog` (Issue #773, docs/design.md §40 「画面」): the lists and their counts,
// the folded `Already viewed`, what Mark sends, the 0 files case, a moved head, and the
// creation-time run's mark being cleared when the dialog is resolved.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { ViewedPatternsMatches } from '../../api/types';
import { useAppStore } from '../../store';
import { ViewedPatternsAutoRun } from './ViewedPatternsAutoRun';
import { ViewedPatternsConfirmDialog } from './ViewedPatternsConfirmDialog';
import { ViewedPatternsEditDialog } from './ViewedPatternsEditDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const MATCHES: ViewedPatternsMatches = {
  head: HEAD,
  patterns: '# generated\n*_test.go\n\n*.snap\n',
  to_mark: [
    { path: 'a_test.go', status: { type: 'added' }, changed_since_viewed: false },
    { path: 'b/b_test.go', status: { type: 'modified' }, changed_since_viewed: true },
    { path: 'old.snap', status: { type: 'deleted' }, changed_since_viewed: false },
    { path: 'new_test.go', status: { type: 'renamed', from: 'old_test.go', similarity: 90 }, changed_since_viewed: false },
  ],
  already_viewed: [
    { path: 'c_test.go', status: { type: 'modified' }, auto_viewed: false },
    { path: 'gen.snap', status: { type: 'added' }, auto_viewed: true },
  ],
};

let matches: ViewedPatternsMatches;
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const posts = () => apiPost.mock.calls.map((c) => c[0]);

beforeEach(() => {
  matches = MATCHES;
  apiGet.mockReset();
  apiPost.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/sessions/7/viewed-patterns/matches') return matches;
    if (path === '/api/repos/1/settings') return { viewed_patterns: '*_test.go', viewed_patterns_auto: true, viewed_patterns_confirm: true };
    throw new Error(`unexpected ${path}`);
  });
  apiPost.mockResolvedValue({ marked: [] });
  useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7 } });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ viewedPatternsDialog: null });
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ViewedPatternsConfirmDialog), createElement(ViewedPatternsEditDialog), createElement(ViewedPatternsAutoRun)));
  });
  await settle();
}

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === text);
  if (!found) throw new Error(`no button ${text}`);
  return found;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await settle();
}

describe('ViewedPatternsConfirmDialog', () => {
  it('shows the patterns, the files to mark with their marks, and the Apply N button', async () => {
    await mount();
    const text = container.textContent ?? '';
    expect(text).toContain('Mark files viewed by pattern');
    // Blank lines and comments are left out of the summary.
    expect(text).toContain('Patterns: *_test.go, *.snap');
    expect(text).toContain('Will be marked viewed (4)');
    const rows = [...container.querySelectorAll('ul[aria-label="Will be marked viewed"] li')].map((li) => li.textContent);
    expect(container.querySelector('ul[aria-label="Will be marked viewed"]')?.className).not.toContain('listFew');
    expect(rows).toEqual(['Aa_test.go', 'M!b/b_test.go', 'Dold.snap', 'Rold_test.go → new_test.go']);
    expect(button('Apply 4').disabled).toBe(false);
    expect(button('Cancel')).toBeTruthy();
    expect(container.textContent).not.toContain('Edit patterns');
  });

  it('says Apply 1 for one file', async () => {
    matches = { ...MATCHES, to_mark: [MATCHES.to_mark[0]] };
    await mount();
    // A short list keeps its own height instead of the 48px floor of the long ones.
    expect(container.querySelector('ul[aria-label="Will be marked viewed"]')?.className).toContain('listFew');
    expect(container.textContent).toContain('Will be marked viewed (1)');
    expect(button('Apply 1')).toBeTruthy();
  });

  it('folds Already viewed until it is pressed, and marks the auto ones', async () => {
    await mount();
    const toggle = button('Already viewed (2)');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('c_test.go');
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const rows = [...container.querySelectorAll('ul[aria-label="Already viewed"] li')].map((li) => li.textContent);
    expect(rows).toEqual(['Mc_test.go', 'Agen.snapauto']);
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('sends the shown paths and the listed head, then closes', async () => {
    apiPost.mockResolvedValue({ marked: MATCHES.to_mark.map((f) => f.path) });
    await mount();
    await click(button('Apply 4'));
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/viewed-patterns/mark', {
      paths: ['a_test.go', 'b/b_test.go', 'old.snap', 'new_test.go'],
      expected_head: HEAD,
    });
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    // Not the creation-time run: nothing to clear.
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('says No files to mark and disables the button for 0 files', async () => {
    matches = { ...MATCHES, to_mark: [] };
    await mount();
    expect(container.textContent).toContain('No files to mark');
    expect(button('Apply 0').disabled).toBe(true);
  });

  it('keeps the dialog open with a line when the head moved, and reads the list again', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'head moved', undefined, undefined, undefined, undefined, 'head_moved'));
    await mount();
    const reads = apiGet.mock.calls.length;
    await click(button('Apply 4'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('nothing was marked');
    expect(useAppStore.getState().viewedPatternsDialog).not.toBeNull();
    expect(apiGet.mock.calls.length).toBeGreaterThan(reads);
  });

  it('shows a failure of the mark', async () => {
    apiPost.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    await click(button('Apply 4'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Marking files viewed failed: boom');
  });

  it('Cancel goes back to the editor when it was opened from there, and closes otherwise', async () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, fromEdit: true } });
    qc.setQueryData(keys.session(7), { id: 7, repo_id: 1 });
    await mount();
    await click(button('Cancel'));
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'edit', sessionId: 7 });
    expect(apiPost).not.toHaveBeenCalled();

    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7 } });
    await settle();
    await click(button('Cancel'));
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('closes with × and Escape even when it was opened from the editor', async () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, fromEdit: true } });
    await mount();
    await click(button('Close'));
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();

    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, fromEdit: true } });
    await settle();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
  });

  it('closes with Cancel and Escape without marking, and clears the pending mark of a creation-time run', async () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, autoRun: true } });
    await mount();
    await click(button('Cancel'));
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/viewed-patterns/pending/clear', undefined);

    apiPost.mockClear();
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, autoRun: true } });
    await settle();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/viewed-patterns/pending/clear', undefined);
  });

  it('clears the pending mark after Mark of a creation-time run', async () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, autoRun: true } });
    apiPost.mockResolvedValue({ marked: [] });
    await mount();
    await click(button('Apply 4'));
    expect(apiPost.mock.calls.map((c) => c[0])).toEqual([
      '/api/sessions/7/viewed-patterns/mark',
      '/api/sessions/7/viewed-patterns/pending/clear',
    ]);
  });

  it('does not show the previous open\'s list while the new one is being read', async () => {
    qc.setQueryData(keys.viewedPatternsMatches(7, null), { ...MATCHES, to_mark: [MATCHES.to_mark[0]] });
    let resolve: (v: unknown) => void = () => {};
    apiGet.mockImplementation(() => new Promise((r) => (resolve = r)));
    await mount();
    expect(container.textContent).toContain('Checking the files');
    expect(container.textContent).not.toContain('a_test.go');
    expect(button('Apply').disabled).toBe(true);
    await act(async () => resolve(MATCHES));
    await settle();
    expect(button('Apply 4').disabled).toBe(false);
  });

  it('shows the list a creation-time run read as it is, without reading again', async () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, autoRun: true } });
    await qc.fetchQuery({ queryKey: keys.viewedPatternsMatches(7, null), queryFn: async () => MATCHES });
    const reads = () => apiGet.mock.calls.filter((c) => c[0] === '/api/sessions/7/viewed-patterns/matches').length;
    await mount();
    expect(reads()).toBe(0);
    expect(container.textContent).toContain('Will be marked viewed (4)');
    expect(button('Apply 4').disabled).toBe(false);
    // A later read (a moved head) still lands.
    matches = { ...MATCHES, to_mark: [MATCHES.to_mark[0]] };
    await act(async () => {
      void qc.invalidateQueries({ queryKey: keys.viewedPatternsMatches(7, null) });
    });
    await settle();
    expect(reads()).toBe(1);
    expect(button('Apply 1').disabled).toBe(false);
  });

  it('reads a list of a creation-time run again, keeping it on screen, when it was invalidated before the open', async () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, autoRun: true } });
    await qc.fetchQuery({ queryKey: keys.viewedPatternsMatches(7, null), queryFn: async () => MATCHES });
    await qc.invalidateQueries({ queryKey: keys.viewedPatternsMatches(7, null), refetchType: 'none' });
    matches = { ...MATCHES, to_mark: [MATCHES.to_mark[0]] };
    let resolve: (v: unknown) => void = () => {};
    apiGet.mockImplementation(() => new Promise((r) => (resolve = r)));
    await mount();
    expect(container.textContent).toContain('a_test.go');
    expect(button('Apply').disabled).toBe(true);
    await act(async () => resolve(matches));
    await settle();
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(button('Apply 1').disabled).toBe(false);
  });

  it('reads again on an open from the menu even when the cache holds a list', async () => {
    await qc.fetchQuery({ queryKey: keys.viewedPatternsMatches(7, null), queryFn: async () => ({ ...MATCHES, to_mark: [MATCHES.to_mark[0]] }) });
    await mount();
    expect(apiGet.mock.calls.filter((c) => c[0] === '/api/sessions/7/viewed-patterns/matches').length).toBe(1);
    expect(button('Apply 4').disabled).toBe(false);
  });

  it('keeps the list on screen while it is read again, with Mark off', async () => {
    await mount();
    let resolve: (v: unknown) => void = () => {};
    apiGet.mockImplementation(() => new Promise((r) => (resolve = r)));
    await act(async () => {
      void qc.invalidateQueries({ queryKey: keys.viewedPatternsMatches(7, null) });
    });
    await settle();
    expect(container.textContent).toContain('a_test.go');
    expect(button('Apply').disabled).toBe(true);
    await act(async () => resolve(MATCHES));
    await settle();
    expect(button('Apply 4').disabled).toBe(false);
  });

  it('Cancel of a creation-time run closes (not back) and clears the pending mark once', async () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: 7, autoRun: true } });
    await mount();
    await click(button('Cancel'));
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(posts()).toEqual(['/api/sessions/7/viewed-patterns/pending/clear']);
  });
});
