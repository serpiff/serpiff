import { describe, expect, it } from 'vitest';

import { imageDiffBodyMode, isLfsFallback } from './imageDiffMode';

describe('imageDiffBodyMode', () => {
  it('shows the image for an ordinary (non-LFS) raster image', () => {
    expect(imageDiffBodyMode(false, false, false, false)).toBe('image');
  });

  it('shows the image for an LFS raster image whose sides load fine', () => {
    expect(imageDiffBodyMode(false, false, true, false)).toBe('image');
  });

  it('falls back to the pointer text diff once a side of an LFS image failed to load', () => {
    expect(imageDiffBodyMode(false, false, true, true)).toBe('lfs_fallback');
  });

  it('never falls back for a non-LFS image even if lfsUnavailable were somehow set', () => {
    // Defensive: `lfsUnavailable` can only ever become true via `ImageDiff`
    // reporting a failure for an `image.lfs` file in the first place, but
    // this function itself doesn't assume that invariant holds.
    expect(imageDiffBodyMode(false, false, false, true)).toBe('image');
  });

  it('shows raw text for an SVG whose header toggle has not switched to the image view', () => {
    expect(imageDiffBodyMode(true, false, false, false)).toBe('text');
    // Even an LFS-tracked SVG stays 'text' in raw mode — ImageDiff was
    // never mounted, so it can't have reported a failure either.
    expect(imageDiffBodyMode(true, false, true, false)).toBe('text');
  });

  it('shows the image for an SVG the header toggle switched to the image view', () => {
    expect(imageDiffBodyMode(true, true, false, false)).toBe('image');
  });

  it('falls back for an SVG in image view whose LFS object failed to load', () => {
    expect(imageDiffBodyMode(true, true, true, true)).toBe('lfs_fallback');
  });
});

describe('isLfsFallback (Issue #148)', () => {
  it('is true for an LFS file whose failure was recorded at the current head', () => {
    expect(isLfsFallback(true, 'h1', 'h1')).toBe(true);
  });

  it('is false when the recorded head differs from the current one (a head change retries)', () => {
    expect(isLfsFallback(true, 'h1', 'h2')).toBe(false);
  });

  it('is false for a non-LFS file even with a value', () => {
    expect(isLfsFallback(false, 'h1', 'h1')).toBe(false);
  });

  it('is false with no value (never rendered) or no current head', () => {
    expect(isLfsFallback(true, undefined, 'h1')).toBe(false);
    expect(isLfsFallback(true, 'h1', null)).toBe(false);
    expect(isLfsFallback(true, 'h1', undefined)).toBe(false);
  });
});
