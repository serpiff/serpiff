// The texts built in `lib/` for the app frame, search, help and terminal, in Japanese (Issue #856, docs/design.md §44
// "web の残りの文言"): they read the dictionary's `ja` side.

import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { ja as jaDict } from '../i18n/ja';
import { MAX_MATCHES } from './search';
import { formatMatchCount, type MatchCountState } from './searchBar';
import { SHORTCUTS } from './shortcuts';
import { disconnectMessage, exitedLine } from './terminalConnection';

const ja = translator('ja');

function state(overrides: Partial<MatchCountState> = {}): MatchCountState {
  return {
    queryEmpty: false,
    loading: false,
    fetchFailed: false,
    error: null,
    total: 0,
    truncated: false,
    currentNumber: null,
    ...overrides,
  };
}

describe('formatMatchCount', () => {
  it('reads 一致{n}件 / 一致なし / the failures in Japanese', () => {
    expect(formatMatchCount(state({ total: 42 }), ja)).toBe('一致42件');
    expect(formatMatchCount(state({ total: MAX_MATCHES, truncated: true }), ja)).toBe(`一致${MAX_MATCHES}+件`);
    expect(formatMatchCount(state({ total: 0 }), ja)).toBe('一致なし');
    expect(formatMatchCount(state({ error: 'Invalid regex' }), ja)).toBe('正規表現が正しくありません');
    expect(formatMatchCount(state({ fetchFailed: true }), ja)).toBe('検索が失敗しました');
  });

  it('keeps the count of the current match as numbers', () => {
    expect(formatMatchCount(state({ total: 42, currentNumber: 3 }), ja)).toBe('3 / 42');
  });
});

describe('shortcut descriptions', () => {
  it('have a Japanese text for every entry', () => {
    for (const { description } of SHORTCUTS) {
      expect(jaDict[description], description).not.toBe('');
      expect(ja(description), description).not.toBe(translator('en')(description));
    }
    expect(ja('common.closeSession')).toBe('セッションを閉じる');
    expect(ja('search.matchCase')).toBe('大文字と小文字を区別する');
  });
});

describe('terminal texts', () => {
  it('words the disconnect strip and the exit line in Japanese', () => {
    expect(disconnectMessage({ kind: 'replaced' }, ja)).toBe('ほかで開かれています（クリックで再接続）');
    expect(disconnectMessage({ kind: 'lost' }, ja)).toBe('切断されました（クリックで再接続）');
    expect(disconnectMessage({ kind: 'failed', reason: '' }, ja)).toBe('ターミナルを起動できませんでした（クリックで再接続）');
    expect(disconnectMessage({ kind: 'failed', reason: 'boom' }, ja)).toBe('boom（クリックで再接続）');
    expect(exitedLine(null, ja)).toBe('[プロセスが終了しました]（Enterで再起動）');
    expect(exitedLine(2, ja)).toBe('[プロセスがコード2で終了しました]（Enterで再起動）');
  });
});

describe('shared texts', () => {
  it('reads the review states and Merged from common.*', () => {
    expect(ja('common.reviewState.approved')).toBe('承認済み');
    expect(ja('common.merged')).toBe('マージ済み');
    expect(ja('common.dismiss')).toBe('非表示にする');
  });
});
