import { describe, expect, it } from 'vitest';

import { formatList } from './list';

describe('formatList', () => {
  it('is empty for no items', () => {
    expect(formatList([], 'en')).toBe('');
  });

  it('is the item itself for one item', () => {
    expect(formatList(['Rust'], 'en')).toBe('Rust');
  });

  it('joins two items with "and"', () => {
    expect(formatList(['Rust', 'Kotlin'], 'en')).toBe('Rust and Kotlin');
  });

  it('joins three or more items with commas and a trailing "and"', () => {
    expect(formatList(['Go', 'TypeScript', 'Rust'], 'en')).toBe('Go, TypeScript, and Rust');
  });

  it('does not reorder its input', () => {
    expect(formatList(['Kotlin', 'Rust'], 'en')).toBe('Kotlin and Rust');
  });

  it('follows the language', () => {
    expect(formatList(['Go', 'TypeScript', 'Rust'], 'ja')).toBe('Go、TypeScript、Rust');
  });
});
