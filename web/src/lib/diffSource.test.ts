import { describe, expect, it } from 'vitest';

import { diffScopeOf, sameScope, scopeBlobRoute, scopeKeyPrefix, scopeRoute, snapshotFoldKey } from './diffSource';

const SNAP = { base: 'b'.repeat(40), tree: 'c'.repeat(40) };

// docs/design.md §28, §69
describe('diff scopes', () => {
  it('reads the snapshot first, then the commit, else the session\'s own', () => {
    expect(diffScopeOf({ commit: null, snapshot: SNAP })).toBe(SNAP);
    expect(diffScopeOf({ commit: 'abc', snapshot: null })).toBe('abc');
    expect(diffScopeOf({ commit: null, snapshot: null })).toBeNull();
  });

  it('names the routes under /api/sessions/{id}/', () => {
    expect(scopeRoute(null)).toBeNull();
    expect(scopeRoute('abc')).toBe('commits/abc');
    expect(scopeRoute(SNAP)).toBe(`worktree-changes/${SNAP.base}/${SNAP.tree}`);
    expect(scopeBlobRoute(null, 'base')).toBe('blob/base');
    expect(scopeBlobRoute('abc', 'base')).toBe('commits/abc/blob/parent');
    expect(scopeBlobRoute('abc', 'head')).toBe('commits/abc/blob/commit');
    expect(scopeBlobRoute(SNAP, 'base')).toBe(`worktree-changes/${SNAP.base}/${SNAP.tree}/blob/base`);
    expect(scopeBlobRoute(SNAP, 'head')).toBe(`worktree-changes/${SNAP.base}/${SNAP.tree}/blob/head`);
  });

  it('keys by the pair of SHAs, outside the session\'s prefix', () => {
    expect(scopeKeyPrefix(7, 'abc')).toEqual(['commit', 7, 'abc']);
    expect(scopeKeyPrefix(7, SNAP)).toEqual(['snapshot', 7, SNAP.base, SNAP.tree]);
  });

  it('compares scopes by content', () => {
    expect(sameScope(SNAP, { ...SNAP })).toBe(true);
    expect(sameScope(SNAP, { base: SNAP.base, tree: 'd'.repeat(40) })).toBe(false);
    expect(sameScope('abc', 'abc')).toBe(true);
    expect(sameScope('abc', SNAP)).toBe(false);
    expect(sameScope(null, undefined)).toBe(true);
  });

  it('keeps a snapshot\'s folds under its left side', () => {
    expect(snapshotFoldKey(7, SNAP)).toBe(`snapshot:7:${SNAP.base}`);
    expect(snapshotFoldKey(7, { ...SNAP, tree: 'd'.repeat(40) })).toBe(snapshotFoldKey(7, SNAP));
    expect(snapshotFoldKey(8, SNAP)).not.toBe(snapshotFoldKey(7, SNAP));
  });
});
