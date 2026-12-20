import { describe, expect, it } from 'vitest';

import { LANG_LOADERS } from './highlightLangLoaders';
import { LANG_ALIASES, normalizeLang } from './useCodeTokens';
import { langIdsByPath } from './langByExtension';

describe('LANG_LOADERS', () => {
  it('has exactly the language ids langByExtension can return', () => {
    expect(Object.keys(LANG_LOADERS).sort()).toEqual([...langIdsByPath()].sort());
  });

  it('can load every grammar under the id it is registered as', async () => {
    for (const [id, load] of Object.entries(LANG_LOADERS)) {
      const mod = (await load()) as { default?: unknown };
      const registrations = [mod.default ?? mod].flat() as { name: string }[];
      expect(registrations.some((r) => r.name === id), id).toBe(true);
    }
  });

  it('has a loader for every LANG_ALIASES target', () => {
    for (const [alias, target] of Object.entries(LANG_ALIASES)) {
      expect(Object.hasOwn(LANG_LOADERS, target), `${alias} -> ${target}`).toBe(true);
    }
    expect(LANG_ALIASES.dockerfile).toBe('docker');
    expect(LANG_ALIASES.makefile).toBe('make');
    expect(LANG_ALIASES['go.mod']).toBe('gomod');
  });

  it('normalizeLang maps aliases and leaves Object.prototype names as strings', () => {
    expect(normalizeLang('dockerfile')).toBe('docker');
    expect(normalizeLang('rust')).toBe('rust');
    expect(normalizeLang(null)).toBeNull();
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(normalizeLang(name)).toBe(name);
    }
  });
});
