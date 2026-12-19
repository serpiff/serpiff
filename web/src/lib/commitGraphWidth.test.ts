import { describe, expect, it } from 'vitest';

import { clampCommitGraphWidth, DEFAULT_COMMIT_GRAPH_WIDTH, MAX_COMMIT_GRAPH_WIDTH, MIN_COMMIT_GRAPH_WIDTH } from './commitGraphWidth';

describe('clampCommitGraphWidth', () => {
  it('keeps a width inside the limits', () => {
    expect(clampCommitGraphWidth(400)).toBe(400);
  });
  it('clamps to the limits', () => {
    expect(clampCommitGraphWidth(10)).toBe(MIN_COMMIT_GRAPH_WIDTH);
    expect(clampCommitGraphWidth(5000)).toBe(MAX_COMMIT_GRAPH_WIDTH);
  });
  it('falls back to the default for garbage restored from storage', () => {
    expect(clampCommitGraphWidth(Number.NaN)).toBe(DEFAULT_COMMIT_GRAPH_WIDTH);
    expect(clampCommitGraphWidth(undefined as unknown as number)).toBe(DEFAULT_COMMIT_GRAPH_WIDTH);
  });
});
