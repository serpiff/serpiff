import { describe, expect, it } from 'vitest';

import type { DeclRef } from '../api/types';
import { translator } from '../i18n';
import { peekHintText } from './peekHint';

describe('peekHintText (docs/design.md §9 / §10 「実装へのピークとジャンプ」)', () => {
  const target = { path: 'src/a.ts', key: 'k', name: 'a', kind: 'func', in_repo: true } as DeclRef;

  it('names the peek key and the Option key for implementations, per platform', () => {
    expect(peekHintText(target, translator('en'), true)).toBe('⌘+Click to peek (add ⌥ for implementations), ⌥+Click for usages');
    expect(peekHintText(target, translator('en'), false)).toBe('Ctrl+Click to peek (add Alt for implementations), Alt+Click for usages');
    expect(peekHintText(target, translator('ja'), true)).toBe('⌘+クリックでピーク（⌥も押すと実装）、⌥+クリックで使用箇所');
    expect(peekHintText(target, translator('ja'), false)).toBe('Ctrl+クリックでピーク（Altも押すと実装）、Alt+クリックで使用箇所');
  });

  it('is absent when nothing can be peeked', () => {
    expect(peekHintText(null, translator('en'), true)).toBeNull();
    expect(peekHintText({ ...target, in_repo: false }, translator('en'), true)).toBeNull();
  });
});
