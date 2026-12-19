// @vitest-environment happy-dom
//
// The Suggestions header's Run button (Issue #389, docs/design.md §24).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SuggestionsRunButton } from './SuggestionsRunButton';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onOpenDialog = vi.fn();

function render(running: boolean) {
  act(() => {
    root.render(createElement(SuggestionsRunButton, { running, onOpenDialog }));
  });
  return container.querySelector('button') as HTMLButtonElement;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onOpenDialog.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SuggestionsRunButton', () => {
  it('idle: reads Run… and opens the dialog', () => {
    const btn = render(false);
    expect(btn.textContent).toBe('Run…');
    expect(btn.title).toBe('Have Claude review this diff');
    expect(btn.getAttribute('aria-haspopup')).toBe('dialog');
    act(() => btn.click());
    expect(onOpenDialog).toHaveBeenCalledTimes(1);
  });

  it('running: reads Running…, is not disabled, has no dialog popup', () => {
    const btn = render(true);
    expect(btn.textContent).toBe('Running…');
    expect(btn.disabled).toBe(false);
    expect(btn.title).toBe('Running');
    expect(btn.hasAttribute('aria-haspopup')).toBe(false);
  });

  it('running: pressing does nothing', () => {
    const btn = render(true);
    act(() => btn.click());
    expect(onOpenDialog).not.toHaveBeenCalled();
  });

  it('keeps the same button element when a run starts', () => {
    const before = render(false);
    const after = render(true);
    expect(after).toBe(before);
    expect(after.textContent).toBe('Running…');
  });
});
