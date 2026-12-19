// @vitest-environment happy-dom
// A browser tab (docs/design.md §89 「ブラウザでは何も変わらない」): without `startStoreStorageSync` (the page starts it inside the
// app only), another tab's write of the shared state is not taken in.

import { describe, expect, it } from 'vitest';

import { useAppStore } from './store';

describe('a page that did not start the storage sync', () => {
  it('keeps its own state when another window writes serpiff-ui-state', async () => {
    useAppStore.setState({ lastRepoId: null });
    const newValue = JSON.stringify({ state: { lastRepoId: 7 }, version: 15 });
    localStorage.setItem('serpiff-ui-state', newValue);
    window.dispatchEvent(new StorageEvent('storage', { key: 'serpiff-ui-state', newValue, oldValue: null, storageArea: localStorage }));
    await new Promise((r) => setTimeout(r, 0));
    expect(useAppStore.getState().lastRepoId).toBeNull();
  });
});
