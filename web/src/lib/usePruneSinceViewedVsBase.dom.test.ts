// @vitest-environment happy-dom
//
// Issue #1522: `usePruneSinceViewedVsBase` drops the store's `from base` overrides when the files list that
// arrives (a pattern mark's refetch, another window's Viewed, ...) no longer reports the unit as `since_viewed`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { FileEntry } from '../api/types';
import { sinceViewedUnitKey, useAppStore } from '../store';
import { usePruneSinceViewedVsBase } from './usePruneSinceViewedVsBase';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function file(path: string, sinceViewed: boolean): FileEntry {
  return {
    path,
    since_viewed: false,
    decls: [{ key: 'func:Foo', since_viewed: sinceViewed }],
  } as unknown as FileEntry;
}

let container: HTMLDivElement;
let root: Root;

function Harness({ sessionId, files, readOnly }: { sessionId: number; files: FileEntry[] | undefined; readOnly: boolean }) {
  usePruneSinceViewedVsBase(sessionId, files, readOnly);
  return null;
}

async function render(sessionId: number, files: FileEntry[] | undefined, readOnly = false) {
  await act(async () => {
    root.render(createElement(Harness, { sessionId, files, readOnly }));
  });
}

const has = (path: string, key: string) => useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey(path, key));

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({ selectedSessionId: 1, sinceViewedVsBase: new Set(), sinceViewedToggleSeq: 0 });
  useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('usePruneSinceViewedVsBase', () => {
  it('drops the override when a files list arrives without the unit since_viewed, and keeps the seq', async () => {
    await render(1, [file('a.go', true)]);
    expect(has('a.go', 'func:Foo')).toBe(true);
    const seq = useAppStore.getState().sinceViewedToggleSeq;
    await render(1, [file('a.go', false)]);
    expect(has('a.go', 'func:Foo')).toBe(false);
    expect(useAppStore.getState().sinceViewedToggleSeq).toBe(seq);
  });

  it('does not prune for another session than the selected one, nor for a read-only source', async () => {
    await render(2, [file('a.go', false)]);
    expect(has('a.go', 'func:Foo')).toBe(true);
    await render(1, [file('a.go', false)], true);
    expect(has('a.go', 'func:Foo')).toBe(true);
    await render(1, undefined);
    expect(has('a.go', 'func:Foo')).toBe(true);
  });
});
