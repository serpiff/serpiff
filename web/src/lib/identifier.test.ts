import { describe, expect, it } from 'vitest';

import { identifierAt } from './identifier';

describe('identifierAt', () => {
  it('finds an identifier from a position inside it', () => {
    expect(identifierAt('foo := bar()', 0)).toEqual({ start: 0, end: 3, charStart: 0, charEnd: 3, text: 'foo' });
    expect(identifierAt('foo := bar()', 1)).toEqual({ start: 0, end: 3, charStart: 0, charEnd: 3, text: 'foo' });
    expect(identifierAt('foo := bar()', 8)).toEqual({ start: 7, end: 10, charStart: 7, charEnd: 10, text: 'bar' });
  });

  it('finds the identifier at its own first character', () => {
    expect(identifierAt('return value', 7)).toEqual({ start: 7, end: 12, charStart: 7, charEnd: 12, text: 'value' });
  });

  it('finds the identifier at its own last character', () => {
    // Index 4 is 'e', the last character of "value" (indices 0..4).
    expect(identifierAt('value', 4)).toEqual({ start: 0, end: 5, charStart: 0, charEnd: 5, text: 'value' });
  });

  it('resolves a caret GAP just past the end of an identifier to that identifier', () => {
    // Index 5 is one past "value" (indices 0..4) — a caretRangeFromPoint
    // result landing exactly on the boundary after the last character.
    expect(identifierAt('value', 5)).toEqual({ start: 0, end: 5, charStart: 0, charEnd: 5, text: 'value' });
  });

  it('returns null when the position is over a symbol', () => {
    expect(identifierAt('foo := bar()', 4)).toBeNull(); // ':'
    expect(identifierAt('foo := bar()', 5)).toBeNull(); // '='
    expect(identifierAt('foo() + bar()', 6)).toBeNull(); // '+' itself
  });

  it('returns null for an empty line', () => {
    expect(identifierAt('', 0)).toBeNull();
  });

  it('returns null inside a non-ASCII (e.g. Japanese) comment', () => {
    const line = '// これはコメントです';
    for (let i = 0; i < line.length; i++) {
      expect(identifierAt(line, i)).toBeNull();
    }
  });

  it('includes digits in the interior of an identifier', () => {
    expect(identifierAt('foo42bar', 4)).toEqual({ start: 0, end: 8, charStart: 0, charEnd: 8, text: 'foo42bar' });
  });

  it('rejects a bare numeric literal (Go identifiers cannot start with a digit)', () => {
    expect(identifierAt('x := 42', 5)).toBeNull();
    expect(identifierAt('x := 42', 6)).toBeNull();
  });

  it('matches an identifier that starts with an underscore', () => {
    expect(identifierAt('_ = foo', 0)).toEqual({ start: 0, end: 1, charStart: 0, charEnd: 1, text: '_' });
  });

  it('returns null for an out-of-range index', () => {
    expect(identifierAt('foo', -1)).toBeNull();
    expect(identifierAt('foo', 10)).toBeNull();
  });

  // Issue #40 stage 2 review (r4): TypeScript identifiers can start with or
  // contain `$` (`$`, `$state`, `obs$`, ...) — harmless to allow for Go too,
  // since a Go source file can never contain a `$` in an identifier
  // position at all.
  it('matches a bare $ as its own identifier', () => {
    expect(identifierAt('$', 0)).toEqual({ start: 0, end: 1, charStart: 0, charEnd: 1, text: '$' });
  });

  it('matches an identifier starting with $', () => {
    expect(identifierAt('$state.value', 3)).toEqual({ start: 0, end: 6, charStart: 0, charEnd: 6, text: '$state' });
  });

  it('matches an identifier ending with $ (a common RxJS observable convention)', () => {
    expect(identifierAt('obs$.subscribe()', 1)).toEqual({ start: 0, end: 4, charStart: 0, charEnd: 4, text: 'obs$' });
  });

  it('matches $ in the interior of an identifier', () => {
    expect(identifierAt('foo$bar', 3)).toEqual({ start: 0, end: 7, charStart: 0, charEnd: 7, text: 'foo$bar' });
  });
});

describe('identifierAt scalar positions', () => {
  it('equals the UTF-16 range for BMP text, Japanese included', () => {
    expect(identifierAt('// 日本語 foo()', 10)).toEqual({ start: 7, end: 10, charStart: 7, charEnd: 10, text: 'foo' });
  });
  it('counts an emoji before the word as one scalar', () => {
    const line = 'const s = "😀😀" + greet(name);';
    expect(identifierAt(line, 21)).toEqual({ start: 19, end: 24, charStart: 17, charEnd: 22, text: 'greet' });
  });
});
