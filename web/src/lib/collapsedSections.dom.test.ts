// @vitest-environment happy-dom
//
// The Develop list's folded sections (Issue #1549, docs/design.md §59 「区画ごとに畳む」): the key, the best-effort load and persist.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEVELOP_COLLAPSED_SECTIONS_KEY, loadCollapsedSections, persistCollapsedSections, withSectionCollapsed } from './collapsedSections';

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('collapsedSections', () => {
  it('uses its own key', () => {
    expect(DEVELOP_COLLAPSED_SECTIONS_KEY).toBe('serpiff-develop-collapsed-sections');
  });

  it('reads nothing folded without a key, from malformed JSON or a non-array', () => {
    expect(loadCollapsedSections().size).toBe(0);
    localStorage.setItem(DEVELOP_COLLAPSED_SECTIONS_KEY, '{oops');
    expect(loadCollapsedSections().size).toBe(0);
    localStorage.setItem(DEVELOP_COLLAPSED_SECTIONS_KEY, '{"a":1}');
    expect(loadCollapsedSections().size).toBe(0);
  });

  it('keeps only the known section names of a stored array', () => {
    localStorage.setItem(DEVELOP_COLLAPSED_SECTIONS_KEY, JSON.stringify(['chats', 'nope', 3, 'worktrees', null]));
    expect([...loadCollapsedSections()]).toEqual(['chats', 'worktrees']);
  });

  it('round-trips', () => {
    persistCollapsedSections(DEVELOP_COLLAPSED_SECTIONS_KEY, new Set(['bots', 'chats']));
    expect([...loadCollapsedSections()]).toEqual(['bots', 'chats']);
  });

  it('never throws when localStorage fails', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadCollapsedSections().size).toBe(0);
    expect(() => persistCollapsedSections(DEVELOP_COLLAPSED_SECTIONS_KEY, new Set(['bots']))).not.toThrow();
  });

  it('withSectionCollapsed returns prev itself when nothing changes', () => {
    const prev = new Set(['bots'] as const);
    expect(withSectionCollapsed(prev, 'bots', true)).toBe(prev);
    expect(withSectionCollapsed(prev, 'chats', false)).toBe(prev);
    expect([...withSectionCollapsed(prev, 'chats', true)]).toEqual(['bots', 'chats']);
    expect([...withSectionCollapsed(prev, 'bots', false)]).toEqual([]);
  });
});
