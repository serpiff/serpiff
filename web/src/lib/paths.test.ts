import { describe, expect, it } from 'vitest';

import { encodePathSegments, isStoryFilePath, isSvgPath, lastSegments } from './paths';

describe('encodePathSegments', () => {
  it('keeps slashes as separators', () => {
    expect(encodePathSegments('src/main.rs')).toBe('src/main.rs');
  });

  it('percent-encodes special characters within a segment', () => {
    expect(encodePathSegments('new name — 日本語.txt')).toBe(
      encodeURIComponent('new name — 日本語.txt'),
    );
  });

  it('encodes each segment independently, not the joined string', () => {
    expect(encodePathSegments('a b/c#d')).toBe('a%20b/c%23d');
  });

  it('handles a single-segment path', () => {
    expect(encodePathSegments('a.txt')).toBe('a.txt');
  });
});

describe('lastSegments', () => {
  it('keeps the last n segments', () => {
    expect(lastSegments('internal/probe/uses.go', 2)).toBe('probe/uses.go');
  });

  it('returns the whole path unchanged when it has fewer segments than n', () => {
    expect(lastSegments('uses.go', 2)).toBe('uses.go');
    expect(lastSegments('probe/uses.go', 2)).toBe('probe/uses.go');
  });

  it('returns the whole path when n is more segments than it has', () => {
    expect(lastSegments('a/b/c.go', 10)).toBe('a/b/c.go');
  });

  it('returns an empty string for n = 0, regardless of path', () => {
    expect(lastSegments('a/b/c.go', 0)).toBe('');
    expect(lastSegments('a.go', 0)).toBe('');
  });
});

describe('isSvgPath', () => {
  it('matches a plain .svg path', () => {
    expect(isSvgPath('docs/logo/serpiff-mark.svg')).toBe(true);
  });

  it('is case-insensitive, unlike isMarkdownPath', () => {
    expect(isSvgPath('ICON.SVG')).toBe(true);
    expect(isSvgPath('Icon.Svg')).toBe(true);
  });

  it('rejects a non-SVG path, including another image extension', () => {
    expect(isSvgPath('docs/images/snake-mark.png')).toBe(false);
    expect(isSvgPath('src/svg.rs')).toBe(false);
  });
});

describe('isStoryFilePath', () => {
  it('matches CSF story files across every recognized extension', () => {
    for (const ext of ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts']) {
      expect(isStoryFilePath(`src/Button.stories.${ext}`)).toBe(true);
    }
  });

  it('matches a nested path', () => {
    expect(isStoryFilePath('packages/ui/src/components/Button.stories.tsx')).toBe(true);
  });

  it('rejects a non-story file', () => {
    expect(isStoryFilePath('src/Button.tsx')).toBe(false);
    expect(isStoryFilePath('src/Button.test.tsx')).toBe(false);
  });

  it('rejects .mdx story files (out of scope)', () => {
    expect(isStoryFilePath('src/Button.stories.mdx')).toBe(false);
  });

  it('rejects an unrecognized extension', () => {
    expect(isStoryFilePath('src/Button.stories.vue')).toBe(false);
  });

  it('is case-sensitive, unlike isSvgPath', () => {
    expect(isStoryFilePath('src/Button.Stories.tsx')).toBe(false);
  });

  it('rejects a file with no extension at all', () => {
    expect(isStoryFilePath('src/Makefile')).toBe(false);
  });

  it('requires ".stories" specifically, not just any dot-separated segment', () => {
    expect(isStoryFilePath('src/story.tsx')).toBe(false);
  });
});
