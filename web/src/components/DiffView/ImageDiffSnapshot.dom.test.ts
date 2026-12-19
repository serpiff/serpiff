// @vitest-environment happy-dom
//
// A failed image of a Develop worktree snapshot (docs/design.md §69): an `<img>` has no status, so the failure asks the screen for
// a retake once per image, and an answered retake makes the image read its URL again (its `v` moves).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DiffSourceContext } from '../../lib/diffSource';
import { resetSnapshotImageRetry } from '../../lib/snapshotImageRetry';
import { useAppStore } from '../../store';
import { ImageDiff } from './ImageDiff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SNAP = { base: 'b'.repeat(40), tree: 'c'.repeat(40) };
let container: HTMLDivElement;
let root: Root;

const image = { base_bytes: null, head_bytes: 10, too_large: false, lfs: false } as never;

function mount(source: { readOnly: boolean; commit: string | null; snapshot: typeof SNAP | null }) {
  act(() =>
    root.render(
      createElement(DiffSourceContext.Provider, { value: source }, createElement(ImageDiff, { sessionId: 7, basePath: null, headPath: 'a.png', image, headSha: 'h' })),
    ),
  );
}
const img = () => container.querySelector('img')!;
const fail = () => act(() => void img().dispatchEvent(new Event('error')));

beforeEach(() => {
  resetSnapshotImageRetry();
  useAppStore.setState({ snapshotRetake: { requested: 0, done: 0 } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('a snapshot image that fails to load', () => {
  it('asks for a retake once, and reads its URL again when the retake is answered', () => {
    mount({ readOnly: true, commit: null, snapshot: SNAP });
    const first = img().getAttribute('src')!;
    expect(first).toContain('/worktree-changes/');
    fail();
    expect(useAppStore.getState().snapshotRetake.requested).toBe(1);
    act(() => useAppStore.getState().markSnapshotRetaken());
    expect(useAppStore.getState().snapshotRetake.done).toBe(1);
    expect(img().getAttribute('src')).not.toBe(first);
    expect(img().getAttribute('src')).toContain('r1');
    // Broken for real: it fails again and nothing more is asked.
    fail();
    expect(useAppStore.getState().snapshotRetake.requested).toBe(1);
  });

  it('asks for nothing for the session\'s own image or a commit\'s', () => {
    mount({ readOnly: false, commit: null, snapshot: null });
    fail();
    mount({ readOnly: true, commit: 'a'.repeat(40), snapshot: null });
    fail();
    expect(useAppStore.getState().snapshotRetake.requested).toBe(0);
  });
});
