// The texts built in `lib/` for the cards and the peek, in Japanese (Issue #854, docs/design.md §44
// "差分の画面の文言"): the position labels, the Question and Suggestion errors, the peek toasts and the
// Calls messages read the dictionary's `ja` side.

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { LineThread } from '../api/types';
import { translator } from '../i18n';
import { callsEmptyMessage, noCallsMessage, untrustedLspMessage } from './callsTree';
import { describeThreadPosition } from './comments';
import { definitionsTitle } from './definitionCandidates';
import { failureText } from './failureText';
import { definitionErrorToast, definitionStep, pendingGaveUpToast, pendingStartToast } from './peekOutcome';
import { askDisabledReason, questionCodeMessage, questionErrorMessage, questionRangeProblem, SessionNotLoadedError } from './questions';
import { suggestionCodeMessage, suggestionErrorMessage } from './suggestions';
import { modKeyName } from './platform';

const ja = translator('ja');
const tEn = translator('en');

const thread = (over: Partial<LineThread>): LineThread => ({
  id: 'T',
  path: 'a.go',
  subject: 'line',
  side: 'right',
  line: 7,
  start_line: null,
  original_line: 7,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [],
  ...over,
});

const api = (status: number, code?: string, message = 'm') => new ApiError(status, message, undefined, undefined, undefined, undefined, code);

describe('position labels', () => {
  it('words a file thread, an outdated one and one at another head', () => {
    expect(describeThreadPosition({ ...thread({}), subject: 'file' } as never, true, ja)).toBe('ファイル');
    expect(describeThreadPosition(thread({ outdated: true, line: null, original_line: 9, side: 'left' }), true, ja)).toBe('以前はL9 (base)');
    expect(describeThreadPosition(thread({ line: 25, start_line: 24 }), false, ja)).toBe('新しいheadではL24–25');
    expect(describeThreadPosition(thread({ line: 7 }), true, ja)).toBe('L7');
  });
});

describe('Question texts', () => {
  it('words the limits', () => {
    expect(askDisabledReason('x'.repeat(8 * 1024 + 1), ja)).toBe('質問が8KiBを超えています');
    expect(questionRangeProblem([], 'right', 1, 1, ja)).toBeNull();
  });

  it('words the errors by code, and the fallback around the English message', () => {
    expect(questionErrorMessage('ask', api(409, 'already_running'), ja)).toBe('ほかの質問に回答しています。終わるまでお待ちください');
    expect(questionErrorMessage('ask again', api(409, 'stale'), ja)).toMatch(/^このスレッドは古いコミット/);
    expect(questionErrorMessage('ask', api(400, undefined, 'question is required'), ja)).toBe('質問を送信できませんでした（question is required）');
    expect(questionErrorMessage('delete the thread', new Error('boom'), ja)).toBe('スレッドを削除できませんでした（boom）');
    expect(questionCodeMessage(null, 500, 'x', 'cancel the question', ja)).toBe('質問をキャンセルできませんでした（x）');
    expect(questionErrorMessage('cancel the question', api(409, 'already_finished'), ja)).toBeNull();
    expect(questionErrorMessage('ask', new SessionNotLoadedError(), ja)).toBe('セッションがまだ読み込まれていません。しばらくしてからもう一度お試しください');
    expect(questionErrorMessage('ask', new SessionNotLoadedError(), tEn)).toBe('The session is not loaded yet — try again in a moment.');
  });
});

describe('Suggestion texts', () => {
  it('words the errors by code, and the fallback around the English message', () => {
    expect(suggestionErrorMessage('accept the suggestion', api(409, 'stale_head'), ja)).toBe('この提案は古いコミットに対するものなので採用できません');
    expect(suggestionErrorMessage('accept the suggestion', api(422, undefined, 'bad line'), ja)).toBe('GitHubがコメントを受け付けませんでした（bad line）');
    expect(suggestionErrorMessage('start the run', api(409), ja)).toBe('すでに別の実行が進行しています');
    expect(suggestionErrorMessage('deny all', new Error('boom'), ja)).toBe('すべての提案を却下できませんでした（boom）');
    expect(suggestionCodeMessage(null, 500, 'x', 'restore the suggestion', ja)).toBe('提案を元に戻せませんでした（x）');
  });
});

describe('failureText', () => {
  it('puts the message into the sentence, or says the plain one', () => {
    expect(failureText(ja, 'boom', 'diff.thread.deleteFailed', 'diff.thread.deleteFailedPlain')).toBe('削除できませんでした（boom）');
    expect(failureText(ja, '', 'diff.thread.deleteFailed', 'diff.thread.deleteFailedPlain')).toBe('削除できませんでした');
  });
});

describe('peek texts', () => {
  it('words the toasts', () => {
    expect(pendingStartToast('go', false, ja).text).toBe('Goの言語サーバーを起動しています…（準備ができたらピークが開きます）');
    expect(pendingGaveUpToast('go', ja).text).toBe(`Goの言語サーバーをまだ起動しています。あとでもう一度${modKeyName}+クリックしてください`);
    expect(pendingGaveUpToast('go', ja, 'setup').text).toBe(`セットアップスクリプトをまだ実行しています。あとでもう一度${modKeyName}+クリックしてください`);
    expect(definitionErrorToast(new Error('network down'), 'go', ja, 'definition').text).toBe('定義を解決できませんでした（network down）');
  });

  it('says there is no definition', () => {
    const step = definitionStep({
      kind: 'definition',
      language: 'go',
      error: null,
      data: { targets: [] },
      latest: true,
      expired: false,
      sawNotReady: false,
      visible: () => false,
      isClickSite: () => false,
      t: ja,
    });
    expect(step).toEqual({ kind: 'drop', toast: { text: '定義が見つかりませんでした', tone: 'info' } });
  });

  it('counts the definitions', () => {
    expect(definitionsTitle(3, ja)).toBe('定義3件');
  });
});

describe('Calls texts', () => {
  const base = {
    nameSpanPresent: true,
    rootLanguage: 'go',
    supportedLanguages: ['go', 'typescript'],
    rootKind: 'func' as const,
    lspEnabled: true,
    lspState: 'ready' as const,
    lspReason: null,
    lang: 'ja',
    t: ja,
  };

  it('words the empty states', () => {
    expect(callsEmptyMessage({ ...base, hasRoot: false })).toEqual({ text: '宣言を選んでください（n / p）', icon: 'sonar' });
    expect(callsEmptyMessage({ ...base, hasRoot: true, nameSpanPresent: false })).toEqual({ text: '削除された宣言にはCallsがありません' });
    expect(callsEmptyMessage({ ...base, hasRoot: true, rootLanguage: null })).toEqual({
      text: 'CallsはGo、TypeScriptの宣言で表示されます',
    });
    expect(callsEmptyMessage({ ...base, hasRoot: true, rootKind: 'type' })).toEqual({ text: 'Callsは関数とメソッドで表示されます' });
    expect(callsEmptyMessage({ ...base, hasRoot: true, lspState: 'untrusted' })).toEqual({
      text: 'Goの機能はこのPRでオフです',
      turnOnLink: true,
    });
  });

  it('words the tree', () => {
    expect(untrustedLspMessage(true, 'rust', ja)).toEqual({ text: 'Rustの機能はこのPRでオフです' });
    expect(noCallsMessage('outgoing', ja)).toBe('このリポジトリ内のものを何も呼び出していません');
    expect(noCallsMessage('incoming', ja)).toBe('このリポジトリ内に呼び出し元はありません');
  });
});
