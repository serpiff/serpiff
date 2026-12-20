// @vitest-environment happy-dom
//
// `RenderedDeclControls` (#1151, docs/design.md §19 "列の構成・宣言の Viewed"): three slots, one per
// column of the status lane's `22px 12px 22px` grid — the `!` sits in its own middle slot, beside the
// badge rather than under it, and that slot exists (empty) when there is no `!`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeclEntry } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { RenderedDeclControls } from './DeclControls';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function decl(over: Partial<DeclEntry>): DeclEntry {
  return {
    key: 'section:1:Install',
    kind: 'section',
    name: 'Install',
    status: 'modified',
    segments: [],
    viewed: true,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
    ...over,
  };
}

function render(d: DeclEntry, readOnly = false): HTMLElement[] {
  const el = createElement(RenderedDeclControls, { decl: d, onToggleViewed: vi.fn() });
  act(() => root.render(createElement(DiffSourceContext.Provider, { value: { readOnly, commit: null, snapshot: null } }, el)));
  return Array.from(container.children) as HTMLElement[];
}

describe('RenderedDeclControls', () => {
  it('puts the "!" in the middle of three sibling slots, beside the badge', () => {
    const slots = render(decl({ changed_since_viewed: true }));
    expect(slots).toHaveLength(3);
    expect(slots[1].querySelector('svg')).not.toBeNull();
    expect(slots[0].querySelector('svg')).toBeNull();
    expect(slots[2].querySelector('input')).not.toBeNull();
  });

  it('keeps an empty middle slot when there is no "!"', () => {
    const slots = render(decl({}));
    expect(slots).toHaveLength(3);
    expect(slots[1].children).toHaveLength(0);
  });

  it('shows no "!" or checkbox for an unchanged declaration', () => {
    const slots = render(decl({ status: 'unchanged', changed_since_viewed: true }));
    expect(slots).toHaveLength(3);
    expect(slots[1].children).toHaveLength(0);
    expect(slots[2].children).toHaveLength(0);
  });

  it('leaves the checkbox slot empty in a commit diff while the "!" still shows', () => {
    const slots = render(decl({ changed_since_viewed: true }), true);
    expect(slots).toHaveLength(3);
    expect(slots[1].querySelector('svg')).not.toBeNull();
    expect(slots[2].children).toHaveLength(0);
  });

  // Geometry (no layout in happy-dom): the 60px `.statusLane` has a 1px border-left, so the
  // `.statusIcons` grid (left: 0; right: 0) is 59px wide; 22 + 12 + 22 = 56px leaves 3px spare on the
  // right, so the 22px checkbox column ends 3px from the lane's right edge and its centred 12px
  // checkbox ends 3 + (22 - 12) / 2 = 8px from it — as before #1151 (47px holding 44px, 3px spare).
});
