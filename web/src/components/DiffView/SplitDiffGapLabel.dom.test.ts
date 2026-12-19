// @vitest-environment happy-dom
//
// The label of a `GapRow` / `FoldedRow` (Issue #205, docs/design.md §7): the
// heading, the "⋯ N lines hidden" text and the match badge are separate
// elements (CSS shrinks only the heading), and `title` holds the whole text.
// jsdom/happy-dom do no layout, so only the structure and attributes are
// checked.

import { createElement } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeclEntry } from '../../api/types';
import { FoldedRow, GapRow } from './SplitDiff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENTRY = {
  key: 'k',
  kind: 'section',
  name: 'parseConfigurationFile',
  status: 'unchanged',
  segments: [],
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
} as unknown as DeclEntry;

const cls = (c: Element) => c.className.replace(/^_?(\w+?)_[0-9a-f]+$/, '$1');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderGap(extra: Record<string, unknown>) {
  act(() => {
    root.render(
      createElement(GapRow, {
        gap: { start: 10, end: 52 },
        anchorCount: undefined,
        columns: '1fr',
        style: {},
        onExpand: vi.fn(),
        ...extra,
      } as never),
    );
  });
  return container.querySelector<HTMLElement>('[class*="gapLabel"]')!;
}

describe('GapRow label', () => {
  it('shows the YAML key path at the left edge, outside the centred block and the label', () => {
    const label = renderGap({ outlinePath: 'spec.containers[0]', matchCount: 3 });
    // The label is unchanged: the count and the badge only, no path.
    expect([...label.children].map((c) => [cls(c), c.textContent])).toEqual([
      ['gapLines', '⋯ 42 lines hidden'],
      ['searchMatchBadge', '3 matches'],
    ]);
    expect(label.title).toBe('⋯ 42 lines hidden · 3 matches');
    const path = container.querySelector<HTMLElement>('[class*="gapPath"]')!;
    expect(path.textContent).toBe('spec.containers[0]');
    expect(path.title).toBe('spec.containers[0]');
    const center = container.querySelector('[class*="gapCenter"]')!;
    expect(center.contains(path)).toBe(false);
    expect(center.contains(label)).toBe(true);
    // Both are children of the grid cell, the path first.
    expect(path.parentElement).toBe(center.parentElement);
    expect(path.nextElementSibling).toBe(center);
    expect(center.parentElement!.className).toContain('gapCellWithPath');
  });

  it('draws no path element for an empty or missing path', () => {
    expect(renderGap({ outlinePath: '' }).querySelector('[class*="gapPath"]')).toBeNull();
    expect(renderGap({}).querySelector('[class*="gapPath"]')).toBeNull();
    expect(container.querySelector('[class*="gapCellWithPath"]')).toBeNull();
  });

  it('keeps the heading, the count and the badge in separate elements, with the whole text in `title`', () => {
    const label = renderGap({
      heading: { entry: ENTRY, text: '## A very long heading that does not fit', onToggleViewed: vi.fn() },
      matchCount: 3,
    });
    const children = [...label.children].map((c) => [cls(c), c.textContent]);
    expect(children).toEqual([
      ['gapHeading', '## A very long heading that does not fit'],
      ['gapLines', '⋯ 42 lines hidden'],
      ['searchMatchBadge', '3 matches'],
    ]);
    expect(label.title).toBe('## A very long heading that does not fit ⋯ 42 lines hidden · 3 matches');
  });

  it('prints hiddenLines instead of the range length when given (Issue #1200)', () => {
    const label = renderGap({ hiddenLines: 30 });
    expect([...label.children].map((c) => c.textContent)).toEqual(['⋯ 30 lines hidden']);
    expect(label.title).toBe('⋯ 30 lines hidden');
  });

  it('a plain gap has the count (with declarations) and no heading element', () => {
    const label = renderGap({ anchorCount: 5 });
    expect([...label.children].map((c) => c.textContent)).toEqual(['⋯ 42 lines hidden (5 declarations)']);
    expect(label.title).toBe('⋯ 42 lines hidden (5 declarations)');
  });
});

describe('FoldedRow label', () => {
  it('keeps the name, the count and the badge in separate elements, with the whole text in `title`', () => {
    act(() => {
      root.render(
        createElement(FoldedRow, {
          entry: ENTRY,
          path: 'src/a.ts',
          style: {},
          hiddenLines: 30,
          label: 'function parseConfigurationFileWithAVeryLongName',
          onToggle: vi.fn(),
          onToggleViewed: vi.fn(),
          matchCount: 2,
        } as never),
      );
    });
    const text = container.querySelector<HTMLElement>('[class*="foldText"]')!;
    expect([...text.children].map((c) => [cls(c), c.textContent])).toEqual([
      ['foldName', 'function parseConfigurationFileWithAVeryLongName'],
      ['foldLines', '⋯ 30 lines hidden'],
      ['searchMatchBadge', '2 matches'],
    ]);
    expect(text.title).toBe('function parseConfigurationFileWithAVeryLongName ⋯ 30 lines hidden · 2 matches');
  });
});

describe('GapRow range line (#1134)', () => {
  it('draws the flat line through the row and keeps the right margin', () => {
    renderGap({ rangeLine: { top: 'flat', bottom: 'flat' } });
    const line = container.querySelector('[class*="rangeLine"]')!;
    expect(line).not.toBeNull();
    expect(line.className).not.toContain('rangeTop');
    expect(line.className).not.toContain('rangeBottomBall');
    expect(container.querySelector('[class*="gapCell"]')!.className).toContain('gapCellRange');
  });

  it('draws nothing without a line', () => {
    renderGap({ rangeLine: null });
    expect(container.querySelector('[class*="rangeLine"]')).toBeNull();
    // The right margin is reserved all the same: a line may pass through a neighbouring row.
    expect(container.querySelector('[class*="gapCellRange"]')).not.toBeNull();
  });
});
