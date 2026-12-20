import { describe, expect, it } from 'vitest';

import {
  clampRightPanelWidth,
  DEFAULT_RIGHT_PANEL_WIDTH,
  MAX_RIGHT_PANEL_WIDTH,
  MIN_RIGHT_PANEL_MAIN_PX,
  MIN_RIGHT_PANEL_WIDTH,
  maxRightPanelWidth,
  rightPanelMainMin,
  rightPanelWidth,
  rightPanelWidthFor,
} from './rightPanel';
import { MIN_FULL_FILE_PANE_PX } from './fullFile';

describe('clampRightPanelWidth', () => {
  it('keeps a width in range and clamps the rest', () => {
    expect(clampRightPanelWidth(500)).toBe(500);
    expect(clampRightPanelWidth(10)).toBe(MIN_RIGHT_PANEL_WIDTH);
    expect(clampRightPanelWidth(99999)).toBe(MAX_RIGHT_PANEL_WIDTH);
  });
  it('falls back to the default for a non-number', () => {
    expect(clampRightPanelWidth(NaN)).toBe(DEFAULT_RIGHT_PANEL_WIDTH);
    expect(clampRightPanelWidth(Infinity)).toBe(DEFAULT_RIGHT_PANEL_WIDTH);
  });
});

describe('rightPanelWidth', () => {
  it('is the saved width when the row has room', () => {
    expect(rightPanelWidth(420, 1600)).toBe(420);
  });
  it('is cut so .main keeps its minimum', () => {
    expect(rightPanelWidth(600, 800)).toBe(800 - MIN_RIGHT_PANEL_MAIN_PX);
  });
  it('never goes below the panel minimum, even in a row too narrow for both', () => {
    expect(rightPanelWidth(420, 500)).toBe(MIN_RIGHT_PANEL_WIDTH);
  });
  it('is the clamped saved width while the row is not measured', () => {
    expect(rightPanelWidth(420, 0)).toBe(420);
    expect(rightPanelWidth(5, 0)).toBe(MIN_RIGHT_PANEL_WIDTH);
  });
});

describe('rightPanelWidthFor', () => {
  it('saves what the row can hold', () => {
    expect(rightPanelWidthFor(700, 800)).toBe(800 - MIN_RIGHT_PANEL_MAIN_PX);
    expect(rightPanelWidthFor(100, 1600)).toBe(MIN_RIGHT_PANEL_WIDTH);
    expect(rightPanelWidthFor(500, 1600)).toBe(500);
  });
  it('only clamps while the row is not measured', () => {
    expect(rightPanelWidthFor(5000, 0)).toBe(MAX_RIGHT_PANEL_WIDTH);
  });
});

describe('with the full-file pane open', () => {
  it('asks .main for the diff minimum plus the pane minimum', () => {
    expect(rightPanelMainMin(false)).toBe(MIN_RIGHT_PANEL_MAIN_PX);
    expect(rightPanelMainMin(true)).toBe(MIN_RIGHT_PANEL_MAIN_PX + MIN_FULL_FILE_PANE_PX);
  });
  it('cuts the panel earlier', () => {
    expect(rightPanelWidth(420, 1000, rightPanelMainMin(false))).toBe(420);
    expect(rightPanelWidth(420, 1000, rightPanelMainMin(true))).toBe(1000 - 360 - MIN_FULL_FILE_PANE_PX);
    expect(rightPanelWidthFor(700, 1000, rightPanelMainMin(true))).toBe(1000 - 360 - MIN_FULL_FILE_PANE_PX);
    expect(maxRightPanelWidth(1000, rightPanelMainMin(true))).toBe(360);
  });
});
