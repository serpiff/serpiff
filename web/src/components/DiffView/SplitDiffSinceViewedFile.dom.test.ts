// @vitest-environment happy-dom
//
// The whole-file since-viewed unit of a file without declaration units (Issue #1510, docs/design.md §6
// 「宣言単位を持たないファイルの前回 Viewed 時点との差分」): a real `SplitDiff` with `decls: null` and a
// `sinceViewedFile` shows the heading and the since-viewed rows; the heading carries no ▾ and no `DeclControls`;
// the notes follow `base_changed_lines`; toggling the unit (path + "") to `from base` brings the base diff back.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, SinceViewedFile } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SplitDiff } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'cfg/app.yaml';

// The base diff of the file: one modified row (2) in 6 rows, so every row is shown.
const ROWS: DiffRow[] = Array.from({ length: 6 }, (_, i) => {
  const n = i + 1;
  const text = `key${n}: v`;
  return i === 1
    ? { kind: 'modified', left: { number: n, text }, right: { number: n, text: `${text}2` } }
    : { kind: 'context', left: { number: n, text }, right: { number: n, text } };
});

// Against the Viewed-time text: row 2 was `v1` then, row 4 is new since.
const SV_ROWS: DiffRow[] = ROWS.map((r, i) =>
  i === 1
    ? { kind: 'modified', left: { number: 2, text: 'key2: v1' }, right: { number: 2, text: 'key2: v2' } }
    : i === 3
      ? { kind: 'modified', left: { number: 4, text: 'key4: v' }, right: { number: 4, text: 'key4: w' } }
      : r,
);

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(sinceViewedFile: SinceViewedFile | null) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: ROWS,
    path: PATH,
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    isPullRequest: false,
    commentsHeld: false,
    sessionHeadSha: 'h',
    sinceViewedByKey: null,
    sinceViewedFile,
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
            createElement('div', { ref: scroll }, createElement('div', { ref: content }, createElement(SplitDiff, props as never))),
          ),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split', sinceViewedVsBase: new Set() });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ diffLayout: 'split', sinceViewedVsBase: new Set() });
});

const header = () => container.querySelector('[data-row-kind="since-viewed-header"]');
const notes = () => [...container.querySelectorAll('[class*="sinceViewedHeaderComments"]')].map((e) => e.textContent);
const svRowCount = () => container.querySelectorAll('[data-row-kind="row"]').length;

describe('SplitDiff whole-file since-viewed unit (#1510)', () => {
  it('shows the heading and the since-viewed rows for a file without declaration units', async () => {
    await mount({ rows: SV_ROWS, base_changed_lines: 0 });
    expect(header()?.textContent).toContain('Since last viewed — left: when you marked it Viewed · right: now');
    // The left side of the changed row is the Viewed-time text.
    expect(container.textContent).toContain('key2: v1');
    expect(container.textContent).toContain('key4: w');
    expect(svRowCount()).toBe(6);
  });

  it('puts neither a ▾ nor DeclControls (checkbox, pill) on the heading', async () => {
    await mount({ rows: SV_ROWS, base_changed_lines: 0 });
    const h = header()!;
    expect(h.querySelector('button')).toBeNull();
    expect(h.querySelector('input[type="checkbox"]')).toBeNull();
    expect(h.getAttribute('data-row')).toBeNull();
  });

  it('adds the note for the lines changed on base', async () => {
    await mount({ rows: SV_ROWS, base_changed_lines: 4 });
    expect(notes()).toEqual(['4 lines changed on base']);
  });

  it('falls back to the base diff when the unit is toggled to from base (path + "")', async () => {
    await mount({ rows: SV_ROWS, base_changed_lines: 0 });
    expect(header()).not.toBeNull();
    await act(async () => {
      useAppStore.getState().setSinceViewedVsBase(PATH, '', true);
    });
    await wait(0);
    expect(header()).toBeNull();
    expect(container.textContent).not.toContain('key2: v1');
    expect(container.textContent).toContain('key2: v2');
  });

  it('shows nothing of it without a `file` (not fetched, failed, or no longer since_viewed)', async () => {
    await mount(null);
    expect(header()).toBeNull();
  });

  it('tints a hovered row by its own row index, like a plain row (b1)', async () => {
    await mount({ rows: SV_ROWS, base_changed_lines: 0 });
    const row = container.querySelector<HTMLElement>('[data-row-kind="row"][data-row="2"]')!;
    expect(row.className).not.toContain('rowHovered');
    await act(async () => {
      row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      row.dispatchEvent(new MouseEvent('mouseenter'));
    });
    expect(container.querySelector('[data-row-kind="row"][data-row="2"]')!.className).toContain('rowHovered');
    expect(container.querySelector('[data-row-kind="row"][data-row="3"]')!.className).not.toContain('rowHovered');
  });

  it('shows the unit in the Unified layout: heading, -/+ lines, and row 0 on its own line', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount({ rows: SV_ROWS, base_changed_lines: 0 });
    expect(header()).not.toBeNull();
    expect(container.querySelector('[data-row-kind="since-viewed-header"]')?.querySelector('button')).toBeNull();
    // The Viewed-time line (-) and the current one (+) of the changed row.
    expect(container.querySelector('[data-uline-side="left"]')?.textContent).toContain('key2: v1');
    expect(container.textContent).toContain('key2: v2');
    // Row 0 is a content line, not the heading.
    const first = container.querySelector('[data-row="0"]');
    expect(first?.getAttribute('data-row-kind')).toBe('row');
  });
});
