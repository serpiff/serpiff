import { describe, expect, it } from 'vitest';

import type { ImageInfo } from '../api/types';
import { formatBytes, imageSizeSummary, largestImageBytes } from './bytes';

describe('formatBytes', () => {
  it('shows a byte count under 1 KB with no decimal', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1023)).toBe('1023 B');
  });

  it('shows KB with one decimal place from 1 KB up to 1 MB', () => {
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(3481)).toBe('3.4 KB'); // 3481 / 1024 = 3.4004...
    expect(formatBytes(1024 * 1024 - 1)).toBe('1024.0 KB');
  });

  it('shows MB with one decimal place from 1 MB up', () => {
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(12.3 * 1024 * 1024)).toBe('12.3 MB');
  });

  it('falls back to 0 B for negative or non-finite input', () => {
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(NaN)).toBe('0 B');
    expect(formatBytes(Infinity)).toBe('0 B');
  });
});

function image(overrides: Partial<ImageInfo>): ImageInfo {
  return { base_bytes: null, head_bytes: null, too_large: false, lfs: false, ...overrides };
}

describe('largestImageBytes', () => {
  it('picks the larger of the two sides', () => {
    expect(largestImageBytes(image({ base_bytes: 100, head_bytes: 300 }))).toBe(300);
    expect(largestImageBytes(image({ base_bytes: 300, head_bytes: 100 }))).toBe(300);
  });

  it('treats a missing side as 0', () => {
    expect(largestImageBytes(image({ base_bytes: null, head_bytes: 300 }))).toBe(300);
    expect(largestImageBytes(image({ base_bytes: 300, head_bytes: null }))).toBe(300);
    expect(largestImageBytes(image({ base_bytes: null, head_bytes: null }))).toBe(0);
  });
});

describe('imageSizeSummary', () => {
  it('shows both sides with an arrow for a modification', () => {
    expect(imageSizeSummary(image({ base_bytes: 3481, head_bytes: 4197 }))).toBe('3.4 KB → 4.1 KB');
  });

  it('shows only the head size for an added file', () => {
    expect(imageSizeSummary(image({ base_bytes: null, head_bytes: 4197 }))).toBe('4.1 KB');
  });

  it('shows only the base size for a deleted file', () => {
    expect(imageSizeSummary(image({ base_bytes: 3481, head_bytes: null }))).toBe('3.4 KB');
  });

  it('is empty when neither side has a byte count', () => {
    expect(imageSizeSummary(image({ base_bytes: null, head_bytes: null }))).toBe('');
  });
});
