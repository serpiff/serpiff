import { describe, expect, it } from 'vitest';

import type { ChangeKind, ImageInfo } from '../api/types';
import { imageBlobPaths, isSingleSidedImage } from './imageBlobPaths';

function image(overrides: Partial<ImageInfo>): Pick<ImageInfo, 'base_bytes' | 'head_bytes'> {
  return { base_bytes: null, head_bytes: null, ...overrides };
}

describe('imageBlobPaths', () => {
  it('has no base path for an added file', () => {
    expect(imageBlobPaths('new.png', { type: 'added' }, image({ head_bytes: 100 }))).toEqual({
      basePath: null,
      headPath: 'new.png',
    });
  });

  it('has no head path for a deleted file', () => {
    expect(imageBlobPaths('old.png', { type: 'deleted' }, image({ base_bytes: 100 }))).toEqual({
      basePath: 'old.png',
      headPath: null,
    });
  });

  it('uses the OLD path for the base side and the NEW path for the head side of a rename', () => {
    const kind: ChangeKind = { type: 'renamed', from: 'old-name.png', similarity: 100 };
    expect(imageBlobPaths('new-name.png', kind, image({ base_bytes: 100, head_bytes: 200 }))).toEqual({
      basePath: 'old-name.png',
      headPath: 'new-name.png',
    });
  });

  it('uses the same path for both sides of a modification', () => {
    expect(imageBlobPaths('icon.png', { type: 'modified' }, image({ base_bytes: 100, head_bytes: 200 }))).toEqual({
      basePath: 'icon.png',
      headPath: 'icon.png',
    });
  });

  it('review fix n2: masks the base side of a rename to null when only the new path is an image (a.txt → a.png)', () => {
    const kind: ChangeKind = { type: 'renamed', from: 'a.txt', similarity: 60 };
    expect(imageBlobPaths('a.png', kind, image({ base_bytes: null, head_bytes: 4096 }))).toEqual({
      basePath: null,
      headPath: 'a.png',
    });
  });

  it('review fix n2: masks the head side to null when only the base path is an image', () => {
    const kind: ChangeKind = { type: 'renamed', from: 'a.png', similarity: 60 };
    expect(imageBlobPaths('a.txt', kind, image({ base_bytes: 4096, head_bytes: null }))).toEqual({
      basePath: 'a.png',
      headPath: null,
    });
  });
});

describe('isSingleSidedImage', () => {
  it('is true when either side is null', () => {
    expect(isSingleSidedImage(null, 'head.png')).toBe(true);
    expect(isSingleSidedImage('base.png', null)).toBe(true);
  });

  it('is false when both sides are present', () => {
    expect(isSingleSidedImage('base.png', 'head.png')).toBe(false);
  });
});
