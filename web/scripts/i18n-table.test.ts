// `make i18n-table` の純粋な部分（design.md §44 「並べて確かめる表」）: 行の組み立て、エスケープ、PREFIX。
import { describe, expect, it } from 'vitest';
import * as table from './i18n-table.mjs';

describe('escapeCell', () => {
  it('escapes | and flattens newlines', () => {
    expect(table.escapeCell('a | b\nc')).toBe('a \\| b c');
  });
});

describe('isTestFile', () => {
  it('recognises test files', () => {
    expect(table.isTestFile('web/src/a/B.dom.test.ts')).toBe(true);
    expect(table.isTestFile('crates/core/tests/x.rs')).toBe(true);
    expect(table.isTestFile('crates/core/src/foo_tests.rs')).toBe(true);
    expect(table.isTestFile('web/src/a/B.tsx')).toBe(false);
    expect(table.isTestFile('crates/app/src/menu.rs')).toBe(false);
  });
});

describe('references', () => {
  it('finds a web key only as a quoted string', () => {
    expect(table.referencesWebKey(`t('settings.language')`, 'settings.language')).toBe(true);
    expect(table.referencesWebKey(`t('settings.language.auto')`, 'settings.language')).toBe(false);
  });
  it('finds a Rust name only as a whole word', () => {
    expect(table.referencesRustName('Message::MenuAppAbout,', 'MenuAppAbout')).toBe(true);
    expect(table.referencesRustName('MenuAppAboutX', 'MenuAppAbout')).toBe(false);
    expect(table.referencesRustName('XMenuAppAbout', 'MenuAppAbout')).toBe(false);
  });
});

describe('buildRows / filterByPrefix / renderTable', () => {
  const rows = table.buildRows({
    web: [{ key: 'settings.language', en: 'Language', ja: '言語' }],
    rust: [
      { key: 'menu.file', name: 'MenuFile', en: 'File', ja: 'ファイル' },
      { key: 'menu.pipe', name: 'MenuPipe', en: 'a|b', ja: 'c' },
    ],
    webFiles: [
      { path: 'web/src/B.tsx', text: `t('settings.language')` },
      { path: 'web/src/A.tsx', text: `t('settings.language')` },
      { path: 'web/src/C.tsx', text: 'nothing' },
    ],
    rustFiles: [{ path: 'crates/app/src/menu.rs', text: 'Message::MenuFile' }],
  });

  it('mixes web and Rust sorted by key, with sorted uses', () => {
    expect(rows.map((r) => r.key)).toEqual(['menu.file', 'menu.pipe', 'settings.language']);
    expect(rows[0]!.uses).toEqual(['crates/app/src/menu.rs']);
    expect(rows[1]!.uses).toEqual([]);
    expect(rows[2]!.uses).toEqual(['web/src/A.tsx', 'web/src/B.tsx']);
  });

  it('fails when the web and Rust dictionaries share a key', () => {
    expect(() =>
      table.buildRows({
        web: [{ key: 'a.b', en: 'x', ja: 'y' }],
        rust: [{ key: 'a.b', name: 'AB', en: 'x', ja: 'y' }],
        webFiles: [],
        rustFiles: [],
      }),
    ).toThrow(/a\.b/);
  });

  it('keeps only keys starting with the prefix', () => {
    expect(table.filterByPrefix(rows, 'menu.').map((r) => r.key)).toEqual(['menu.file', 'menu.pipe']);
    expect(table.filterByPrefix(rows, '')).toHaveLength(3);
    expect(table.filterByPrefix(rows, 'nope')).toEqual([]);
  });

  it('renders a Markdown table with escaped cells and <br>-joined uses', () => {
    expect(table.renderTable(rows).split('\n')).toEqual([
      '| キー | English | 日本語 | 使う場所 |',
      '| --- | --- | --- | --- |',
      '| `menu.file` | File | ファイル | `crates/app/src/menu.rs` |',
      '| `menu.pipe` | a\\|b | c |  |',
      '| `settings.language` | Language | 言語 | `web/src/A.tsx`<br>`web/src/B.tsx` |',
    ]);
  });
});
