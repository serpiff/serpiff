import { describe, expect, it } from 'vitest';

import { cloneDestination, cloneName, commonCloneParent, lastLine } from './cloneRepo';

describe('cloneName', () => {
  it('reads the name of every accepted shape', () => {
    for (const url of [
      'noi/sibot',
      'https://github.com/noi/sibot',
      'https://github.com/noi/sibot.git',
      'https://github.com/noi/sibot/',
      'HTTPS://GitHub.com/noi/sibot',
      'git@github.com:noi/sibot.git',
      'ssh://git@github.com/noi/sibot.git',
      '  noi/sibot  ',
    ]) {
      expect(cloneName(url), url).toBe('sibot');
    }
  });

  it('reads nothing from another host or a malformed input', () => {
    for (const url of ['', 'sibot', 'https://gitlab.com/noi/sibot', 'git@gitlab.com:noi/sibot.git', 'a/b/c', 'noi/..', 'http://github.com/o/n', 'https://user@github.com/o/n', 'o/n//', 'https://github.com/o/n//', 'a b/c']) {
      expect(cloneName(url), url).toBeNull();
    }
  });
});

describe('clone helpers', () => {
  it('lastLine skips blank lines', () => {
    expect(lastLine('a\nb\n\n')).toBe('b');
    expect(lastLine('only')).toBe('only');
  });
  it('cloneDestination drops a trailing slash of the parent', () => {
    expect(cloneDestination('/a/b/', 'x')).toBe('/a/b/x');
  });
  it('commonCloneParent picks the most common folder, empty for none', () => {
    expect(commonCloneParent([])).toBe('');
    expect(commonCloneParent([{ path: '/a/x' }, { path: '/b/y' }, { path: '/b/z' }])).toBe('/b');
  });
});
