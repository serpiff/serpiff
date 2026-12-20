import { describe, expect, it } from 'vitest';

import type { RowKind } from '../api/types';
import { renderedUnitMark, splitSign, unifiedSign } from './diffSigns';

describe('splitSign', () => {
  const cases: Array<[RowKind, 'left' | 'right', boolean, string]> = [
    ['removed', 'left', true, '-'],
    ['removed', 'right', false, ''],
    ['added', 'right', true, '+'],
    ['added', 'left', false, ''],
    ['modified', 'left', true, '-'],
    ['modified', 'right', true, '+'],
    ['context', 'left', true, ''],
    ['context', 'right', true, ''],
    ['whitespace', 'left', true, ''],
    ['whitespace', 'right', true, ''],
  ];
  it.each(cases)('%s %s (line: %s) -> %j', (kind, side, hasLine, want) => {
    expect(splitSign(kind, side, hasLine)).toBe(want);
  });

  it('is blank on a side with no line, whatever the kind', () => {
    expect(splitSign('modified', 'left', false)).toBe('');
    expect(splitSign('modified', 'right', false)).toBe('');
    expect(splitSign('removed', 'left', false)).toBe('');
  });
});

describe('unifiedSign', () => {
  it('maps each Unified line', () => {
    expect(unifiedSign('left')).toBe('-');
    expect(unifiedSign('right')).toBe('+');
    expect(unifiedSign('both')).toBe('');
  });
});

describe('renderedUnitMark', () => {
  const unit = (over: Partial<{ changed: boolean; paired: boolean; plainHead: boolean }> = {}) => ({
    changed: false,
    paired: false,
    plainHead: false,
    ...over,
  });

  it('tints and marks a changed base unit - and a changed head unit +', () => {
    expect(renderedUnitMark('left', unit({ changed: true }))).toEqual({ tint: true, paired: false, sign: '-' });
    expect(renderedUnitMark('right', unit({ changed: true }))).toEqual({ tint: true, paired: false, sign: '+' });
  });

  it('marks a word-by-word pair on both sides, untinted', () => {
    expect(renderedUnitMark('left', unit({ changed: true, paired: true }))).toEqual({ tint: false, paired: true, sign: '-' });
    expect(renderedUnitMark('right', unit({ changed: true, paired: true }))).toEqual({ tint: false, paired: true, sign: '+' });
  });

  it('leaves an unchanged unit blank', () => {
    expect(renderedUnitMark('left', unit())).toEqual({ tint: false, paired: false, sign: '' });
    expect(renderedUnitMark('right', unit())).toEqual({ tint: false, paired: false, sign: '' });
  });

  it('leaves a merged list item whose number alone changed (drawn untinted) blank', () => {
    expect(renderedUnitMark('right', unit({ changed: true, plainHead: true }))).toEqual({ tint: false, paired: false, sign: '' });
  });
});
