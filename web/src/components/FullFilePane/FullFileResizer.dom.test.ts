// @vitest-environment happy-dom
//
// The handle beside the full-file pane is covered with the pane while a pop-out covers the diff
// area (docs/design.md §48「覆われた側に `inert` を使わない」): its `tabIndex=0` must not be a way in.

import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { nextTabbable } from '../../lib/useCoveredFocusGuard';
import { FullFileResizer } from './FullFileResizer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  host = null;
  root = null;
});

async function render(covered: boolean) {
  host = document.createElement('div');
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host!);
    root.render(h(FullFileResizer, { areaPx: 1000, paneWidth: 400, covered }));
  });
  return host.querySelector<HTMLElement>('[role="separator"]')!;
}

describe('FullFileResizer covered', () => {
  it('carries data-covered and aria-hidden and is skipped by the Tab guard', async () => {
    const el = await render(true);
    expect(el.getAttribute('data-covered')).toBe('');
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(nextTabbable(null, false)).toBeNull();
  });

  it('has neither when not covered, and is tabbable', async () => {
    const el = await render(false);
    expect(el.hasAttribute('data-covered')).toBe(false);
    expect(el.hasAttribute('aria-hidden')).toBe(false);
    expect(nextTabbable(null, false)).toBe(el);
  });
});
