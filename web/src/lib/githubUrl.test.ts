import { describe, expect, it } from 'vitest';

import { githubBlobUrl, githubTreeUrl, pullRequestUrl } from './githubUrl';

describe('pullRequestUrl', () => {
  it('builds the PR page URL from owner/name/number', () => {
    expect(pullRequestUrl({ owner: 'noi', name: 'serpiff' }, 72)).toBe(
      'https://github.com/noi/serpiff/pull/72',
    );
  });

  it('accepts any object with an owner and a name (e.g. a full RepoRecord)', () => {
    const repo = { owner: 'noi', name: 'serpiff-examples', id: 1, path: '/x' };
    expect(pullRequestUrl(repo, 1)).toBe('https://github.com/noi/serpiff-examples/pull/1');
  });
});

describe('githubBlobUrl', () => {
  const repo = { owner: 'noi', name: 'serpiff' };

  it('builds the blob page URL from owner/name/sha/path', () => {
    expect(githubBlobUrl(repo, 'abc123', 'docs/images/a.png')).toBe(
      'https://github.com/noi/serpiff/blob/abc123/docs/images/a.png',
    );
  });

  it('percent-encodes each path segment but keeps / as a separator', () => {
    expect(githubBlobUrl(repo, 'abc123', 'docs/issue#108.png')).toBe(
      'https://github.com/noi/serpiff/blob/abc123/docs/issue%23108.png',
    );
    expect(githubBlobUrl(repo, 'abc123', 'a b/c d.png')).toBe(
      'https://github.com/noi/serpiff/blob/abc123/a%20b/c%20d.png',
    );
  });
});

describe('githubTreeUrl', () => {
  const repo = { owner: 'noi', name: 'serpiff' };

  it('builds the tree page URL from owner/name/sha/path', () => {
    expect(githubTreeUrl(repo, 'abc123', 'docs')).toBe(
      'https://github.com/noi/serpiff/tree/abc123/docs',
    );
  });

  it('omits the trailing path segment for the repo root', () => {
    expect(githubTreeUrl(repo, 'abc123', '')).toBe(
      'https://github.com/noi/serpiff/tree/abc123',
    );
  });

  it('percent-encodes each path segment but keeps / as a separator', () => {
    expect(githubTreeUrl(repo, 'abc123', 'docs/a b')).toBe(
      'https://github.com/noi/serpiff/tree/abc123/docs/a%20b',
    );
  });
});
