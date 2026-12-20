// @vitest-environment happy-dom
//
// The header's mode toggle with the "Opening…" indicator (docs/design.md §7「セッションを開く間の表示」):
// shown right of the toggle, as a status region, only while the server processes a CLI open request.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { overrideRemoteModeForStory } from '../../lib/remoteAccess';

import { useAppStore } from '../../store';
import { HeaderModeToggle } from './HeaderModeToggle';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  useAppStore.setState({ ...useAppStore.getInitialState() }, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(HeaderModeToggle)));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const status = () => container.querySelector('[role="status"]');

describe('HeaderModeToggle opening indicator', () => {
  it('fills an always-mounted status region after the toggle with Opening… while opening, and empties it afterwards', () => {
    expect(status()?.textContent).toBe('');
    act(() => useAppStore.getState().setOpeningModes(['review']));
    const el = status();
    expect(el?.textContent).toBe('Opening…');
    expect(el?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('button')!.compareDocumentPosition(el!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => useAppStore.getState().setOpeningModes([]));
    expect(status()).toBe(el); // the same region, so a screen reader announces the change
    expect(status()?.textContent).toBe('');
  });

  // docs/design.md §7「セッションを開く間の表示」(§89 for two windows): a request of the current mode only.
  it('shows only a request of the current mode, and follows a mode switch at once', () => {
    act(() => useAppStore.getState().setOpeningModes(['develop']));
    expect(status()?.textContent).toBe('');
    act(() => useAppStore.getState().setAppMode('develop'));
    expect(status()?.textContent).toBe('Opening…');
    act(() => useAppStore.getState().setAppMode('review'));
    expect(status()?.textContent).toBe('');
    act(() => useAppStore.getState().setOpeningModes(['review', 'develop']));
    expect(status()?.textContent).toBe('Opening…');
  });
});

// docs/design.md §98: from outside the toggle is there (a paired phone has Develop).
describe('HeaderModeToggle from outside', () => {
  const toggle = () => container.querySelector('button[aria-label="Develop mode"]');
  let undo: () => void;
  beforeEach(() => {
    undo = overrideRemoteModeForStory(true);
    act(() => root.render(createElement(HeaderModeToggle)));
  });
  afterEach(() => undo());

  it('is there', () => {
    expect(toggle()).not.toBeNull();
  });
});
