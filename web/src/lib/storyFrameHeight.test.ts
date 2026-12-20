import { describe, expect, it } from 'vitest';

import { clampStoryFrameHeight, MAX_STORY_FRAME_HEIGHT, MIN_STORY_FRAME_HEIGHT } from './storyFrameHeight';

describe('clampStoryFrameHeight', () => {
  it('passes a value already inside the range through unchanged', () => {
    expect(clampStoryFrameHeight(500)).toBe(500);
  });

  it('clamps below the minimum', () => {
    expect(clampStoryFrameHeight(10)).toBe(MIN_STORY_FRAME_HEIGHT);
  });

  it('clamps above the maximum', () => {
    expect(clampStoryFrameHeight(999_999)).toBe(MAX_STORY_FRAME_HEIGHT);
  });

  it('accepts overridden bounds', () => {
    expect(clampStoryFrameHeight(50, 100, 200)).toBe(100);
    expect(clampStoryFrameHeight(500, 100, 200)).toBe(200);
  });
});
