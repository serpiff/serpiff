import { describe, expect, it } from 'vitest';

import { SHORTCUTS } from './shortcuts';

describe('SHORTCUTS', () => {
  it('has no key repeated within the same scope', () => {
    const seenByScope = new Map<string, Set<string>>();
    for (const { keys, scope } of SHORTCUTS) {
      const seen = seenByScope.get(scope) ?? new Set<string>();
      seenByScope.set(scope, seen);
      for (const key of keys) {
        expect(seen.has(key), `duplicate key ${JSON.stringify(key)} in scope ${scope}`).toBe(false);
        seen.add(key);
      }
    }
  });

  it('gives every entry at least one key and a non-empty description', () => {
    for (const { keys, description } of SHORTCUTS) {
      expect(keys.length).toBeGreaterThan(0);
      expect(description.trim().length).toBeGreaterThan(0);
    }
  });

  it('lists the M2 declaration-UI shortcuts (n/p/v), each in the global scope', () => {
    const byFirstKey = new Map(SHORTCUTS.filter((s) => s.scope === 'global').map((s) => [s.keys[0], s]));
    for (const key of ['n', 'v']) {
      expect(byFirstKey.get(key)?.scope, `missing/misscoped shortcut for ${JSON.stringify(key)}`).toBe('global');
    }
  });

  // docs/design.md §69 「キー」
  it('lists the keys that work while the Develop changes show, and none of the review keys', () => {
    const keys = SHORTCUTS.filter((s) => s.scope === 'develop changes').flatMap((s) => s.keys);
    expect(keys).toEqual(expect.arrayContaining(['j', 'k', 'n', 'p', '[', ']', 'u', 'b']));
    for (const key of ['v', 's', 'h', 'c', 'r', 'g']) expect(keys).not.toContain(key);
  });

  // docs/design.md §82 「入力欄での操作」
  it('lists the voice input key for the chat box', () => {
    const entry = SHORTCUTS.find((s) => s.scope === 'chat input');
    expect(entry?.description).toBe('help.shortcut.voiceInput');
    expect(entry?.keys[0]).toMatch(/Space$/);
  });

  // docs/design.md §110
  it('lists Up / Down for going back through earlier input in the chat box', () => {
    const entry = SHORTCUTS.find((s) => s.scope === 'chat input' && s.description === 'help.shortcut.chatHistory');
    expect(entry?.keys).toEqual(['↑', '↓']);
  });
});
