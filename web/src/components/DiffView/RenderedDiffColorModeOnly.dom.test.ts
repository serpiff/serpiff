// @vitest-environment happy-dom
//
// #188: in a local-branch session an in-repo link can't be resolved, so
// `rewriteMarkdownBlockHtml` unwraps it to bare text. The `#gh-dark-mode-only`
// link must already be gone by then (light), and the drawn text must equal
// what search counts.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
import { themedExtractHtmlText } from '../../lib/search';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
}));

class TestHighlight extends Set<Range> {
  priority = 0;
}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
Object.defineProperty(globalThis, 'CSS', { value: Object.assign({}, CSS, { highlights: new Map() }), configurable: true, writable: true });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { RenderedDiff } = await import('./RenderedDiff');

const PATH = 'notes.md';
const block: RenderedBlock = {
  type: 'html',
  html: '<p data-sourcepos="1:1-1:9">aaa <a href="https://repo.serpiff.invalid/docs/x.md#gh-dark-mode-only">Dark guide</a> bbb</p>',
  start_line: 1,
  end_line: 1,
  units: [{ start_line: 1, end_line: 1 }],
};
const OLD: RenderedBlock = { ...block, html: '<p data-sourcepos="1:1-1:9">old text</p>' };
const ROW: RenderedRow = { base: OLD, head: block, status: 'modified', added: 1, removed: 1 };
const DIFF = { rows: [{ kind: 'modified', left: { number: 1, text: 'x' }, right: { number: 1, text: 'y' } }], added: 1, removed: 1, binary: false } as unknown as FileDiff;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount() {
  const scroll = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    path: PATH,
    enabled: true,
    isPullRequest: false,
    commentsHeld: false,
    sessionHeadSha: 'h',
    repo: null,
    baseSha: 'm',
    onToggleDeclViewed: () => undefined,
    onStickyUnitChange: () => undefined,
    headerHeight: 0,
    scrollElRef: scroll,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: false, commit: null } as never,
          createElement(
            SearchProvider,
            { sessionId: 1 } as never,
            createElement('div', { ref: scroll }, createElement(RenderedDiff, props as never)),
          ),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [ROW] });
  qc.setQueryData(keys.fileDiff(1, PATH), DIFF);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

describe('RenderedDiff #gh-*-mode-only on an unresolvable link', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`draws the same text search counts (${theme})`, async () => {
      useAppStore.setState({ selectedSessionId: 1, themePreference: theme, diffLayout: 'split' });
      await mount();
      const drawn = [...container.querySelectorAll('p[data-sourcepos]')].map((p) => p.textContent);
      expect(drawn.length).toBeGreaterThan(0);
      const counted = themedExtractHtmlText(theme)(block.html);
      expect(drawn).toContain(counted);
      expect(counted.includes('Dark guide')).toBe(theme === 'dark');
    });
  }
});
