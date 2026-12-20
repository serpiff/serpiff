import { describe, expect, it } from 'vitest';

import { isHiddenByViewed, isTargetHidden } from './hideViewed';

describe('isHiddenByViewed', () => {
  it('hides a viewed item that has not changed since', () => {
    expect(isHiddenByViewed({ viewed: true, changed_since_viewed: false }, true)).toBe(true);
  });

  it('keeps a viewed item visible when it changed since being viewed', () => {
    expect(isHiddenByViewed({ viewed: true, changed_since_viewed: true }, true)).toBe(false);
  });

  it('keeps an unviewed item visible regardless of changed_since_viewed', () => {
    expect(isHiddenByViewed({ viewed: false, changed_since_viewed: false }, true)).toBe(false);
    expect(isHiddenByViewed({ viewed: false, changed_since_viewed: true }, true)).toBe(false);
  });

  it('hides nothing at all while the toggle is off, viewed or not', () => {
    expect(isHiddenByViewed({ viewed: true, changed_since_viewed: false }, false)).toBe(false);
    expect(isHiddenByViewed({ viewed: false, changed_since_viewed: false }, false)).toBe(false);
    expect(isHiddenByViewed({ viewed: true, changed_since_viewed: true }, false)).toBe(false);
  });

  it('never hides an `unchanged` declaration, even when viewed and the toggle is on', () => {
    // The server marks every declaration `viewed` (unchanged ones
    // included) as a side effect of ticking the file's own checkbox; an
    // `unchanged` unit's rows are ordinary hunk context, not something of
    // its own to hide (see the function's own doc comment — this is the
    // exact bug an earlier version of the callers had).
    expect(isHiddenByViewed({ viewed: true, changed_since_viewed: false, status: 'unchanged' }, true)).toBe(
      false,
    );
  });

  it('an `unchanged` declaration stays not-hidden even without viewed/changed set at all', () => {
    expect(isHiddenByViewed({ viewed: false, changed_since_viewed: false, status: 'unchanged' }, true)).toBe(
      false,
    );
  });

  it('a FileEntry (no `status` field at all) is unaffected by the unchanged guard', () => {
    expect(isHiddenByViewed({ viewed: true, changed_since_viewed: false }, true)).toBe(true);
  });
});

describe('isTargetHidden', () => {
  const visibleFile = { viewed: false, changed_since_viewed: false };
  const hiddenFile = { viewed: true, changed_since_viewed: false };

  it('is hidden when the file itself is hidden, with no decl at all', () => {
    expect(isTargetHidden(hiddenFile, undefined, true)).toBe(true);
  });

  it('is not hidden when the file is visible and there is no decl to check', () => {
    expect(isTargetHidden(visibleFile, undefined, true)).toBe(false);
  });

  it('is hidden when the file is visible but the named decl is hidden', () => {
    const decl = { viewed: true, changed_since_viewed: false, status: 'modified' as const };
    expect(isTargetHidden(visibleFile, decl, true)).toBe(true);
  });

  it('is hidden when the file itself is hidden even though the decl is not', () => {
    const decl = { viewed: false, changed_since_viewed: false, status: 'modified' as const };
    expect(isTargetHidden(hiddenFile, decl, true)).toBe(true);
  });

  it('is not hidden when neither the file nor the decl is hidden', () => {
    const decl = { viewed: false, changed_since_viewed: false, status: 'modified' as const };
    expect(isTargetHidden(visibleFile, decl, true)).toBe(false);
  });

  it('a stale decl key (undefined entry) falls back to just the file', () => {
    expect(isTargetHidden(hiddenFile, undefined, true)).toBe(true);
    expect(isTargetHidden(visibleFile, undefined, true)).toBe(false);
  });

  it('hides nothing at all while the toggle is off', () => {
    const decl = { viewed: true, changed_since_viewed: false, status: 'modified' as const };
    expect(isTargetHidden(hiddenFile, decl, false)).toBe(false);
  });
});
