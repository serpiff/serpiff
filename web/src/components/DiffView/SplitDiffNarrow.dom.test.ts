// @vitest-environment happy-dom
//
// The narrow screen's Unified line (docs/design.md §92): ONE line-number cell, the new side's number for a `+` or context line and the
// old side's for a `-` line, with the pointer wiring of that side. The desktop keeps its two cells.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DiffRow } from '../../api/types';
import { selectRendered, selectIsNarrow, useAppStore } from '../../store';
import { UnifiedLineCells } from './SplitDiff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONTEXT = { kind: 'context', left: { number: 10, text: 'a' }, right: { number: 12, text: 'a' } } as unknown as DiffRow;
const REMOVED = { kind: 'removed', left: { number: 7, text: 'old' }, right: null } as unknown as DiffRow;
const ADDED = { kind: 'added', left: null, right: { number: 8, text: 'new' } } as unknown as DiffRow;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useAppStore.setState({ ...useAppStore.getInitialState(), windowWidth: 390 });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(row: DiffRow, side: 'left' | 'right' | 'both', oneNumber = true) {
  const baseDown = vi.fn();
  const headDown = vi.fn();
  act(() => {
    root.render(
      createElement(UnifiedLineCells, {
        row,
        side,
        oneNumber,
        leftTokens: undefined,
        rightTokens: undefined,
        matches: undefined,
        signs: false,
        showWhitespace: false,
        baseNumProps: { onPointerDown: baseDown },
        headNumProps: { onPointerDown: headDown },
      } as never),
    );
  });
  const nums = [...container.querySelectorAll<HTMLElement>('[class*="num"]')];
  return { nums, baseDown, headDown };
}

describe('UnifiedLineCells on the narrow screen', () => {
  it('draws one number: the old side for a `-` line, the new side for `+` and context lines', () => {
    expect(render(REMOVED, 'left').nums.map((n) => n.textContent)).toEqual(['7']);
    expect(render(ADDED, 'right').nums.map((n) => n.textContent)).toEqual(['8']);
    expect(render(CONTEXT, 'both').nums.map((n) => n.textContent)).toEqual(['12']);
  });

  it('wires the pointer of the line\'s own side onto that one cell', () => {
    const removed = render(REMOVED, 'left');
    act(() => removed.nums[0]!.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(removed.baseDown).toHaveBeenCalledTimes(1);
    expect(removed.headDown).not.toHaveBeenCalled();
    for (const [row, side] of [[ADDED, 'right'], [CONTEXT, 'both']] as const) {
      const r = render(row, side);
      act(() => r.nums[0]!.dispatchEvent(new Event('pointerdown', { bubbles: true })));
      expect(r.headDown).toHaveBeenCalledTimes(1);
      expect(r.baseDown).not.toHaveBeenCalled();
    }
  });

  it('keeps the two numbers on the desktop', () => {
    act(() => useAppStore.setState({ windowWidth: 1600 }));
    expect(render(CONTEXT, 'both', false).nums.map((n) => n.textContent)).toEqual(['10', '12']);
    expect(render(REMOVED, 'left', false).nums.map((n) => n.textContent)).toEqual(['7', '']);
  });
});

describe('Markdown on the narrow screen', () => {
  it('is raw whatever is saved, and the saved setting is left alone', () => {
    useAppStore.setState({ rendered: true, windowWidth: 390 });
    expect(selectIsNarrow(useAppStore.getState())).toBe(true);
    expect(selectRendered(useAppStore.getState())).toBe(false);
    expect(useAppStore.getState().rendered).toBe(true);
    useAppStore.setState({ windowWidth: 1600 });
    expect(selectRendered(useAppStore.getState())).toBe(true);
    useAppStore.setState({ rendered: false });
    expect(selectRendered(useAppStore.getState())).toBe(false);
  });
});

describe('the saved `rendered` is read through selectRendered everywhere', () => {
  it('has no direct read of the saved setting in the jump code', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['src/components/DiffView/DiffView.tsx', 'src/lib/useJumpToThread.ts', 'src/components/DiffView/FileDiffSection.tsx', 'src/lib/useSearch.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/getState\(\)\.rendered\b|\(s\) => s\.rendered\)/);
    }
  });
});
