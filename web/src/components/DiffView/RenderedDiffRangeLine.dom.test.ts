// @vitest-environment happy-dom
//
// The section range line of a real `RenderedDiff` (Issue #651, docs/design.md
// §19 「範囲線」): a heading row (anchor) and the rows under it draw a slice in
// the status lane; the row before the first heading (preamble) draws none.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { RenderedDiff } from './RenderedDiff';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'notes.md';
const para = (html: string, line: number): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${line}:1-${line}:9">${html}</p>`,
  start_line: line,
  end_line: line,
  units: [{ start_line: line, end_line: line }],
});
const both = (html: string, line: number, status: RenderedRow['status']): RenderedRow => ({
  base: para(html, line),
  head: para(html, line),
  status,
  added: 0,
  removed: 0,
});
// Row 0: preamble. Row 1: the heading (anchor). Rows 2-3: its body (changed, so shown).
const RENDERED: RenderedRow[] = [
  both('intro', 1, 'modified'),
  both('heading', 3, 'modified'),
  both('body one', 5, 'modified'),
  both('body two', 7, 'modified'),
];
const line = (n: number) => ({ number: n, text: `l${n}` });
const DIFF = {
  rows: [1, 3, 5, 7].map((n) => ({ kind: 'modified', left: line(n), right: line(n) })),
  added: 4,
  removed: 4,
  binary: false,
  decls: [
    {
      key: 'h1:heading',
      kind: 'section',
      name: 'heading',
      status: 'modified',
      segments: [{ start: 1, end: 4 }],
      viewed: false,
      collapsed: false,
      changed_since_viewed: false,
      since_viewed: false,
      name_span: null,
    } satisfies DeclEntry,
  ],
} as unknown as FileDiff;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(readOnly = false) {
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
          { readOnly, commit: readOnly ? 'abc' : null } as never,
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

/** Per `.row`: the range line's class names (empty string = no line). */
const lineClasses = () =>
  [...container.querySelectorAll('[data-row-index]')].map((row) => {
    const el = row.querySelector('[aria-hidden="true"][class*="rangeLine"]');
    return el ? el.className : '';
  });

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1, diffLayout: 'split' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: RENDERED });
  qc.setQueryData(keys.fileDiff(1, PATH), DIFF);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RenderedDiff range line', () => {
  it('draws the section line on its rows (anchor start, ball end) and none on the preamble', async () => {
    await mount();
    const cls = lineClasses();
    expect(cls).toHaveLength(4);
    expect(cls[0]).toBe('');
    expect(cls[1]).toContain('rangeTopAnchor');
    expect(cls[1]).not.toContain('rangeBottomBall');
    expect(cls[2]).not.toContain('rangeTop');
    expect(cls[2]).not.toContain('rangeBottomBall');
    expect(cls[3]).toContain('rangeBottomBall');
  });

  it('draws no line in a read-only diff (no checkbox, #1134)', async () => {
    qc.setQueryData(keys.commitRendered(1, 'abc' as never, PATH), { rows: RENDERED });
    qc.setQueryData(keys.commitDiff(1, 'abc' as never, PATH), DIFF);
    await mount(true);
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(lineClasses()).toEqual(['', '', '', '']);
  });

  it('draws no line for an unchanged section (#1134)', async () => {
    const decl = (DIFF as unknown as { decls: DeclEntry[] }).decls[0]!;
    qc.setQueryData(keys.fileDiff(1, PATH), { ...DIFF, decls: [{ ...decl, status: 'unchanged' }] });
    await mount();
    expect(lineClasses()).toEqual(['', '', '', '']);
  });

  it('runs the line through a collapsed unchanged run in the middle of a section (#1134)', async () => {
    const rows = [
      both('intro', 1, 'modified'),
      both('heading', 3, 'modified'),
      both('same one', 5, 'unchanged'),
      both('same two', 7, 'unchanged'),
      both('same three', 9, 'unchanged'),
      both('tail', 11, 'modified'),
    ];
    const decl = (DIFF as unknown as { decls: DeclEntry[] }).decls[0]!;
    qc.setQueryData(keys.renderedDiff(1, PATH), { rows });
    qc.setQueryData(keys.fileDiff(1, PATH), {
      ...DIFF,
      rows: [1, 3, 5, 7, 9, 11].map((n) => ({ kind: 'modified', left: line(n), right: line(n) })),
      decls: [{ ...decl, segments: [{ start: 1, end: 6 }] }],
    });
    await mount();
    const rowEls = [...container.querySelectorAll('[data-row-index]')];
    const run = rowEls.find((el) => el.getAttribute('data-row-kind') === 'gap');
    expect(run).toBeDefined();
    const runLine = run!.querySelector('[aria-hidden="true"][class*="rangeLine"]');
    expect(runLine).not.toBeNull();
    expect(runLine!.className).not.toContain('rangeTop');
    expect(runLine!.className).not.toContain('rangeBottomBall');
    expect(rowEls[rowEls.length - 1]!.querySelector('[class*="rangeBottomBall"]')).not.toBeNull();
  });

  it('draws the line in Unified too', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount();
    expect(container.querySelector('[data-row-index]')!.className).toContain('rowUnified');
    const cls = lineClasses();
    expect(cls[0]).toBe('');
    expect(cls[1]).toContain('rangeTopAnchor');
    expect(cls[3]).toContain('rangeBottomBall');
  });

  it('starts the anchor row line 15px below the measured statusTop', async () => {
    await mount();
    const anchor = container.querySelectorAll('[data-row-index]')[1]!;
    const line = anchor.querySelector<HTMLElement>('[aria-hidden="true"][class*="rangeLine"]')!;
    const icons = anchor.querySelector<HTMLElement>('[class*="statusIcons"]')!;
    const statusTop = parseFloat(icons.style.top);
    expect(Number.isFinite(statusTop)).toBe(true);
    expect(parseFloat(line.style.top)).toBe(statusTop + 15);
  });
});
