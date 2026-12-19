// The texts built in `lib/` for the session list, the new-session form and the session dialogs, in
// Japanese (Issue #856, docs/design.md §44 "web の残りの文言"): they read the dictionary's `ja` side.

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { SetupScriptRun } from '../api/types';
import { translator } from '../i18n';
import { previewErrorMessage } from '../components/NewSessionForm/prLookup';
import { deleteRepoConfirmMessage } from './deleteRepoConfirm';
import { deleteSessionConfirmMessage } from './deleteSessionConfirm';
import { errorMarkText, errorOrKey } from './errorMark';
import { setupRunRefusedKey, setupStatusLabel } from './setupScript';

const ja = translator('ja');
const run = (over: Partial<SetupScriptRun>): SetupScriptRun => ({
  status: 'failed',
  exit_code: null,
  reason: null,
  finished_at: null,
  ...over,
});

describe('delete confirmations in Japanese', () => {
  it('words the session question and the loss warning', () => {
    expect(deleteSessionConfirmMessage('#12', false, ja)).toBe('セッション#12を削除しますか？');
    expect(deleteSessionConfirmMessage('#12', true, ja)).toBe(
      'セッション#12を削除しますか？\n\nワークツリーの未コミットの変更も失われます',
    );
  });

  it('words the repository question', () => {
    const repo = { owner: 'acme', name: 'alpha', path: '/repos/alpha' };
    expect(deleteRepoConfirmMessage(repo, 3, ja)).toBe(
      'リポジトリacme/alphaを削除しますか？\n\n3件のセッションと、その管理ワークツリーも削除されます\n/repos/alphaにあるローカルのクローンはそのまま残ります',
    );
    expect(deleteRepoConfirmMessage(repo, 0, ja)).not.toContain('件のセッション');
  });
});

describe('setup script states in Japanese', () => {
  it('names each state', () => {
    expect(setupStatusLabel(null, ja)).toEqual({ text: 'まだ実行していません', tone: 'muted' });
    expect(setupStatusLabel(run({ status: 'running' }), ja).text).toBe('実行しています…');
    expect(setupStatusLabel(run({ status: 'succeeded', exit_code: 0 }), ja).text).toBe('成功');
    expect(setupStatusLabel(run({ exit_code: 127 }), ja).text).toBe('失敗（終了コード127）');
    expect(setupStatusLabel(run({ reason: 'timeout' }), ja).text).toBe('タイムアウト');
    expect(setupStatusLabel(run({}), ja).text).toBe('失敗');
  });

  it('words the 409 refusals', () => {
    expect(ja(setupRunRefusedKey('worktree_preparing')!)).toContain('ワークツリーをまだ準備しています');
    expect(ja(setupRunRefusedKey('worktree_unassigned')!)).toContain('「ワークツリーを準備」');
  });
});

describe('the PR lookup errors in Japanese', () => {
  it('words the known statuses and keeps a server message as it is', () => {
    expect(previewErrorMessage(new ApiError(404, 'x'), 12, ja)).toBe('PR #12が見つかりません');
    expect(previewErrorMessage(new ApiError(404, 'x'), undefined, ja)).toBe('PRが見つかりません');
    expect(previewErrorMessage(new ApiError(502, 'x'), 12, ja)).toBe('GitHubに接続できません');
    expect(previewErrorMessage(new ApiError(401, 'bad token'), 12, ja)).toBe('bad token');
    expect(previewErrorMessage('x', 12, ja)).toBe('PRを確認できませんでした');
  });
});

describe('errorMarkText', () => {
  it('words a key at draw time and passes a raw message through', () => {
    expect(errorMarkText(ja, { key: 'newSession.error.addRepoFirst' })).toBe('まずリポジトリを追加してください');
    expect(errorMarkText(ja, errorOrKey(new Error('boom'), 'newSession.error.createFailed'))).toBe('boom');
    expect(errorMarkText(ja, errorOrKey('x', 'newSession.error.createFailed'))).toBe('セッションを作成できませんでした');
  });
});
