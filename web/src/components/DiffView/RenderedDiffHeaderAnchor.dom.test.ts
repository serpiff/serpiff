// @vitest-environment happy-dom
//
// The front matter's badge + Viewed checkbox in a real `RenderedDiff` (#650,
// docs/design.md §19): drawn on the first changed rendered row. With a fold
// range (#1044) that row also carries the ▾, the decl anchor id and
// `data-decl-anchor-key`, and the range folds to `▸ header · N blocks`;
// without one (`unchanged`, or the anchor after the first section) only the
// checkbox is drawn. A viewed header is hidden with its range under `hideViewed`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
import { alignUnderHeader } from '../../lib/scrollAlign';
import { renderedDeclLayout } from '../../lib/renderedComments';
import { stickyStripKey } from '../../lib/renderedStrip';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { RenderedDiff } from './RenderedDiff';

vi.mock('../../lib/scrollAlign', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/scrollAlign')>()),
  alignUnderHeader: vi.fn(() => () => undefined),
}));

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
// row0: unchanged front matter block, row1: changed front matter block.
const RENDERED: RenderedRow[] = [
  { base: para('same', 1), head: para('same', 1), status: 'unchanged', added: 0, removed: 0 },
  { base: para('old words', 2), head: para('new text', 2), status: 'modified', added: 1, removed: 1 },
];
const DIFF = (header: Partial<DeclEntry>): FileDiff =>
  ({
    rows: [
      { kind: 'context', left: { number: 1, text: 'same' }, right: { number: 1, text: 'same' } },
      { kind: 'modified', left: { number: 2, text: 'old words' }, right: { number: 2, text: 'new text' } },
    ],
    added: 1,
    removed: 1,
    binary: false,
    decls: [
      {
        key: 'header',
        kind: 'header',
        name: '',
        status: 'modified',
        segments: [{ start: 0, end: 2 }],
        viewed: false,
        collapsed: false,
        changed_since_viewed: false,
        since_viewed: false,
        name_span: null,
        ...header,
      },
    ],
  }) as unknown as FileDiff;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(
  onToggleDeclViewed: (key: string, viewed: boolean) => void,
  onStickyUnitChange: (sticky: { key: string } | null) => void = () => undefined,
  headerHeight = 0,
) {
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
    onToggleDeclViewed,
    onStickyUnitChange,
    headerHeight,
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

function setup(header: Partial<DeclEntry>) {
  qc.setQueryData(keys.fileDiff(1, PATH), DIFF(header));
}

beforeEach(() => {
  vi.mocked(alignUnderHeader).mockClear();
  useAppStore.setState({ selectedSessionId: 1, hideViewed: false, diffLayout: 'split', windowWidth: 1920, declFolds: new Map() });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: RENDERED });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ hideViewed: false });
});

describe('RenderedDiff front matter anchor', () => {
  it('shows one Viewed checkbox (with ▾ and anchor id on its fold range) that reports the header', async () => {
    setup({});
    const onToggle = vi.fn();
    await mount(onToggle);
    const boxes = container.querySelectorAll<HTMLInputElement>('input[aria-label="Viewed"]');
    expect(boxes.length).toBe(1);
    expect(container.querySelector('[data-decl-anchor-key]')?.getAttribute('data-decl-anchor-key')).toBe('header');
    expect(container.querySelectorAll('button[aria-label="Fold section"]').length).toBe(1);
    expect(boxes[0]!.closest('[class*="statusLane"]')?.parentElement?.textContent).toContain('new text');
    await act(async () => {
      boxes[0]!.click();
    });
    expect(onToggle).toHaveBeenCalledWith('header', true);
  });

  it('draws nothing for an unchanged front matter', async () => {
    setup({ status: 'unchanged' });
    await mount(vi.fn());
    expect(container.querySelector('input[aria-label="Viewed"]')).toBeNull();
  });

  it('hides a viewed header with its range while hideViewed is on, like a section (#1044)', async () => {
    setup({ viewed: true });
    useAppStore.setState({ hideViewed: true });
    await mount(vi.fn());
    expect(container.querySelector('input[aria-label="Viewed"]')).toBeNull();
  });

  it('#650 shape: keeps the checkbox of a viewed header whose anchor row is after the section (no range), even under hideViewed', async () => {
    // row0: the section heading (unchanged section), row1: a changed block
    // owned by the header — its anchor lands after the section's, so no range.
    const section = {
      key: 'h1:a',
      kind: 'section',
      name: 'a',
      status: 'unchanged',
      segments: [{ start: 0, end: 1 }],
      viewed: false,
      collapsed: false,
      changed_since_viewed: false,
      since_viewed: false,
      name_span: null,
    };
    const diff = DIFF({ viewed: true, segments: [{ start: 1, end: 2 }] });
    (diff as unknown as { decls: unknown[] }).decls.unshift(section);
    qc.setQueryData(keys.fileDiff(1, PATH), diff);
    useAppStore.setState({ hideViewed: true });
    const onToggle = vi.fn();
    await mount(onToggle);
    const box = container.querySelector<HTMLInputElement>('input[aria-label="Viewed"]');
    expect(box).not.toBeNull();
    expect(box!.checked).toBe(true);
    await act(async () => {
      box!.click();
    });
    expect(onToggle).toHaveBeenCalledWith('header', false);
  });

  it('keeps the row of a viewed header while hideViewed is off', async () => {
    setup({ viewed: true });
    const onToggle = vi.fn();
    await mount(onToggle);
    const box = container.querySelector<HTMLInputElement>('input[aria-label="Viewed"]');
    expect(box).not.toBeNull();
    expect(box!.checked).toBe(true);
    await act(async () => {
      box!.click();
    });
    expect(onToggle).toHaveBeenCalledWith('header', false);
  });
});

// #1044: the front matter folds like a section.
type Line = 'same' | 'mod' | 'add' | 'del' | 'head';
const lineBlock = (text: string, n: number): RenderedBlock => para(text, n);

/** One raw row + one rendered row per entry: `same` unchanged, `mod` modified,
 * `add` added (no base block), `del` deleted (no head block), `head` an unchanged section heading. The header
 * owns the lines before the first `head`. */
function fixture(lines: Line[], header: Partial<DeclEntry> = {}, section: Partial<DeclEntry> = {}) {
  const rendered: RenderedRow[] = lines.map((l, i) => {
    const n = i + 1;
    if (l === 'mod') return { base: lineBlock(`old ${n}`, n), head: lineBlock(`new ${n}`, n), status: 'modified', added: 1, removed: 1 };
    if (l === 'del') return { base: lineBlock(`gone ${n}`, n), head: null, status: 'removed', added: 0, removed: 1 };
    if (l === 'add') return { base: null, head: lineBlock(`added ${n}`, n), status: 'added', added: 1, removed: 0 };
    return { base: lineBlock(`same ${n}`, n), head: lineBlock(`same ${n}`, n), status: 'unchanged', added: 0, removed: 0 };
  });
  const rows = lines.map((l, i) => {
    const n = i + 1;
    if (l === 'mod') return { kind: 'modified', left: { number: n, text: `old ${n}` }, right: { number: n, text: `new ${n}` } };
    if (l === 'del') return { kind: 'removed', left: { number: n, text: `gone ${n}` }, right: null };
    if (l === 'add') return { kind: 'added', left: null, right: { number: n, text: `added ${n}` } };
    return { kind: 'context', left: { number: n, text: `same ${n}` }, right: { number: n, text: `same ${n}` } };
  });
  const firstHead = lines.indexOf('head');
  const headerEnd = firstHead === -1 ? lines.length : firstHead;
  const base = { name: '', viewed: false, collapsed: false, changed_since_viewed: false, since_viewed: false, name_span: null };
  const decls: unknown[] = [{ ...base, key: 'header', kind: 'header', status: 'modified', segments: [{ start: 0, end: headerEnd }], ...header }];
  if (firstHead !== -1) {
    decls.push({ ...base, key: 'h1:a', kind: 'section', name: 'a', status: 'modified', segments: [{ start: firstHead, end: lines.length }], ...section });
  }
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: rendered });
  qc.setQueryData(keys.fileDiff(1, PATH), { rows, added: 1, removed: 1, binary: false, decls } as unknown as FileDiff);
  return { rendered, rows, decls: decls as DeclEntry[] };
}

const chevrons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Fold section"]')];
const headerRowEl = () => container.querySelector('[data-decl-anchor-key="header"]');

describe('RenderedDiff front matter fold (#1044)', () => {
  for (const layout of ['split', 'unified'] as const) {
    it(`${layout}: one ▾ on the anchor row, with the DOM id and anchor key`, async () => {
      useAppStore.setState({ diffLayout: layout });
      fixture(['same', 'mod', 'head', 'mod']);
      await mount(vi.fn());
      expect(chevrons().length).toBe(2); // the header's and the section's
      const row = headerRowEl()!;
      expect(row.id).not.toBe('');
      expect(/rowUnified/.test(row.className)).toBe(layout === 'unified');
      expect(row.querySelectorAll('button[aria-label="Fold section"]').length).toBe(1);
      expect(row.textContent).toContain('new 2'); // the second line, not the unchanged first
      expect(container.querySelector('[data-decl-anchor-key="h1:a"]')).not.toBeNull();
    });
  }

  it('gives the panes of an anchor row whose blocks draw nothing the anchor min-height class, and no other row', async () => {
    const f = fixture(['same', 'mod', 'head', 'mod']);
    const empty = (n: number): RenderedBlock => ({ type: 'html', html: '', start_line: n, end_line: n, units: [{ start_line: n, end_line: n }] });
    const rendered = f.rendered.map((r, i) => (i === 1 ? { ...r, base: empty(2), head: empty(2) } : r));
    qc.setQueryData(keys.renderedDiff(1, PATH), { rows: rendered });
    await mount(vi.fn());
    const row = headerRowEl()!;
    expect(row.querySelector('button[aria-label="Fold section"]')).not.toBeNull();
    expect(row.querySelector('input[aria-label="Viewed"]')).not.toBeNull();
    const panes = [...row.querySelectorAll('[data-pane-side]')];
    expect(panes.length).toBeGreaterThan(0);
    for (const pane of panes) expect(pane.className).toContain('paneDeclAnchor');
    const plain = container.querySelector('[data-row-index="0"]')!;
    for (const pane of plain.querySelectorAll('[data-pane-side]')) expect(pane.className).not.toContain('paneDeclAnchor');
  });

  it('split: an added anchor row (no base block) puts the ▾ on the head side', async () => {
    fixture(['same', 'add', 'head', 'mod']);
    await mount(vi.fn());
    const row = headerRowEl()!;
    const btn = row.querySelector('button[aria-label="Fold section"]')!;
    expect(btn.closest('[data-copy-side]')?.getAttribute('data-copy-side')).toBe('right');
  });

  it('folds to one `header · N blocks` row, keeps the checkbox there, and opens again', async () => {
    fixture(['same', 'mod', 'same', 'head', 'mod']);
    await mount(vi.fn());
    await act(async () => {
      headerRowEl()!.querySelector<HTMLButtonElement>('button[aria-label="Fold section"]')!.click();
    });
    const folded = [...container.querySelectorAll('[data-row-kind="folded"]')].find((e) => e.textContent?.includes('header'))!;
    expect(folded.textContent).toContain('header · 3 blocks');
    expect(folded.querySelector('input[aria-label="Viewed"]')).not.toBeNull();
    expect(container.textContent).not.toContain('new 2');
    await act(async () => {
      folded.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(container.textContent).toContain('new 2');
    expect(headerRowEl()).not.toBeNull();
  });

  it('starts folded when the header is collapsed (Viewed)', async () => {
    fixture(['same', 'mod', 'head', 'mod'], { collapsed: true, viewed: true });
    await mount(vi.fn());
    expect(container.textContent).toContain('header · 2 blocks');
    expect(container.textContent).not.toContain('new 2');
  });

  it('has no ▾ for an unchanged header', async () => {
    fixture(['same', 'same', 'head', 'mod'], { status: 'unchanged' });
    await mount(vi.fn());
    expect(headerRowEl()).toBeNull();
    expect(chevrons().length).toBe(1); // the section's only
  });

  it('has no ▾ when the anchor row is after the first section, but keeps the checkbox', async () => {
    // line 1 is the section heading, line 2 holds the header's only change.
    fixture(['head', 'mod'], { segments: [{ start: 1, end: 2 }], viewed: true }, { status: 'unchanged', segments: [{ start: 0, end: 1 }] });
    useAppStore.setState({ hideViewed: true });
    await mount(vi.fn());
    expect(headerRowEl()).toBeNull(); // no anchor key, but the row still has the DOM id
    expect(container.querySelector('[id="decl-notes.md-header"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="Viewed"]')).not.toBeNull();
  });

  it('a file without headings folds to a single row', async () => {
    fixture(['same', 'mod', 'same']);
    await mount(vi.fn());
    expect(chevrons().length).toBe(1);
    await act(async () => {
      chevrons()[0]!.click();
    });
    expect(container.textContent).toContain('header · 3 blocks');
    expect(container.querySelectorAll('[data-row-index]').length).toBe(0);
  });

  it('draws no range line on the header, keeps the section\'s', async () => {
    fixture(['mod', 'mod', 'head', 'mod']);
    await mount(vi.fn());
    const lineIn = (el: Element | null) => el?.closest('[data-row-index]')?.querySelector('[aria-hidden="true"][class*="rangeLine"]') ?? null;
    expect(container.querySelector('[aria-hidden="true"][class*="rangeLine"]')).not.toBeNull();
    for (const row of container.querySelectorAll('[data-row-index]')) {
      const idx = Number(row.getAttribute('data-row-index'));
      if (idx < 2) expect(row.querySelector('[aria-hidden="true"][class*="rangeLine"]')).toBeNull();
    }
    expect(lineIn(container.querySelector('[data-decl-anchor-key="h1:a"]'))).not.toBeNull();
  });

  it('the sticky strip names a heading-less file\'s preamble `header` (pure strip decision; happy-dom has no geometry)', () => {
    const f = fixture(['same', 'mod', 'same']);
    const layout = renderedDeclLayout(f.decls, f.rows as never, f.rendered);
    expect(layout.ranges.length).toBe(1);
    const byRow = new Map<number, string>();
    for (const r of layout.ranges) for (let i = r.start; i < r.end; i++) byRow.set(i, r.decl.key);
    const lookup = { keyOfRow: (i: number) => byRow.get(i) ?? null, anchorBottom: () => null };
    expect(stickyStripKey([{ top: 0, bottom: 50, kind: 'row', rowIndex: 2 }], lookup, 10)).toBe('header');
  });

  for (const layout of ['split', 'unified'] as const) {
    it(`${layout}: a deleted header has one ▾ on its base block`, async () => {
      useAppStore.setState({ diffLayout: layout });
      fixture(['del', 'head', 'mod'], { status: 'deleted' });
      await mount(vi.fn());
      const row = headerRowEl()!;
      expect(row.querySelectorAll('button[aria-label="Fold section"]').length).toBe(1);
      expect(/rowUnified/.test(row.className)).toBe(layout === 'unified');
      const side = row.querySelector('button[aria-label="Fold section"]')!.closest('[data-copy-side]')?.getAttribute('data-copy-side');
      expect(side).toBe(layout === 'unified' ? 'unified' : 'left');
    });
  }

  it('unified: a merged table anchor row has one ▾ and an indented pane', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    const table = (cell: string): RenderedBlock => ({
      type: 'html',
      html: `<table>\n<thead>\n<tr data-sourcepos="1:1-1:5">\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n<tr data-sourcepos="3:1-3:5">\n<td>${cell}</td>\n</tr>\n</tbody>\n</table>\n`,
      start_line: 1,
      end_line: 3,
      units: [{ start_line: 1, end_line: 1 }, { start_line: 3, end_line: 3 }],
    });
    qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [{ base: table('old'), head: table('new'), status: 'modified', added: 1, removed: 1 }] });
    qc.setQueryData(keys.fileDiff(1, PATH), {
      rows: [
        { kind: 'context', left: { number: 1, text: '' }, right: { number: 1, text: '' } },
        { kind: 'context', left: { number: 2, text: '' }, right: { number: 2, text: '' } },
        { kind: 'modified', left: { number: 3, text: '' }, right: { number: 3, text: '' } },
      ],
      added: 1,
      removed: 1,
      binary: false,
      decls: [{ key: 'header', kind: 'header', name: '', status: 'modified', segments: [{ start: 0, end: 3 }], viewed: false, collapsed: false, changed_since_viewed: false, since_viewed: false, name_span: null }],
    } as unknown as FileDiff);
    await mount(vi.fn());
    const row = headerRowEl()!;
    expect(row.querySelector('tr[data-merged-left]')).not.toBeNull();
    expect(row.querySelectorAll('button[aria-label="Fold section"]').length).toBe(1);
    expect(row.querySelector('[style*="margin-left"]')).not.toBeNull();
  });

  it('indents the anchor row pane for the ▾ (and only that row)', async () => {
    fixture(['mod', 'mod']);
    await mount(vi.fn());
    const rows = [...container.querySelectorAll('[data-row-index]')];
    expect(rows[0]!.querySelector('[style*="margin-left"]')).not.toBeNull();
    expect(rows[1]!.querySelector('[style*="margin-left"]')).toBeNull();
  });

  describe('sticky strip wiring', () => {
    let restore: () => void;
    const stubRects = (offset: number) => {
      const proto = Element.prototype;
      const orig = proto.getBoundingClientRect;
      proto.getBoundingClientRect = function (this: Element) {
        const idx = this.getAttribute('data-row-index');
        const top = idx !== null ? Number(idx) * 100 - offset : 0;
        const h = idx !== null ? 100 : 0;
        return { top, height: h, bottom: top + h, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      };
      restore = () => {
        proto.getBoundingClientRect = orig;
      };
    };
    afterEach(() => restore?.());

    it('names the heading-less file\'s preamble `header` once past its anchor row, and nothing before', async () => {
      stubRects(250); // row 2 is the first row below the header; the anchor row 0 is above it
      fixture(['mod', 'mod', 'mod']);
      const onSticky = vi.fn();
      await mount(vi.fn(), onSticky);
      await wait(50);
      expect(onSticky).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'header' }));
      restore();
      stubRects(0); // row 0 (the anchor itself) is the first below the header
      onSticky.mockClear();
      act(() => root.unmount());
      root = createRoot(container);
      await mount(vi.fn(), onSticky);
      await wait(50);
      expect(onSticky).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'header' }));
    });
  });

  describe('folding with rows open above the anchor row (#1044)', () => {
    let restore: () => void;
    const stub = (summaryTop: number) => {
      const proto = Element.prototype;
      const orig = proto.getBoundingClientRect;
      proto.getBoundingClientRect = function (this: Element) {
        const top = this.id.startsWith('decl-') ? summaryTop : 0;
        return { top, height: 20, bottom: top + 20, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      };
      restore = () => {
        proto.getBoundingClientRect = orig;
      };
    };
    afterEach(() => restore?.());

    it('aligns the summary under the header when it is above it', async () => {
      stub(-500);
      fixture(['same', 'mod', 'head', 'mod']);
      await mount(vi.fn(), undefined, 40);
      expect(alignUnderHeader).not.toHaveBeenCalled();
      await act(async () => {
        headerRowEl()!.querySelector<HTMLButtonElement>('button[aria-label="Fold section"]')!.click();
      });
      expect(alignUnderHeader).toHaveBeenCalledTimes(1);
      const getEl = vi.mocked(alignUnderHeader).mock.calls[0]![1];
      expect((getEl() as HTMLElement | null)?.id).toBe('decl-notes.md-header');
      expect(vi.mocked(alignUnderHeader).mock.calls[0]![2]).toBe(40);
    });

    it('does not move a summary that is already in view, nor on unfolding', async () => {
      stub(100);
      fixture(['same', 'mod', 'head', 'mod']);
      await mount(vi.fn(), undefined, 40);
      await act(async () => {
        headerRowEl()!.querySelector<HTMLButtonElement>('button[aria-label="Fold section"]')!.click();
      });
      expect(alignUnderHeader).not.toHaveBeenCalled();
      restore();
      stub(-500);
      const folded = [...container.querySelectorAll('[data-row-kind="folded"]')].find((e) => e.textContent?.includes('header'))!;
      await act(async () => {
        folded.querySelector<HTMLButtonElement>('button')!.click();
      });
      expect(alignUnderHeader).not.toHaveBeenCalled();
    });

    it('aligns when Viewed folds the header later (a re-render with collapsed: true), also after a selectDecl landing', async () => {
      stub(-500);
      fixture(['same', 'mod', 'head', 'mod']);
      await mount(vi.fn(), undefined, 40);
      // The strip's Viewed: the selection lands first, on the still open anchor row...
      await act(async () => {
        useAppStore.getState().selectDecl(PATH, 'header');
      });
      vi.mocked(alignUnderHeader).mockClear();
      // ...then the optimistic update folds it.
      await act(async () => {
        // Same `rows` (a Viewed patch only touches the decls).
        const old = qc.getQueryData<FileDiff>(keys.fileDiff(1, PATH))!;
        const decls = (old.decls as DeclEntry[]).map((d) => (d.key === 'header' ? { ...d, collapsed: true, viewed: true } : d));
        qc.setQueryData(keys.fileDiff(1, PATH), { ...old, decls });
      });
      await wait(0);
      expect(alignUnderHeader).toHaveBeenCalledTimes(1);
      const getEl = vi.mocked(alignUnderHeader).mock.calls[0]![1];
      expect((getEl() as HTMLElement | null)?.dataset.rowKind).toBe('folded');
    });

    it('does not align when the fold comes with new diff rows (a push), only with a fold of the same rows', async () => {
      stub(-500);
      fixture(['same', 'mod', 'head', 'mod']);
      await mount(vi.fn(), undefined, 40);
      await act(async () => {
        fixture(['same', 'mod', 'head', 'mod', 'mod'], { collapsed: true, viewed: true }); // different rows (the push)
      });
      await wait(0);
      expect(container.textContent).toContain('header · 2 blocks');
      expect(alignUnderHeader).not.toHaveBeenCalled();
    });

    it('does not align when hideViewed is switched off and the header shows already folded', async () => {
      stub(-500);
      fixture(['same', 'mod', 'head', 'mod'], { collapsed: true, viewed: true });
      useAppStore.setState({ hideViewed: true });
      await mount(vi.fn(), undefined, 40);
      await act(async () => {
        useAppStore.setState({ hideViewed: false });
      });
      expect(alignUnderHeader).not.toHaveBeenCalled();
    });

    it('does not align a header that starts folded (no fold gesture)', async () => {
      stub(-500);
      fixture(['same', 'mod', 'head', 'mod'], { collapsed: true });
      await mount(vi.fn(), undefined, 40);
      expect(alignUnderHeader).not.toHaveBeenCalled();
    });
  });

  describe('declaration landing clearance (#1044)', () => {
    let restore: () => void;
    beforeEach(() => {
      const proto = Element.prototype;
      const orig = proto.getBoundingClientRect;
      proto.getBoundingClientRect = function (this: Element) {
        const idx = this.getAttribute('data-row-index');
        const top = idx !== null ? Number(idx) * 100 : 0;
        const h = idx !== null ? 100 : 0;
        return { top, height: h, bottom: top + h, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      };
      restore = () => {
        proto.getBoundingClientRect = orig;
      };
    });
    afterEach(() => restore());

    const landing = async (key: string) => {
      // #650 shape: line 1 is the (unchanged) section heading, line 2 the header's change.
      fixture(['head', 'mod'], { segments: [{ start: 1, end: 2 }] }, { status: 'modified', segments: [{ start: 0, end: 1 }] });
      await mount(vi.fn(), undefined, 40);
      vi.mocked(alignUnderHeader).mockClear();
      await act(async () => {
        useAppStore.getState().selectDecl(PATH, key);
      });
      const call = vi.mocked(alignUnderHeader).mock.calls.at(-1)!;
      const clearance = call[2] as (el: { getBoundingClientRect: () => DOMRect }) => number;
      const el = call[1]() as HTMLElement;
      return clearance(el);
    };

    it('leaves room for the strip when a front matter that cannot fold sits inside a section range', async () => {
      expect(await landing('header')).toBe(40 + 22);
    });

    it('keeps plain headerHeight for a section anchor row', async () => {
      expect(await landing('h1:a')).toBe(40);
    });
  });
});
