import { describe, expect, it } from 'vitest';

import { isImplementationModifier, isMac, isPeekModifier, isUsagesModifier } from './platform';

const ev = (over: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over });

describe('isUsagesModifier (docs/design.md §12 「Option+クリックで根を指定する」)', () => {
  it('is Option (Alt) alone', () => {
    expect(isUsagesModifier(ev({ altKey: true }))).toBe(true);
  });

  it('is not Option with the peek modifier, Shift, or (on macOS) Ctrl, nor no Option at all', () => {
    expect(isUsagesModifier(ev({ altKey: true, metaKey: true }))).toBe(false);
    expect(isUsagesModifier(ev({ altKey: true, shiftKey: true }))).toBe(false);
    expect(isUsagesModifier(ev({ altKey: true, ctrlKey: true }))).toBe(false);
    expect(isUsagesModifier(ev({}))).toBe(false);
  });
});

describe('isImplementationModifier (docs/design.md §10 「実装へのピークとジャンプ」)', () => {
  it('is the peek modifier plus Option (Alt)', () => {
    expect(isImplementationModifier(ev({ metaKey: true, altKey: true }))).toBe(true);
    expect(isImplementationModifier(ev({ ctrlKey: true, altKey: true }))).toBe(!isMac);
  });

  it('is not Option alone, nor the peek modifier alone', () => {
    expect(isImplementationModifier(ev({ altKey: true }))).toBe(false);
    expect(isImplementationModifier(ev({ metaKey: true }))).toBe(false);
    expect(isPeekModifier(ev({ metaKey: true, altKey: true }))).toBe(true);
  });
});
