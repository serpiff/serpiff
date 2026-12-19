// @vitest-environment happy-dom
//
// `StackChip` and `StackPopover` (Issue #1336, docs/design.md §74): the chip's name, the rows from the top down with
// their words, `+N more`, the failure line, inert rows, arrow keys over every row, the `↗` links as separate tab
// stops (no button inside a button), Escape.

import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PrStack, PrStackEntry } from '../../api/types';
import { useAppStore } from '../../store';
import { StackChip } from './StackChip';
import { StackPopover } from './StackPopover';
import type { StackRowAction } from './StackPopover';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (position: number, state: PrStackEntry['state']): PrStackEntry => ({ position, number: 100 + position, title: `title ${position}`, state, head_ref: `b${position}` });
const STACK: PrStack = {
  number: 9,
  url: 'https://github.com/o/r/stack/9',
  position: 2,
  size: 3,
  base_ref: 'main',
  total: 3,
  entries: [entry(1, 'merged'), entry(2, 'open'), entry(3, 'draft')],
};
const actions = (e: PrStackEntry): StackRowAction =>
  e.position === 2 ? { kind: 'current' } : e.position === 1 ? { kind: 'disabled', reason: 'merged and no worktree' } : { kind: 'create' };

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  useAppStore.setState({ language: 'en' });
});

function mount(props: Partial<Parameters<typeof StackPopover>[0]> = {}, onSelect = vi.fn(), onClose = vi.fn()) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const anchor = document.createElement('button');
  container.appendChild(anchor);
  act(() =>
    root!.render(
      createElement(StackPopover, {
        anchorRef: { current: anchor },
        stack: STACK,
        repo: { owner: 'o', name: 'r' },
        rowAction: actions,
        onSelect,
        onClose,
        ...props,
      }),
    ),
  );
  return { onSelect, onClose };
}
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="stack-row"]')];
const key = (el: Element, k: string) => act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));

describe('StackChip', () => {
  it('shows a spinner for the ≣ and names what is going on', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(createElement(StackChip, { position: 2, size: 3, open: false, onClick: vi.fn(), loading: 'Switching…' })));
    const b = container.querySelector('button')!;
    expect(b.textContent).toBe(' 2/3');
    expect(b.querySelector('[class*="spin"]')).not.toBeNull();
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.getAttribute('aria-label')).toBe('Stack: 2 of 3 (Switching…)');
    expect(b.title).toBe('Stack: 2 of 3 (Switching…)');
    act(() => useAppStore.setState({ language: 'ja' }));
    act(() => root!.render(createElement(StackChip, { position: 2, size: 3, open: false, onClick: vi.fn(), loading: '切り替え中…' })));
    expect(b.getAttribute('aria-label')).toBe('スタック: 3段中2段目（切り替え中…）');
  });

  it('shows position/size and is named in English and Japanese', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClick = vi.fn();
    act(() => root!.render(createElement(StackChip, { position: 2, size: 3, open: false, onClick, ref: createRef<HTMLButtonElement>() })));
    const b = container.querySelector('button')!;
    expect(b.textContent).toBe('≣ 2/3');
    expect(b.getAttribute('aria-label')).toBe('Stack: 2 of 3');
    expect(b.getAttribute('aria-haspopup')).toBe('dialog');
    expect(b.getAttribute('aria-expanded')).toBe('false');
    act(() => b.click());
    expect(onClick).toHaveBeenCalledOnce();
    act(() => useAppStore.setState({ language: 'ja' }));
    expect(b.getAttribute('aria-label')).toBe('スタック: 3段中2段目');
  });
});

describe('StackPopover', () => {
  it('lists the top entry first with each row’s word (none for the current one), then the base branch', () => {
    mount();
    expect(rows().map((r) => r.textContent)).toEqual(['3#103 title 3Create', '2#102 title 2', '1#101 title 1']);
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Stack #9');
    expect(document.querySelector('[role="dialog"]')!.textContent!.endsWith('main')).toBe(true);
  });

  it('presses only a row that can be pressed', () => {
    const { onSelect } = mount();
    const [create, current, disabled] = rows();
    act(() => current.click());
    act(() => disabled.click());
    expect(onSelect).not.toHaveBeenCalled();
    expect(disabled.getAttribute('aria-disabled')).toBe('true');
    expect(disabled.title).toBe('title 1\nmerged and no worktree');
    expect(current.getAttribute('aria-current')).toBe('true');
    act(() => create.click());
    expect(onSelect).toHaveBeenCalledWith(STACK.entries[2]);
  });

  it('makes the open and create rows wait (and say nothing) while a move is going on', () => {
    const { onSelect } = mount({ busy: true });
    act(() => rows()[0].click());
    expect(onSelect).not.toHaveBeenCalled();
    expect(rows()[0].getAttribute('aria-disabled')).toBe('true');
    expect(rows()[0].title).toBe('title 3');
    expect(rows()[0].getAttribute('aria-busy')).toBeNull();
    expect(document.querySelector('[class*="spin"]')).toBeNull();
  });

  it('shows the pressed row with a spinner in place of its word, aria-busy and the title, still focusable; the others only wait', () => {
    const { onSelect } = mount({
      rowAction: (e) => (e.position === 2 ? { kind: 'current' } : { kind: 'open' }),
      busy: true,
      pending: { number: 101, kind: 'switching' },
    });
    const [top, , pressed] = rows();
    expect(pressed.getAttribute('aria-busy')).toBe('true');
    expect(pressed.getAttribute('aria-disabled')).toBe('true');
    expect(pressed.disabled).toBe(false);
    expect(pressed.title).toBe('title 1\nSwitching…');
    expect(pressed.querySelector('[class*="spin"]')).not.toBeNull();
    expect(pressed.textContent).not.toContain('Open');
    expect(pressed.textContent).toContain('Switching…');
    expect(top.textContent).not.toContain('Switching…');
    expect(top.getAttribute('aria-disabled')).toBe('true');
    expect(top.getAttribute('aria-busy')).toBeNull();
    expect(top.querySelector('[class*="spin"]')).toBeNull();
    expect(top.textContent).toContain('Open');
    act(() => pressed.blur());
    act(() => pressed.click());
    expect(document.activeElement).toBe(pressed); // a press focuses the row itself (WKWebView does not)
    act(() => pressed.click());
    act(() => top.click());
    expect(onSelect).not.toHaveBeenCalled();
    // A creation says so.
    act(() => root!.unmount());
    root = null;
    container!.remove();
    mount({ pending: { number: 103, kind: 'creating' } });
    expect(rows()[0].title).toBe('title 3\nCreating a session…');
  });

  it('marks the current row by aria-current and data-current (the background and the weight are the CSS’s), with no word', () => {
    mount();
    const current = rows()[1];
    expect(current.getAttribute('aria-current')).toBe('true');
    expect(current.parentElement!.hasAttribute('data-current')).toBe(true);
    expect(rows()[0].parentElement!.hasAttribute('data-current')).toBe(false);
    expect(current.querySelector('[class*="word"]')!.textContent).toBe('');
  });

  it('shows +N more and the failure line', () => {
    mount({ stack: { ...STACK, total: 103 }, refreshFailed: true });
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(text).toContain('+100 more');
    expect(document.querySelector('[role="status"]')!.textContent).toContain('Could not refresh the stack');
  });

  it('starts on the current row and moves over every row with the arrow keys', () => {
    mount();
    const [top, current, last] = rows();
    expect(document.activeElement).toBe(current);
    key(current, 'ArrowDown');
    expect(document.activeElement).toBe(last); // the disabled row too
    key(last, 'ArrowDown');
    expect(document.activeElement).toBe(top);
    key(top, 'ArrowUp');
    expect(document.activeElement).toBe(last);
    key(last, 'Home');
    expect(document.activeElement).toBe(top);
    key(top, 'End');
    expect(document.activeElement).toBe(last);
  });

  it('has the GitHub links beside the rows, not inside them', () => {
    mount();
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://github.com/o/r/stack/9',
      'https://github.com/o/r/pull/103',
      'https://github.com/o/r/pull/102',
      'https://github.com/o/r/pull/101',
    ]);
    expect(document.querySelector('button button, button a, a button')).toBeNull();
    expect(links.every((a) => a.tabIndex !== -1)).toBe(true);
  });

  it('keeps arrow keys with modifiers and starts from the row of a focused link', () => {
    mount();
    const [top, current, last] = rows();
    const modified = new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true });
    act(() => void current.dispatchEvent(modified));
    expect(modified.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(current);
    const link = current.parentElement!.querySelector('a')!;
    act(() => link.focus());
    key(link, 'ArrowDown');
    expect(document.activeElement).toBe(last);
    act(() => top.parentElement!.querySelector('a')!.focus());
    key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(last);
  });

  it('names the base branch for a screen reader', () => {
    mount();
    const base = [...document.querySelectorAll('div')].find((d) => d.textContent === 'Base branch: main')!;
    expect(base).toBeTruthy();
  });

  it('returns the focus to the current row when a re-read removes the focused one, but not from an outside element', () => {
    const { onSelect, onClose } = mount();
    const rerender = (stack: PrStack) =>
      act(() =>
        root!.render(
          createElement(StackPopover, { anchorRef: { current: container!.querySelector('button') }, stack, repo: { owner: 'o', name: 'r' }, rowAction: actions, onSelect, onClose }),
        ),
      );
    act(() => rows()[0].focus()); // the top row (#103)
    rerender({ ...STACK, entries: [entry(1, 'merged'), entry(2, 'open')], size: 2, total: 2 });
    expect(document.activeElement).toBe(rows().find((r) => r.getAttribute('aria-current')));
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    act(() => outside.focus());
    rerender({ ...STACK, entries: [entry(1, 'merged'), entry(2, 'open')], size: 2, total: 2 });
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('leaves the focus on <body> alone when the row it left is still there', () => {
    const { onSelect, onClose } = mount();
    act(() => rows()[0].focus());
    act(() => rows()[0].blur());
    expect(document.activeElement).toBe(document.body);
    act(() =>
      root!.render(
        createElement(StackPopover, { anchorRef: { current: container!.querySelector('button') }, stack: STACK, repo: { owner: 'o', name: 'r' }, rowAction: actions, onSelect, onClose }),
      ),
    );
    expect(document.activeElement).toBe(document.body);
  });

  it('copes with a current row that is not among the entries and with no entries', () => {
    mount({ rowAction: () => ({ kind: 'open' }) });
    expect(document.activeElement).toBe(rows()[0]);
    act(() => root!.unmount());
    root = null;
    container!.remove();
    mount({ stack: { ...STACK, entries: [], total: 0 } });
    expect(rows()).toHaveLength(0);
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Stack #9');
  });

  it('closes on Escape', () => {
    const { onClose } = mount();
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalled();
  });

  it('is in Japanese with no spaces around the numbers', () => {
    useAppStore.setState({ language: 'ja' });
    mount({ stack: { ...STACK, total: 4 } });
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(text).toContain('スタック#9');
    expect(text).toContain('ほか1件');
    expect(rows()[1].textContent).toBe('2#102 title 2');
    expect(rows()[0].textContent).toContain('作成');
  });
});
