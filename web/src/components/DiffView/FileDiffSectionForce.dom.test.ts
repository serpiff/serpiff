// @vitest-environment happy-dom
//
// "Show diff anyway" on a too_large file (docs/design.md §2 "強制表示", Issue #52):
// the button, the forced fetch, the split diff with its counts, Markdown staying
// in source mode, and the threads of a file whose diff is not fetched.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileDiff, FileEntry, Thread } from '../../api/types';
import { DIFF_ROWS, EMPTY_SEARCH, EMPTY_SEARCH_NAV, THREAD } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const HEAD = 'h1';
let path = 'src/big.ts';
const entry = (over: Partial<FileEntry> = {}): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 0,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: true,
  ...over,
});

const FORCED: FileDiff = {
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: HEAD,
  decls: null,
  decls_unavailable: null,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let forced: () => Promise<unknown>;
let threads: Thread[];
let questionsAllowed = false;


async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(e: FileEntry = entry(), head = HEAD, source: { readOnly: boolean; commit: string | null } = { readOnly: false, commit: null }) {
  // `getThreads` calls `apiGet` inside `client.ts` itself (not through the mock), so the cache is seeded.
  qc.setQueryData(keys.threads(1), { head_sha: HEAD, threads });
  const scrollElRef = createRef<HTMLDivElement>();
  const contentRef = createRef<HTMLDivElement>();
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(
            SearchCurrentNavContext.Provider,
            { value: EMPTY_SEARCH_NAV },
            createElement(
              DiffSourceProvider,
              source as never,
              createElement(
                'div',
                { ref: scrollElRef },
                createElement('div', { ref: contentRef }, createElement(FileDiffSection, {
                  sessionId: 1,
                  entry: e,
                  scrollElRef,
                  contentRef,
                  isPullRequest: true,
                  commentsHeld: false,
                  questionsAllowed,
                  sessionHeadSha: head,
                  repo: null,
                  baseSha: 'm',
                })),
              ),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

const renderedToggle = () => container.querySelector('[aria-label="Rendered Markdown diff"], [aria-label="Raw line diff"]');
const button = () => [...container.querySelectorAll('button')].find((b) => /Show diff anyway|Loading…/.test(b.textContent ?? ''));
async function unmount() {
  await act(async () => root.render(createElement('div')));
}
const forceCalls = () => apiGet.mock.calls.map((c) => c[0]).filter((u) => u.includes('force=true'));

beforeEach(() => {
  path = 'src/big.ts';
  threads = [];
  questionsAllowed = false;
  forced = async () => FORCED;
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.includes('force=true')) return forced();
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  useAppStore.setState({
    forceShown: {},
    commentDraft: null,
    rendered: true,
    selection: { path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('FileDiffSection "Show diff anyway" (#52)', () => {
  it('shows the button next to the too-large note and fetches nothing', async () => {
    await mount();
    expect(container.textContent).toContain('File too large to display');
    expect(button()?.textContent).toBe('Show diff anyway');
    expect(forceCalls()).toEqual([]);
  });

  it('pressing it asks for ?force=true, reads Loading… meanwhile, then shows the split diff with its counts', async () => {
    let release: (v: FileDiff) => void = () => {};
    forced = () => new Promise<FileDiff>((r) => (release = r));
    await mount();
    await act(async () => button()?.click());
    await settle();
    expect(useAppStore.getState().forceShown).toEqual({ [path]: HEAD });
    expect(forceCalls()).toEqual([`/api/sessions/1/diff/${path}?force=true`]);
    expect(button()?.textContent).toBe('Loading…');
    expect((button() as HTMLButtonElement).disabled).toBe(true);
    await act(async () => release(FORCED));
    await settle();
    expect(button()).toBeUndefined();
    expect(container.textContent).not.toContain('File too large to display');
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
    const counts = container.querySelector('[class*="counts"]')?.textContent ?? '';
    expect(counts).toContain('+2');
    expect(counts).toContain('-1');
    // The normal diff entry is untouched.
    expect(qc.getQueryData(keys.fileDiff(1, path))).toBeUndefined();
    expect(qc.getQueryData(keys.fileDiffForce(1, path))).toEqual(FORCED);
  });

  it('a failed fetch shows its message and the button asks again', async () => {
    forced = async () => {
      throw new Error('boom');
    };
    await mount();
    await act(async () => button()?.click());
    await settle();
    expect(container.textContent).toContain('boom');
    expect(button()?.textContent).toBe('Show diff anyway');
    forced = async () => FORCED;
    await act(async () => button()?.click());
    await settle();
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
  });

  it('a record from another head counts as none: the button is back', async () => {
    useAppStore.setState({ forceShown: { [path]: 'old' } });
    await mount();
    expect(button()?.textContent).toBe('Show diff anyway');
    expect(forceCalls()).toEqual([]);
  });

  it('shows a forced Markdown as source, with no rendered toggle', async () => {
    path = 'docs/big.md';
    useAppStore.setState({ forceShown: { [path]: HEAD } });
    await mount(entry());
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
    expect(apiGet.mock.calls.map((c) => c[0]).filter((u) => u.includes('/rendered/'))).toEqual([]);
    expect(renderedToggle()).toBeNull();
  });

  it('keeps the rendered toggle for a Markdown file that is not too large, and has none for an unforced too-large one', async () => {
    path = 'docs/small.md';
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) return { ...FORCED, head_sha: HEAD };
      throw new Error(`unexpected ${url}`);
    });
    await mount(entry({ too_large: false }));
    expect(renderedToggle()).not.toBeNull();
    await unmount();
    path = 'docs/big.md';
    await mount(entry());
    expect(button()?.textContent).toBe('Show diff anyway');
    expect(renderedToggle()).toBeNull();
  });

  it('does not show a cached forced diff of an older head: Loading… until the new one arrives', async () => {
    forced = () => new Promise<FileDiff>(() => {});
    qc.setQueryData(keys.fileDiffForce(1, path), { ...FORCED, head_sha: 'old' });
    await qc.invalidateQueries({ queryKey: keys.session(1) }); // what the head reconcile does
    useAppStore.setState({ forceShown: { [path]: HEAD } });
    await mount();
    expect(button()?.textContent).toBe('Loading…');
    expect(container.querySelectorAll('[data-row]').length).toBe(0);
  });

  it('goes back to the button when head moves, without fetching again', async () => {
    await mount();
    await act(async () => button()?.click());
    await settle();
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
    expect(forceCalls()).toHaveLength(1);
    await mount(entry(), 'h2');
    expect(button()?.textContent).toBe('Show diff anyway');
    expect(container.querySelectorAll('[data-row]').length).toBe(0);
    expect(forceCalls()).toHaveLength(1);
  });

  it('lets the button be pressed again when the forced diff answers for another head, and reads anew', async () => {
    forced = async () => ({ ...FORCED, head_sha: 'ahead' });
    await mount();
    await act(async () => button()?.click());
    await settle();
    expect(button()?.textContent).toBe('Show diff anyway');
    expect((button() as HTMLButtonElement).disabled).toBe(false);
    expect(container.querySelectorAll('[data-row]').length).toBe(0);
    forced = async () => FORCED;
    await act(async () => button()?.click());
    await settle();
    expect(forceCalls()).toHaveLength(2);
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
  });

  it('the header mark counts the annotations that hit the forced rows, not before', async () => {
    qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request' }, head_sha: HEAD });
    qc.setQueryData(keys.checks(1), { items: [{ type: 'check_run', id: 7, annotations_count: 1 }] });
    qc.setQueryData(keys.checkAnnotations(1, '7:1'), {
      head_sha: HEAD,
      truncated: false,
      annotations: [
        { check_run_id: 7, check_name: 'lint', path, start_line: 20, end_line: 20, start_column: null, end_column: null, level: 'warning', title: null, message: 'm', raw_details: null },
      ],
    });
    await mount();
    expect(container.querySelector('[role="img"][aria-label]')).toBeNull();
    await act(async () => button()?.click());
    await settle();
    expect(container.querySelector('[role="img"][aria-label]')).not.toBeNull();
  });

  it('shows "Binary file" for a binary forced diff, with the button gone', async () => {
    forced = async () => ({ ...FORCED, rows: [], binary: true, added: 0, removed: 0 });
    await mount();
    await act(async () => button()?.click());
    await settle();
    expect(container.textContent).toContain('Binary file');
    expect(button()).toBeUndefined();
  });

  it('a forced SVG over the image cap shows its source rows, so its threads sit on them', async () => {
    path = 'img/big.svg';
    threads = [{ ...THREAD, path }];
    forced = async () => ({ ...FORCED, image: { base_bytes: 20e6, head_bytes: 21e6, too_large: true, lfs: false } });
    useAppStore.setState({ forceShown: { [path]: HEAD }, svgRendered: false });
    await mount();
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
    expect(container.textContent).not.toContain('Image too large');
    expect(container.textContent).toContain('Should patched be reset when the story unmounts?');
    expect(container.textContent).not.toContain('Outside the diff');
    // The picture can't be shown in the rendered mode either.
    await unmount();
    useAppStore.setState({ svgRendered: true });
    await mount();
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
    useAppStore.setState({ svgRendered: false });
  });

  it('in Commits it asks the commit route and shows the diff when head_sha is the commit', async () => {
    const SHA = 'c'.repeat(40);
    forced = async () => ({ ...FORCED, head_sha: SHA });
    await mount(entry(), SHA, { readOnly: true, commit: SHA });
    await act(async () => button()?.click());
    await settle();
    expect(forceCalls()).toEqual([`/api/sessions/1/commits/${SHA}/diff/${path}?force=true`]);
    expect(useAppStore.getState().forceShown).toEqual({ [path]: SHA });
    expect(container.querySelectorAll('[data-row]').length).toBe(DIFF_ROWS.length);
  });

  it('shows the editor of a NEW draft left on a too-large file whose diff is not shown', async () => {
    useAppStore.setState({
      commentDraft: { subject: 'line', sessionId: null, path, side: 'right', line: 20, text: 'left over', commentId: null, startLine: null, replyToThreadId: null, editThreadId: null, refreshedSinceOpened: false, mode: 'comment', openedNonce: 1 },
    });
    await mount();
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.textContent).toContain("This file's diff isn't shown");
  });

  // Issue #774: the tail's editor gets the tabs `FileDiffSection` works out (`modes`).
  const leftOver = (p: string) => ({
    subject: 'line' as const, sessionId: null, path: p, side: 'right' as const, line: 999, text: 'left over', commentId: null, startLine: null,
    replyToThreadId: null, editThreadId: null, refreshedSinceOpened: false, mode: 'comment' as const, openedNonce: 1,
  });
  const tabLabels = () => [...container.querySelectorAll('button[role="tab"]')].map((b) => b.textContent);

  it('gives the tail editor of an ordinary file both tabs when questions are allowed', async () => {
    path = 'src/small.ts';
    questionsAllowed = true;
    qc.setQueryData(keys.fileDiff(1, path), { ...FORCED, too_large: false });
    useAppStore.setState({ commentDraft: leftOver(path) });
    await mount(entry({ too_large: false }));
    expect(container.textContent).toContain('no longer in the diff');
    expect(tabLabels()).toEqual(['Comment', '✦ Question']);
  });

  it('gives it no Question tab when the session takes none, or the file cannot be asked about', async () => {
    path = 'src/small.ts';
    qc.setQueryData(keys.fileDiff(1, path), { ...FORCED, too_large: false });
    useAppStore.setState({ commentDraft: leftOver(path) });
    await mount(entry({ too_large: false }));
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(tabLabels()).toEqual([]);

    await unmount();
    questionsAllowed = true;
    await mount(entry({ too_large: false, generated: true }));
    expect(tabLabels()).toEqual([]);
  });

  it('says the diff is not shown for the tail of an unforced too-large file', async () => {
    threads = [{ ...THREAD, path }];
    await mount();
    expect(container.textContent).toContain("the diff isn't shown");
  });

  it('places a thread on the forced diff’s rows', async () => {
    threads = [{ ...THREAD, path }];
    useAppStore.setState({ forceShown: { [path]: HEAD } });
    await mount(entry());
    expect(container.textContent).toContain('Should patched be reset when the story unmounts?');
    expect(container.textContent).not.toContain('Outside the diff');
  });

  it('shows the threads of a too-large file in the tail while its diff is not fetched', async () => {
    threads = [{ ...THREAD, path }];
    await mount();
    expect(container.textContent).toContain('Outside the diff · 1');
    expect(container.textContent).toContain('Should patched be reset when the story unmounts?');
    expect(button()?.textContent).toBe('Show diff anyway');
  });
});
