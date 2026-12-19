import { describe, expect, it } from 'vitest';

import type { RepoRecord } from '../api/types';
import { buildRepoLabels, repoLabelText } from './repoLabels';

function repo(id: number, owner: string, name: string, display_path: string): RepoRecord {
  return { id, owner, name, display_path } as RepoRecord;
}

function suffixes(repos: RepoRecord[]) {
  const labels = buildRepoLabels(repos);
  return repos.map((r) => labels.get(r.id)!.suffix);
}

describe('buildRepoLabels', () => {
  it('has no suffix when the paths are empty (a phone\'s list carries none)', () => {
    expect(suffixes([repo(1, 'o', 'r', ''), repo(2, 'o', 'r', '')])).toEqual([null, null]);
  });

  it('adds nothing when no owner/name repeats', () => {
    const labels = buildRepoLabels([repo(1, 'noi', 'a', '~/x/a'), repo(2, 'noi', 'b', '~/x/b')]);
    expect(labels.get(1)).toEqual({ name: 'noi/a', suffix: null, title: '~/x/a' });
    expect(labels.get(2)!.suffix).toBeNull();
  });

  it('uses the last segment for two clones when it differs', () => {
    expect(suffixes([repo(1, 'noi', 's', '~/dev/repo/serpiff'), repo(2, 'noi', 's', '~/dev/other/s2')])).toEqual([
      'serpiff',
      's2',
    ]);
  });

  it('extends to the parent when the last segments match', () => {
    expect(suffixes([repo(1, 'noi', 's', '~/dev/repo/serpiff'), repo(2, 'noi', 's', '~/dev/work/serpiff')])).toEqual([
      'repo/serpiff',
      'work/serpiff',
    ]);
  });

  it('resolves three clones where one segment is not enough', () => {
    expect(
      suffixes([
        repo(1, 'noi', 's', '~/a/x/s'),
        repo(2, 'noi', 's', '~/b/x/s'),
        repo(3, 'noi', 's', '~/c/s'),
      ]),
    ).toEqual(['a/x/s', 'b/x/s', 'c/s']);
  });

  it('treats owner/name case-insensitively', () => {
    expect(suffixes([repo(1, 'Noi', 'Serpiff', '~/a/serpiff'), repo(2, 'noi', 'serpiff', '~/b/serpiff')])).toEqual([
      'a/serpiff',
      'b/serpiff',
    ]);
  });

  it('adds nothing to a fork with a different owner', () => {
    expect(suffixes([repo(1, 'noi', 's', '~/a/s'), repo(2, 'fork', 's', '~/b/s')])).toEqual([null, null]);
  });

  it('uses the whole path for the side that runs out of segments', () => {
    expect(suffixes([repo(1, 'noi', 'x', '~/a/x'), repo(2, 'noi', 'x', '~/b/a/x')])).toEqual(['~/a/x', 'b/a/x']);
  });

  it('handles absolute paths, including a leading empty segment', () => {
    expect(suffixes([repo(1, 'noi', 'x', '/a/x'), repo(2, 'noi', 'x', '/b/x')])).toEqual(['a/x', 'b/x']);
    expect(suffixes([repo(1, 'noi', 'x', '/x'), repo(2, 'noi', 'x', '~/x')])).toEqual(['/x', '~/x']);
  });

  it('keeps the whole display_path as the title', () => {
    const labels = buildRepoLabels([repo(1, 'noi', 'x', '~/a/x'), repo(2, 'noi', 'x', '~/b/x')]);
    expect(labels.get(1)!.title).toBe('~/a/x');
  });
});

describe('repoLabelText', () => {
  it('joins with a middle dot only when there is a suffix', () => {
    expect(repoLabelText({ name: 'noi/s', suffix: null })).toBe('noi/s');
    expect(repoLabelText({ name: 'noi/s', suffix: 'repo/s' })).toBe('noi/s · repo/s');
  });
});
