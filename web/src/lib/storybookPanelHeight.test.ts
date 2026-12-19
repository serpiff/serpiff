import { describe, expect, it } from 'vitest';

import {
  clampStorybookPanelHeight,
  MAX_STORYBOOK_PANEL_HEIGHT,
  MIN_DIFF_PANE_HEIGHT,
  MIN_STORYBOOK_PANEL_HEIGHT,
  renderedStorybookPanelHeight,
} from './storybookPanelHeight';

describe('clampStorybookPanelHeight', () => {
  it('passes a value already inside the range through unchanged', () => {
    expect(clampStorybookPanelHeight(400)).toBe(400);
  });

  it('clamps below the minimum', () => {
    expect(clampStorybookPanelHeight(10)).toBe(MIN_STORYBOOK_PANEL_HEIGHT);
  });

  it('clamps above the maximum', () => {
    expect(clampStorybookPanelHeight(999_999)).toBe(MAX_STORYBOOK_PANEL_HEIGHT);
  });

  it('accepts overridden bounds', () => {
    expect(clampStorybookPanelHeight(50, 100, 200)).toBe(100);
    expect(clampStorybookPanelHeight(500, 100, 200)).toBe(200);
  });
});

describe('renderedStorybookPanelHeight (review "e3")', () => {
  it('returns the persisted height unchanged when rootHeight has not been measured yet', () => {
    expect(renderedStorybookPanelHeight(480, null)).toBe(480);
  });

  it('returns the persisted height unchanged when there is enough room', () => {
    expect(renderedStorybookPanelHeight(480, 1200)).toBe(480);
  });

  it('caps the height so the diff pane keeps at least MIN_DIFF_PANE_HEIGHT', () => {
    // A tall persisted height (dragged on a big monitor) restored on a
    // small window (Tauri's own 500px minimum) — the diff pane must not be
    // squeezed below MIN_DIFF_PANE_HEIGHT.
    expect(renderedStorybookPanelHeight(800, 500)).toBe(500 - MIN_DIFF_PANE_HEIGHT);
  });

  it('never goes negative even for a pathologically small rootHeight', () => {
    expect(renderedStorybookPanelHeight(480, 50)).toBe(0);
  });
});
