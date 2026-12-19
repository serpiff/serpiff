import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import {
  fileLabel,
  hasPatterns,
  invalidPatternText,
  isInvalidPattern,
  applyButtonLabel,
  applyButtonTitle,
  markedToastText,
  matchesText,
  patternLines,
  patternsSummary,
  statusLetter,
} from './viewedPatterns';
import { translator } from '../i18n';

const t = translator('en');

describe('patternLines / patternsSummary', () => {
  it('drops blank lines and # comments and trims', () => {
    expect(patternLines('# c\n*_test.go\n\n  *.snap  \n#x\n')).toEqual(['*_test.go', '*.snap']);
    expect(patternsSummary('# c\n*_test.go\n\n*.snap\n', t)).toBe('Patterns: *_test.go, *.snap');
  });
  it('keeps an escaped # and negations', () => {
    expect(patternLines('\\#file\n!keep.go')).toEqual(['\\#file', '!keep.go']);
  });
  it('says none for an empty text', () => {
    expect(patternsSummary('', t)).toBe('Patterns: none');
    expect(hasPatterns('  \n# only a comment')).toBe(false);
    expect(hasPatterns('a')).toBe(true);
  });
});

describe('counts', () => {
  it('uses the plural noun for every count (§7)', () => {
    expect(matchesText(1, t)).toBe('Matches 1 files in this session');
    expect(matchesText(0, t)).toBe('Matches 0 files in this session');
    expect(markedToastText(1, t)).toBe('Marked 1 files viewed by pattern');
    expect(markedToastText(12, t)).toBe('Marked 12 files viewed by pattern');
    expect(applyButtonLabel(1, t)).toBe('Apply 1');
    expect(applyButtonTitle(1, t)).toBe('Mark 1 files viewed');
    expect(applyButtonTitle(2, t)).toBe('Mark 2 files viewed');
  });
});

describe('files', () => {
  it('letters and labels', () => {
    expect(statusLetter({ type: 'added' })).toBe('A');
    expect(statusLetter({ type: 'modified' })).toBe('M');
    expect(statusLetter({ type: 'deleted' })).toBe('D');
    expect(statusLetter({ type: 'renamed', from: 'a', similarity: 80 })).toBe('R');
    expect(fileLabel('b', { type: 'renamed', from: 'a', similarity: 80 })).toBe('a → b');
    expect(fileLabel('b', { type: 'added' })).toBe('b');
  });
});

describe('refused patterns', () => {
  it('names the line when the server did', () => {
    const err = new ApiError(400, 'bad', undefined, undefined, undefined, undefined, 'invalid_pattern', undefined, undefined, 2);
    expect(isInvalidPattern(err)).toBe(true);
    expect(invalidPatternText(err, t)).toBe('Line 2: bad');
    const noLine = new ApiError(400, 'bad', undefined, undefined, undefined, undefined, 'invalid_pattern');
    expect(invalidPatternText(noLine, t)).toBe('bad');
    expect(isInvalidPattern(new ApiError(400, 'x'))).toBe(false);
  });
});
