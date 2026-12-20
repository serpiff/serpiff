import { describe, expect, it } from 'vitest';

import { charToUtf16, utf16ToChar } from './charIndex';

describe('charToUtf16', () => {
  it('is the identity for BMP text, Japanese included', () => {
    expect(charToUtf16('// 日本語のコメント foo()', 14)).toBe(14);
  });
  it('counts an astral character as one char and two UTF-16 units', () => {
    expect(charToUtf16('a😀b', 2)).toBe(3);
    expect(charToUtf16('a😀b', 99)).toBe(4);
  });
  it('clamps a negative index to 0', () => {
    expect(charToUtf16('a😀b', -3)).toBe(0);
  });
});

describe('utf16ToChar', () => {
  it('is the identity for BMP text, Japanese included', () => {
    expect(utf16ToChar('// 日本語のコメント foo()', 14)).toBe(14);
  });
  it('counts an astral character as one char', () => {
    expect(utf16ToChar('a😀b', 3)).toBe(2);
    expect(utf16ToChar('a😀b', 4)).toBe(3);
  });
  it('truncates an index in the middle of a surrogate pair', () => {
    expect(utf16ToChar('a😀b', 2)).toBe(1);
  });
  it('clamps out of range', () => {
    expect(utf16ToChar('a😀b', 99)).toBe(3);
    expect(utf16ToChar('a😀b', -1)).toBe(0);
    expect(utf16ToChar('', 5)).toBe(0);
  });
  it('round-trips char -> UTF-16 -> char', () => {
    const text = 'x😀日😀y';
    for (let c = 0; c <= 5; c++) expect(utf16ToChar(text, charToUtf16(text, c))).toBe(c);
  });
});
