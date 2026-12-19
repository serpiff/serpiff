// @vitest-environment happy-dom
//
// The indent marks of a `whitespace` row (Issue #207, docs/design.md §2
// "インデントだけの変更"), checked on the DOM they render to rather than on
// `lib/indentSpan.ts`'s pure functions:
//   - `TokenizedText` alone: `textContent` is the original line with or
//     without Shiki tokens; the `extra` is cut into
//     `.wsTab` / `.wsSpaces` `<span>` holding the REAL characters (a run of
//     spaces is one span; Issue #201 whitespace glyphs); a
//     search match across the common prefix / extra / body boundaries is cut
//     into one `<mark>` per zone (same class everywhere, concatenating to the
//     matched text); and the two cases that are not split into three zones.
//   - A real `SplitDiff`: `Row` hands `indentDiff`'s result to the right side
//     (Split: `indentRemoved` on the left, `indentAdded` on the right;
//     Unified: `indentAdded` on the one line).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow } from '../../api/types';
import type { ShikiLine } from '../../lib/diffText';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SplitDiff, TokenizedText } from './SplitDiff';
import styles from './SplitDiff.module.css';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  // left: two spaces, right: a tab — no shared first character, so both sides have an extra.
  { kind: 'whitespace', left: { number: 2, text: '  x' }, right: { number: 2, text: '\tx' } },
];

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(rows: DiffRow[] = ROWS) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows,
    path: 'src/a.ts',
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    isPullRequest: false,
    commentsHeld: false,
    sessionHeadSha: 'h',
    sinceViewedByKey: undefined,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: true, commit: null } as never,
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
    if (url.endsWith('/files')) return [{ path: 'src/a.ts', collapsed: false, viewed: false }];
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split', windowWidth: 1920, showWhitespace: false });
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
  useAppStore.setState({ diffLayout: 'split', windowWidth: 1920, showWhitespace: false });
});

async function renderText(props: Parameters<typeof TokenizedText>[0]) {
  await act(async () => {
    root.render(createElement(TokenizedText, props));
  });
}

/** `[kind, text]` for every whitespace-glyph `<span>` inside `scope`. */
function glyphSpans(scope: ParentNode): Array<[string, string]> {
  return [...scope.querySelectorAll(`.${styles.wsTab}, .${styles.wsSpaces}, .${styles.wsIdeo}`)].map((e) => [
    e.classList.contains(styles.wsTab) ? 'tab' : e.classList.contains(styles.wsIdeo) ? 'ideo' : 'spaces',
    e.textContent ?? '',
  ]);
}

const marks = () => [...container.querySelectorAll('mark')];

// `'  \t x'`: a shared two-space prefix, an extra of `\t ` (indices 2-3), the body `x` (index 4).
const LINE = '  \t x';
const EXTRA_INDENT = { commonPrefixLen: 2, extra: '\t ', extraClassName: styles.indentAdded };
const TOKENS: ShikiLine = [{ content: '  \t ' }, { content: 'x', color: '#ff0000' }];

describe('TokenizedText indent marks', () => {
  it.each([
    ['with Shiki tokens', TOKENS],
    ['without tokens', undefined],
  ])('keeps textContent identical to the original line (%s)', async (_label, tokens) => {
    await renderText({ text: LINE, tokens, indent: EXTRA_INDENT });
    expect(container.textContent).toBe(LINE);
    // The body keeps its syntax colour only when there are tokens.
    const styled = [...container.querySelectorAll('span[style]')];
    if (tokens) {
      expect(styled.map((e) => [e.textContent, e.getAttribute('style')])).toEqual([['x', 'color: #ff0000;']]);
    } else {
      expect(styled).toHaveLength(0);
    }
  });

  it('cuts the extra into .wsTab / .wsSpaces spans holding the real characters', async () => {
    await renderText({ text: LINE, tokens: TOKENS, indent: EXTRA_INDENT });
    const wrapper = container.querySelector(`.${styles.indentAdded}`)!;
    expect(wrapper.textContent).toBe('\t ');
    expect(glyphSpans(container)).toEqual([
      ['tab', '\t'],
      ['spaces', ' '],
    ]);
    // The shared prefix and the body are outside the extra's wrapper.
    expect(wrapper.previousSibling?.textContent).toBe('  ');
    expect(wrapper.nextSibling?.textContent).toBe('x');
  });

  it.each([
    ['current', true, 'searchCurrentMark'],
    ['non-current', false, 'searchMatchMark'],
  ] as const)('splits a %s match across prefix / extra / body into one <mark> per zone', async (_label, current, cls) => {
    // Matches ` \t x`: from the second prefix space through the body.
    await renderText({ text: LINE, tokens: TOKENS, indent: EXTRA_INDENT, matches: [{ start: 1, end: 5, current }] });
    expect(container.textContent).toBe(LINE);
    const ms = marks();
    expect(ms.map((m) => m.textContent)).toEqual([' ', '\t ', 'x']);
    expect(ms.map((m) => m.textContent).join('')).toBe(LINE.slice(1, 5));
    for (const m of ms) expect(m.className).toContain(styles[cls]);
    // The middle mark sits inside the extra's wrapper and still holds the per-character spans.
    expect(ms[1].closest(`.${styles.indentAdded}`)).not.toBeNull();
    expect(glyphSpans(ms[1])).toEqual([
      ['tab', '\t'],
      ['spaces', ' '],
    ]);
  });

  it('a match only inside the extra marks just that part of it', async () => {
    await renderText({ text: LINE, tokens: undefined, indent: EXTRA_INDENT, matches: [{ start: 3, end: 4, current: false }] });
    const ms = marks();
    expect(ms.map((m) => m.textContent)).toEqual([' ']);
    expect(ms[0].closest(`.${styles.indentAdded}`)).not.toBeNull();
    expect(container.textContent).toBe(LINE);
  });

  it('without a split (commonPrefixLen 0, empty extra) draws no indent span', async () => {
    const indent = { commonPrefixLen: 0, extra: '', extraClassName: styles.indentAdded };
    await renderText({ text: LINE, tokens: undefined, indent, matches: [{ start: 1, end: 5, current: true }] });
    expect(container.textContent).toBe(LINE);
    expect(container.querySelector(`.${styles.indentAdded}`)).toBeNull();
    expect(glyphSpans(container)).toEqual([]);
    // One match, one mark: nothing cuts it.
    expect(marks().map((m) => m.textContent)).toEqual([LINE.slice(1, 5)]);
  });

  it('a tab-vs-space mismatch at the first character (commonPrefixLen 0, with an extra) starts with the extra', async () => {
    await renderText({ text: '\tx', tokens: [{ content: '\tx' }], indent: { commonPrefixLen: 0, extra: '\t', extraClassName: styles.indentRemoved } });
    expect(container.textContent).toBe('\tx');
    expect((container.firstChild as Element).classList.contains(styles.indentRemoved)).toBe(true);
    expect(glyphSpans(container)).toEqual([['tab', '\t']]);
  });
});

describe('SplitDiff indent marks', () => {
  it('Split: indentRemoved on the left extra, indentAdded on the right extra', async () => {
    await mount();
    const row = container.querySelectorAll('[data-row]')[1]!;
    const removed = row.querySelector(`.${styles.indentRemoved}`)!;
    const added = row.querySelector(`.${styles.indentAdded}`)!;
    expect(glyphSpans(removed)).toEqual([['spaces', '  ']]);
    expect(glyphSpans(added)).toEqual([['tab', '\t']]);
    expect(row.querySelectorAll(`.${styles.indentRemoved}`)).toHaveLength(1);
    expect(row.querySelectorAll(`.${styles.indentAdded}`)).toHaveLength(1);
    // The left half comes first in the DOM.
    expect(removed.compareDocumentPosition(added) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('Unified: the one line carries indentAdded on the right extra and no indentRemoved', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount();
    expect(container.querySelectorAll(`.${styles.indentRemoved}`)).toHaveLength(0);
    const added = container.querySelectorAll(`.${styles.indentAdded}`);
    expect(added).toHaveLength(1);
    expect(glyphSpans(added[0])).toEqual([['tab', '\t']]);
    expect(added[0].closest('[data-uline-side]')?.getAttribute('data-uline-side')).toBe('both');
  });
});

describe('TokenizedText whitespace glyphs (Issue #201)', () => {
  const glyphs = () => glyphSpans(container);

  it('draws nothing when off, with an identical DOM to the plain render', async () => {
    const line = '  a  b \t';
    await renderText({ text: line, tokens: [{ content: line, color: '#f00' }] });
    expect(glyphs()).toEqual([]);
    expect(container.innerHTML).toBe('<span style="color: #f00;">  a  b \t</span>');
  });

  it('on: leading, trailing, a run of 2+ and a tab get a span; one space between words does not', async () => {
    const line = '  a b  c\td ';
    await renderText({ text: line, tokens: undefined, showWhitespace: true });
    expect(container.textContent).toBe(line);
    expect(glyphs()).toEqual([
      ['spaces', '  '],
      ['spaces', '  '],
      ['tab', '\t'],
      ['spaces', ' '],
    ]);
  });

  it('on: a single space between words and an empty line draw nothing', async () => {
    await renderText({ text: 'a b c', tokens: undefined, showWhitespace: true });
    expect(glyphs()).toEqual([]);
    await renderText({ text: '', tokens: undefined, showWhitespace: true });
    expect(glyphs()).toEqual([]);
  });

  it('on: a run of spaces carries its dot string in data-ws; tabs and ideographic spaces do not', async () => {
    await renderText({ text: '   a\t\u3000', tokens: undefined, showWhitespace: true });
    expect([...container.querySelectorAll('[data-ws]')].map((e) => e.getAttribute('data-ws'))).toEqual(['···']);
    expect(container.textContent).toBe('   a\t\u3000');
  });

  it('on: a full-width space gets its own .wsIdeo span', async () => {
    await renderText({ text: 'a　b', tokens: undefined, showWhitespace: true });
    expect(glyphs()).toEqual([['ideo', '　']]);
    expect(container.textContent).toBe('a　b');
  });

  it('on: a token boundary inside a run cuts the span; textContent is unchanged', async () => {
    const line = 'a    b';
    await renderText({ text: line, tokens: [{ content: 'a  ' }, { content: '  b', color: '#00f' }], showWhitespace: true });
    expect(container.textContent).toBe(line);
    expect(glyphs()).toEqual([
      ['spaces', '  '],
      ['spaces', '  '],
    ]);
  });

  it('on: a search mark across whitespace keeps textContent and holds the glyph span inside', async () => {
    const line = 'a  b\tc';
    await renderText({ text: line, tokens: undefined, showWhitespace: true, matches: [{ start: 0, end: 5, current: true }] });
    expect(container.textContent).toBe(line);
    const ms = marks();
    expect(ms.map((m) => m.textContent)).toEqual(['a  b\t']);
    expect(glyphSpans(ms[0])).toEqual([
      ['spaces', '  '],
      ['tab', '\t'],
    ]);
  });

  it('on: line boundaries are decided on the whole line when rendered in indent zones', async () => {
    // Trailing space of the body zone is still "trailing"; the single inner space is not shown.
    const line = ' \tx y ';
    await renderText({ text: line, tokens: undefined, showWhitespace: true, indent: { commonPrefixLen: 1, extra: '\t', extraClassName: styles.indentAdded } });
    expect(container.textContent).toBe(line);
    expect(glyphs()).toEqual([
      ['spaces', ' '],
      ['tab', '\t'],
      ['spaces', ' '],
    ]);
  });

  it('off: only the whitespace row extra gets glyphs', async () => {
    const line = ' \tx  ';
    await renderText({ text: line, tokens: undefined, indent: { commonPrefixLen: 1, extra: '\t', extraClassName: styles.indentAdded } });
    expect(glyphs()).toEqual([['tab', '\t']]);
    expect(container.querySelector(`.${styles.indentAdded}`)!.querySelector(`.${styles.wsTab}`)).not.toBeNull();
  });

  it('on: inline-diff pieces get their glyphs, trailing space included', async () => {
    const line = 'a  b ';
    const inline = { ranges: [{ start: 1, end: 3 }], className: 'in', lineClassName: 'ln' };
    await renderText({ text: line, tokens: undefined, showWhitespace: true, inline });
    expect(container.textContent).toBe(line);
    expect(glyphs()).toEqual([
      ['spaces', '  '],
      ['spaces', ' '],
    ]);
  });
});

describe('SplitDiff whitespace glyphs from the store (Issue #201)', () => {
  const TRAILING: DiffRow[] = [
    { kind: 'context', left: { number: 1, text: 'a  ' }, right: { number: 1, text: 'a  ' } },
    { kind: 'whitespace', left: { number: 2, text: '  x' }, right: { number: 2, text: '\tx' } },
  ];
  const ctxRow = () => container.querySelectorAll('[data-row]')[0]!;
  const wsRow = () => container.querySelectorAll('[data-row]')[1]!;

  it.each(['split', 'unified'] as const)('%s: on draws glyphs on context text; off draws none there but the whitespace row range keeps its own', async (layout) => {
    useAppStore.setState({ diffLayout: layout, showWhitespace: true });
    await mount(TRAILING);
    expect(ctxRow().querySelectorAll('[data-ws]').length).toBeGreaterThan(0);
    // Turning it off without remounting redraws the (memoized) rows.
    await act(async () => useAppStore.setState({ showWhitespace: false }));
    expect(ctxRow().querySelectorAll('[data-ws], .' + styles.wsTab)).toHaveLength(0);
    // The whitespace row's own differing range is drawn regardless.
    expect(wsRow().querySelectorAll(`.${styles.indentAdded} .${styles.wsTab}, .${styles.indentRemoved} .${styles.wsSpaces}, .${styles.indentAdded} .${styles.wsSpaces}`).length).toBeGreaterThan(0);
  });
});
