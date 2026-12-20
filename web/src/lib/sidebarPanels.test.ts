import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SIDEBAR_PANEL,
  effectiveSidebarPanel,
  isSidebarPanelId,
  LEFT_PANEL_ORDER,
  migrateSidebarPanel,
  SIDEBAR_PANEL_ORDER,
} from './sidebarPanels';

describe('the panel order (docs/design.md §13「レールと 1 区画ずつの表示」)', () => {
  it('is Files, Calls, Usages, Reviewers, Conversations, Threads, Checks', () => {
    expect([...LEFT_PANEL_ORDER]).toEqual(['files', 'calls', 'callers', 'reviewers', 'conversation', 'threads', 'checks']);
  });

  it('has no Suggestions or Questions: they are in the right panel', () => {
    expect([...SIDEBAR_PANEL_ORDER]).toEqual([...LEFT_PANEL_ORDER]);
    expect(isSidebarPanelId('suggestions')).toBe(false);
    expect(isSidebarPanelId('questions')).toBe(false);
  });

  it('knows the panel names', () => {
    expect(isSidebarPanelId('threads')).toBe(true);
    expect(isSidebarPanelId('claude')).toBe(false);
    expect(isSidebarPanelId(null)).toBe(false);
    expect(isSidebarPanelId(3)).toBe(false);
  });
});

describe('migrateSidebarPanel', () => {
  it('maps a closed sidebar to null even when panels were open', () => {
    expect(migrateSidebarPanel({ sidebarCollapsed: true, callsPanelCollapsed: false })).toBeNull();
  });

  it('opens the topmost panel of the new order that was open', () => {
    expect(migrateSidebarPanel({ filesPanelCollapsed: true, checksPanelCollapsed: false, reviewersPanelCollapsed: false })).toBe('reviewers');
  });

  it('never picks Suggestions or Questions, and falls back to Files', () => {
    expect(migrateSidebarPanel({ filesPanelCollapsed: true, suggestionsPanelCollapsed: false, questionsPanelCollapsed: false } as never)).toBe(DEFAULT_SIDEBAR_PANEL);
  });

  it('reads a missing flag as the old default (only Files open)', () => {
    expect(migrateSidebarPanel({})).toBe('files');
    expect(migrateSidebarPanel({ filesPanelCollapsed: true })).toBe('files');
  });
});

describe('effectiveSidebarPanel', () => {
  const hiddenReviewers = (id: string) => id === 'reviewers';
  it('is the saved panel, or Files where this session hides it', () => {
    expect(effectiveSidebarPanel('calls', hiddenReviewers)).toBe('calls');
    expect(effectiveSidebarPanel('reviewers', hiddenReviewers)).toBe('files');
  });
  it('keeps closed closed', () => {
    expect(effectiveSidebarPanel(null, hiddenReviewers)).toBeNull();
  });
});
