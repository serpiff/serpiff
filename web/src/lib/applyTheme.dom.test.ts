// @vitest-environment happy-dom
//
// `lib/applyTheme.ts` mirrors the store's `diffPalette` onto
// `<html data-diff-palette>` (docs/design.md §2 "色覚への配慮", #489 / #493): applied at
// import (the persisted value is already hydrated) and on every change.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./themedSvg', () => ({ prefetchThemedSvgs: () => {} }));

import { useAppStore } from '../store';
import './applyTheme';

describe('applyTheme: data-diff-palette', () => {
  it('sets "pd" / "tritan" and removes the attribute for default', () => {
    const html = document.documentElement;
    expect(html.dataset.diffPalette).toBeUndefined();
    useAppStore.getState().setDiffPalette('pd');
    expect(html.getAttribute('data-diff-palette')).toBe('pd');
    useAppStore.getState().setDiffPalette('tritan');
    expect(html.getAttribute('data-diff-palette')).toBe('tritan');
    useAppStore.getState().setDiffPalette('default');
    expect(html.hasAttribute('data-diff-palette')).toBe(false);
  });
});

describe('applyTheme: at load', () => {
  afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.diffPalette;
  });

  it('applies the persisted (migrated) palette before anything renders', async () => {
    vi.resetModules();
    delete document.documentElement.dataset.diffPalette;
    // `version` is the store's persist version (`store.ts`'s `persist` options).
    localStorage.setItem('serpiff-ui-state', JSON.stringify({ state: { pdDiffColors: true }, version: 5 }));
    await import('../store');
    await import('./applyTheme');
    expect(document.documentElement.dataset.diffPalette).toBe('pd');
  });
});
