import { describe, expect, it } from 'vitest';

import { edgePath, graphWidth, layoutCommitGraph, laneX, rowY, stubPath } from './commitGraph';
import { resolveSelectedCommit, stepCommit } from './commitSelection';

const c = (sha: string, ...parents: string[]) => ({ sha, parents });

describe('layoutCommitGraph', () => {
  it('keeps a straight history in lane 0, accent, down to the merge-base', () => {
    const g = layoutCommitGraph([c('c3', 'c2'), c('c2', 'c1'), c('c1', 'base')], 'base');
    expect(g.nodes.map((n) => [n.sha, n.lane, n.color])).toEqual([
      ['c3', 0, 'accent'],
      ['c2', 0, 'accent'],
      ['c1', 0, 'accent'],
      ['base', 0, 'faint'],
    ]);
    expect(g.nodes[3]!.isBase).toBe(true);
    expect(g.edges.map((e) => [e.fromRow, e.toRow, e.viaLane, e.toLane, e.color])).toEqual([
      [0, 1, 0, 0, 'accent'],
      [1, 2, 0, 0, 'accent'],
      [2, 3, 0, 0, 'accent'],
    ]);
    expect(g.stubs).toEqual([]);
    expect(g.laneCount).toBe(1);
  });

  it('puts the second parent of a merge in the leftmost free lane and joins back at the fork', () => {
    // m merges side (second parent) into the trunk; both start from f.
    const g = layoutCommitGraph([c('m', 'a', 's'), c('a', 'f'), c('s', 'f'), c('f', 'base')], 'base');
    const lane = (sha: string) => g.nodes.find((n) => n.sha === sha)!.lane;
    expect(lane('m')).toBe(0);
    expect(lane('a')).toBe(0);
    expect(lane('s')).toBe(1);
    expect(lane('f')).toBe(0);
    expect(g.nodes.find((n) => n.sha === 'm')!.merge).toBe(true);
    expect(g.nodes.find((n) => n.sha === 's')!.color).toBe('peek-0');
    const toS = g.edges.find((e) => e.fromRow === 0 && e.toRow === 2)!;
    expect(toS).toMatchObject({ fromLane: 0, viaLane: 1, toLane: 1, color: 'peek-0' });
    // s's first parent f: runs down lane 1 and merges left into lane 0 at f.
    const sToF = g.edges.find((e) => e.fromRow === 2 && e.toRow === 3)!;
    expect(sToF).toMatchObject({ fromLane: 1, viaLane: 1, toLane: 0, color: 'peek-0' });
    expect(g.laneCount).toBe(2);
  });

  it('rotates the branch colours peek-0 to peek-3 and wraps', () => {
    // Five merges each pulling in one more side commit.
    const commits = [
      c('m5', 'm4', 's5'),
      c('m4', 'm3', 's4'),
      c('m3', 'm2', 's3'),
      c('m2', 'm1', 's2'),
      c('m1', 'base', 's1'),
      c('s5', 'base'),
      c('s4', 'base'),
      c('s3', 'base'),
      c('s2', 'base'),
      c('s1', 'base'),
    ];
    const g = layoutCommitGraph(commits, 'base');
    const colorOf = (sha: string) => g.nodes.find((n) => n.sha === sha)!.color;
    expect(['s5', 's4', 's3', 's2', 's1'].map(colorOf)).toEqual(['peek-0', 'peek-1', 'peek-2', 'peek-3', 'peek-0']);
  });

  it('ends a parent outside the range as a dashed stub and flags the row', () => {
    // m merged base's newer commit `outside` (not the merge-base).
    const g = layoutCommitGraph([c('m', 'a', 'outside'), c('a', 'base')], 'base');
    const m = g.nodes[0]!;
    expect(m.hasOutOfRangeParent).toBe(true);
    expect(g.stubs).toEqual([{ row: 0, fromLane: 0, toLane: 1 }]);
    expect(g.nodes[1]!.hasOutOfRangeParent).toBe(false);
    expect(g.laneCount).toBe(2);
  });

  it('stubs a first parent in the same lane and frees it', () => {
    const g = layoutCommitGraph([c('a', 'gone')], 'base');
    expect(g.stubs).toEqual([{ row: 0, fromLane: 0, toLane: 0 }]);
    expect(g.edges).toEqual([]);
    expect(g.nodes.map((n) => n.sha)).toEqual(['a', 'base']);
  });

  it('is just the merge-base for an empty range', () => {
    const g = layoutCommitGraph([], 'base');
    expect(g.nodes).toHaveLength(1);
    expect(g.nodes[0]).toMatchObject({ isBase: true, lane: 0 });
  });

  it('reuses a lane once its branch has joined', () => {
    // Two sequential side branches reuse lane 1.
    const g = layoutCommitGraph(
      [c('m2', 'm1', 's2'), c('s2', 'm1'), c('m1', 'f', 's1'), c('s1', 'f'), c('f', 'base')],
      'base',
    );
    const lane = (sha: string) => g.nodes.find((n) => n.sha === sha)!.lane;
    expect(lane('s2')).toBe(1);
    expect(lane('s1')).toBe(1);
    expect(g.laneCount).toBe(2);
  });

  it('puts a second parent that is already waited for onto that lane', () => {
    // x and y both merge `p` as their second parent: one lane serves both.
    const g = layoutCommitGraph([c('x', 'y', 'p'), c('y', 'q', 'p'), c('q', 'p'), c('p', 'base')], 'base');
    const pRow = g.nodes.find((n) => n.sha === 'p')!.row;
    const toP = g.edges.filter((e) => e.toRow === pRow && e.fromRow < 2);
    expect(toP.map((e) => [e.fromRow, e.viaLane])).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(g.laneCount).toBe(2);
    expect(g.nodes.find((n) => n.sha === 'p')!.lane).toBe(0);
  });

  it('reserves the lane of a stub so a later parent of an octopus does not share it', () => {
    // parents: in range, outside, in range.
    const g = layoutCommitGraph([c('o', 'a', 'gone', 'b'), c('a', 'base'), c('b', 'base')], 'base');
    const stub = g.stubs[0]!;
    const toB = g.edges.find((e) => e.fromRow === 0 && e.toRow === 2)!;
    expect(stub.row).toBe(0);
    expect(toB.viaLane).not.toBe(stub.toLane);
    expect(g.laneCount).toBe(3);
  });

  it('gives every parent of an octopus its own lane', () => {
    const g = layoutCommitGraph([c('o', 'a', 'b', 'd'), c('a', 'base'), c('b', 'base'), c('d', 'base')], 'base');
    expect(g.nodes.slice(1, 4).map((n) => n.lane)).toEqual([0, 1, 2]);
    expect(g.nodes[0]!.merge).toBe(true);
  });

  it('joins three or more branches into one parent at the fork', () => {
    const g = layoutCommitGraph(
      [c('m', 'a', 's1', 's2'), c('a', 'f'), c('s1', 'f'), c('s2', 'f'), c('f', 'base')],
      'base',
    );
    const f = g.nodes.find((n) => n.sha === 'f')!;
    expect(f.lane).toBe(0);
    const into = g.edges.filter((e) => e.toRow === f.row);
    expect(into).toHaveLength(3);
    expect(into.every((e) => e.toLane === 0)).toBe(true);
    expect(new Set(into.map((e) => e.viaLane))).toEqual(new Set([0, 1, 2]));
  });

  it('does not carry the lanes of a stub over to the next row', () => {
    const g = layoutCommitGraph([c('h', 'gone')], 'base');
    expect(g.nodes.map((n) => n.lane)).toEqual([0, 0]);
    expect(g.laneCount).toBe(1);
  });
});

describe('geometry', () => {
  it('uses the agreed dimensions', () => {
    expect(rowY(0)).toBe(20);
    expect(rowY(2)).toBe(100);
    expect(laneX(0)).toBe(14);
    expect(laneX(2)).toBe(42);
    expect(graphWidth(1)).toBe(28);
  });

  it('draws a straight edge as a line and a branch-off as a curve out of the child', () => {
    expect(edgePath({ fromRow: 0, toRow: 1, fromLane: 0, viaLane: 0, toLane: 0, color: 'accent' })).toBe('M 14 20 L 14 60');
    const branch = edgePath({ fromRow: 0, toRow: 2, fromLane: 0, viaLane: 1, toLane: 1, color: 'peek-0' });
    expect(branch.startsWith('M 14 20 C 14 30, 28 30, 28 40')).toBe(true);
    expect(branch.endsWith('L 28 100')).toBe(true);
  });

  it('merges back with a curve just before the parent', () => {
    const merge = edgePath({ fromRow: 1, toRow: 3, fromLane: 1, viaLane: 1, toLane: 0, color: 'peek-0' });
    expect(merge).toBe('M 28 60 L 28 120 C 28 130, 14 130, 14 140');
  });

  it('draws a stub short', () => {
    expect(stubPath({ row: 0, fromLane: 0, toLane: 0 })).toBe('M 14 20 L 14 38');
    expect(stubPath({ row: 0, fromLane: 0, toLane: 1 })).toContain('C');
  });
});

describe('commit selection', () => {
  const commits = [{ sha: 'a' }, { sha: 'b' }, { sha: 'c' }];
  it('keeps a selected commit that is still listed, else the newest', () => {
    expect(resolveSelectedCommit(commits, 'b')).toBe('b');
    expect(resolveSelectedCommit(commits, 'gone')).toBe('a');
    expect(resolveSelectedCommit(commits, null)).toBe('a');
    expect(resolveSelectedCommit([], 'b')).toBeNull();
  });
  it('steps older and newer and clamps at the ends', () => {
    expect(stepCommit(commits, 'b', 'older')).toBe('c');
    expect(stepCommit(commits, 'c', 'older')).toBe('c');
    expect(stepCommit(commits, 'b', 'newer')).toBe('a');
    expect(stepCommit(commits, 'a', 'newer')).toBe('a');
    expect(stepCommit(commits, 'x', 'older')).toBe('a');
    expect(stepCommit([], 'x', 'older')).toBeNull();
  });
});
