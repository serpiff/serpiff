import { describe, expect, it } from 'vitest';

import { translator } from '../i18n/translate';
import { lspProgressText, lspProgressTitle } from './lspProgressText';

const en = translator('en');
const ja = translator('ja');

describe('lspProgressTitle (docs/design.md §38)', () => {
  const cases: [string, string, string][] = [
    ['Setting up workspace', 'Loading packages', 'パッケージを読み込み中'],
    ['Fetching', 'Fetching', '取得中'],
    ['Building CrateGraph', 'Building CrateGraph', 'クレートの関係を構築中'],
    ['Roots Scanned', 'Roots Scanned', 'ファイルを走査中'],
    ['Building compile-time-deps', 'Building compile-time-deps', '依存をビルド中'],
    ['Loading proc-macros', 'Loading proc-macros', '手続きマクロを読み込み中'],
    ['Indexing', 'Indexing', '索引を作成中'],
    ['indexing', 'indexing', '索引を作成中'],
    ['Indexing workspace', 'Indexing workspace', '索引を作成中'],
    ['Initialize Workspace', 'Initialize Workspace', 'ワークスペースを初期化中'],
    ['Synchronizing projects', 'Synchronizing projects', 'プロジェクトを同期中'],
    ['Building', 'Building', 'ビルド中'],
    ['Searching...', 'Searching...', '検索中'],
    ['Something the server made up', 'Something the server made up', 'Something the server made up'],
    ['toString', 'toString', 'toString'],
  ];
  it.each(cases)('%s', (title, inEnglish, inJapanese) => {
    expect(lspProgressTitle(title, en)).toBe(inEnglish);
    expect(lspProgressTitle(title, ja)).toBe(inJapanese);
  });
});

describe('lspProgressText', () => {
  it('adds the count, else the percentage, else nothing', () => {
    expect(lspProgressText({ title: 'indexing', done: 1, total: 3, percentage: 33 }, en)).toBe('indexing 1/3');
    expect(lspProgressText({ title: 'indexing', done: 0, total: 3 }, en)).toBe('indexing 0/3');
    expect(lspProgressText({ title: 'indexing', percentage: 0 }, en)).toBe('indexing 0%');
    expect(lspProgressText({ title: 'indexing' }, en)).toBe('indexing');
  });
});
