// The web dictionary (docs/design.md §44 "辞書"): both languages use the same
// `{name}` placeholders in every key, and `translate` fills them in.

import { describe, expect, it } from 'vitest';

import { en } from './en';
import { translate } from './index';
import { ja } from './ja';

const placeholders = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

describe('dictionary', () => {
  it('has the same keys in en and ja', () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });

  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    it(`${key}: en and ja use the same placeholders`, () => {
      expect(placeholders(ja[key])).toEqual(placeholders(en[key]));
    });
  }
});

describe('translate', () => {
  it('returns each language as written', () => {
    expect(translate('en', 'settings.language')).toBe('Language');
    expect(translate('ja', 'settings.language')).toBe('言語');
  });

  it('takes an unknown language as en', () => {
    expect(translate('fr', 'settings.language')).toBe('Language');
  });

  it('replaces {name} placeholders, every occurrence', () => {
    const dict = en as Record<string, string>;
    const saved = dict['settings.language'];
    try {
      dict['settings.language'] = '{name} / {name} / {n}';
      expect(translate('en', 'settings.language', { name: 'a', n: 2 })).toBe('a / a / 2');
      expect(translate('en', 'settings.language', { name: 'a' })).toBe('a / a / {n}');
    } finally {
      dict['settings.language'] = saved;
    }
  });
});
