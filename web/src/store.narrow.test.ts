// Whether the narrow screen is shown (docs/design.md §92): a browser under 800px, never the app (its zoom, §57, takes the CSS
// width under 800px).

import { beforeEach, describe, expect, it, vi } from 'vitest';

let app = false;
vi.mock('./lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/tauri')>()),
  isApp: () => app,
}));

import { selectIsNarrow, selectShownDiffLayout, useAppStore } from './store';

beforeEach(() => {
  app = false;
  useAppStore.setState({ ...useAppStore.getInitialState(), diffLayout: 'split', sidebarPanel: null });
});

describe('selectIsNarrow', () => {
  it('is true in a browser under 800px only', () => {
    expect(selectIsNarrow({ windowWidth: 799 })).toBe(true);
    expect(selectIsNarrow({ windowWidth: 800 })).toBe(false);
  });
  it('is never true in the app, whatever the zoomed width', () => {
    app = true;
    expect(selectIsNarrow({ windowWidth: 640 })).toBe(false);
    useAppStore.setState({ windowWidth: 640 });
    expect(selectShownDiffLayout(useAppStore.getState())).toBe('split');
  });
  it('shows Unified in a narrow browser without touching the saved layout', () => {
    useAppStore.setState({ windowWidth: 390 });
    expect(selectShownDiffLayout(useAppStore.getState())).toBe('unified');
    expect(useAppStore.getState().diffLayout).toBe('split');
  });
});
