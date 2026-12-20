// The texts built in `lib/` for the merge, review, review-request and Viewed patterns dialogs,
// in Japanese (Issue #856, docs/design.md §44 "web の残りの文言"): they read the dictionary's `ja` side.

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { MergeInfo, ReviewInfo } from '../api/types';
import { translator } from '../i18n';
import {
  confirmMergeLabel,
  mergeFailureText,
  mergeVerdict,
  mergedLine,
  methodDescription,
  methodLabel,
  prStateBadge,
  stackNotice,
} from './mergeDialog';
import { reviewBadge } from './reviewBadge';
import { infoLines, placeholderFor } from './reviewDialog';
import { reviewRequestsHeading, reviewRequestsLabel } from './reviewRequests';
import {
  applyButtonLabel,
  invalidPatternText,
  markFailureText,
  markedToastText,
  matchesText,
  patternsSummary,
} from './viewedPatterns';

const ja = translator('ja');

const merge: MergeInfo = {
  state: 'open',
  is_draft: false,
  mergeable: 'MERGEABLE',
  merge_state_status: 'CLEAN',
  review_decision: null,
  checks_state: 'SUCCESS',
  head_sha: 'a'.repeat(40),
  head_matches: true,
  local_head_differs: false,
  base_ref_name: 'main',
  can_update: true,
  methods: ['merge', 'squash', 'rebase'],
  default_method: 'squash',
  messages: { merge: { title: '', body: '' }, squash: { title: '', body: '' } },
  delete_branch_on_merge: false,
  can_merge: true,
  can_close: true,
  can_reopen: false,
  can_delete_branch: true,
  head_branch: 'feature/x',
  merge_queue: false,
  merge_commit_sha: null,
  stack: null,
};

describe('merge dialog', () => {
  it('words the methods and the confirmations', () => {
    expect(methodLabel('merge', ja)).toBe('マージコミットを作成する');
    expect(methodLabel('squash', ja)).toBe('squashしてマージする');
    expect(methodDescription('rebase', ja)).toBe('このブランチのコミットはrebaseされて、baseブランチに追加されます');
    expect(confirmMergeLabel('rebase', ja)).toBe('rebaseしてマージを確定する');
  });

  it('words the reason lines', () => {
    expect(mergeVerdict(merge, ja).reason?.text).toBe('マージできます');
    expect(mergeVerdict({ ...merge, is_draft: true }, ja).reason?.text).toBe('このPull Requestはまだ下書きです');
    expect(mergeVerdict({ ...merge, merge_state_status: 'BLOCKED', review_decision: 'CHANGES_REQUESTED' }, ja).reason?.text).toBe(
      '変更の依頼があります',
    );
    expect(mergeVerdict({ ...merge, mergeable: 'UNKNOWN' }, ja).reason?.text).toBe('マージできるか確認しています…');
  });

  it('words the stack notice for one step below and for several', () => {
    const step = { number: 140, title: 'a', is_draft: false, head_sha: 'b'.repeat(40) };
    const one = { ...merge, stack: { number: 1, position: 2, size: 3, below: [step] } };
    const many = { ...merge, stack: { number: 1, position: 3, size: 3, below: [step, { ...step, number: 139 }] } };
    expect(stackNotice(one, ja)).toBe(
      'このPull Requestはstackの3段中の2段目です。マージすると、その下の開いているPull Requestも、GitHubの既定のメッセージで、このPull Requestとは別のコミットとしてマージされます：',
    );
    expect(stackNotice(many, ja)).toBe(
      'このPull Requestはstackの3段中の3段目です。マージすると、その下の開いているPull Requestも、それぞれGitHubの既定のメッセージで別々のコミットとしてマージされます：',
    );
  });

  // Issue #1167 (docs/design.md §68): the lines only the Develop screen's dialog has, and the draft buttons.
  it('words the draft switch and the Develop-only lines', () => {
    expect(ja('prAction.confirm.ready')).toBe('レビュー可能にする');
    expect(ja('prAction.confirm.draft')).toBe('下書きに戻す');
    expect(ja('prAction.title.draft', { n: 179 })).toBe('#179を下書きに戻しますか？');
    expect(ja('prAction.title.close', { n: 12 })).toBe('#12をクローズしますか？');
    expect(ja('merge.reason.draftHint')).toBe('Detailsの「レビュー可能にする」から切り替えられます');
    expect(ja('merge.deleteWorktree')).toBe('ワークツリーを削除する…');
    expect(ja('merge.localHeadDiffers')).toBe('このワークツリーのブランチは、Pull Requestのheadと違います');
    expect(ja('merge.summary.merges') + 'aaaaaaa' + ja('merge.summary.into') + 'main' + ja('merge.summary.prHead')).toBe(
      'aaaaaaaをmainにマージします（Pull Requestのhead）',
    );
    expect(ja('develop.panel.rail')).toBe('Pull Requestの区画');
  });

  it('words the merged line, the failures and the badges', () => {
    expect(mergedLine({ ...merge, state: 'merged', merge_commit_sha: 'abcdef0123456789' }, ja)).toBe('マージ済み（abcdef0）');
    expect(mergedLine({ ...merge, state: 'merged' }, ja)).toBe('マージ済み');
    expect(mergeFailureText('merge', 422, 'Head branch was modified.', ja)).toBe('GitHubがマージを拒否しました（Head branch was modified.）');
    expect(mergeFailureText('delete branch', null, 'x', ja)).toBe('ブランチを削除できませんでした（x）');
    // Issue #1167 (docs/design.md §68): draft ⇄ ready for review.
    expect(mergeFailureText('ready', 422, 'x', ja)).toBe('GitHubが変更を拒否しました（x）');
    expect(mergeFailureText('draft', 422, 'x', ja)).toBe('GitHubが変更を拒否しました（x）');
    expect(mergeFailureText('ready', 500, 'x', ja)).toBe('レビュー可能にできませんでした（x）');
    expect(mergeFailureText('draft', 500, 'x', ja)).toBe('下書きに戻せませんでした（x）');
    expect(prStateBadge('merged', ja)).toEqual({ icon: 'merged', label: 'このPull Requestはマージ済みです' });
    expect(prStateBadge('open', ja, false)).toEqual({ icon: 'open', label: 'このPull Requestはオープンです' });
    expect(prStateBadge('open', ja, true)).toEqual({ icon: 'draft', label: 'このPull Requestは下書きです' });
  });
});

describe('review dialog', () => {
  const info: ReviewInfo = {
    head_sha: 'a'.repeat(40),
    head_matches: true,
    author: 'someone',
    viewer: 'me',
    own_pull_request: true,
    latest: null,
    pending: { comment_count: 2 },
  };
  const params = { loading: false, error: null, info, progress: { viewed: 1, total: 3 }, submitError: null, t: ja };

  it('words the info lines', () => {
    expect(infoLines({ ...params, loading: true, info: null }).map((l) => l.text)).toEqual(['GitHubでPull Requestを確認しています…']);
    expect(infoLines({ ...params, info: null }).map((l) => l.text)).toEqual(['GitHubからPull Requestを読み込めませんでした']);
    expect(infoLines({ ...params, submitError: 'nope', unsavedCommentLocation: 'a.go L8' }).map((l) => l.text)).toEqual([
      '3件中1件のファイルがViewedです。このまま送信することもできます',
      'GitHubに保留中のレビューがあります（コメント2件）。これと一緒に送信されます',
      '保存されていない行コメント（a.go L8）は含まれません',
      '自分のPull Requestなので、コメントだけできます',
      'GitHubがレビューを拒否しました（nope）',
    ]);
  });

  it('words the placeholders', () => {
    expect(placeholderFor('approve', 0, ja)).toBe('コメントを入力（任意）');
    expect(placeholderFor('comment', 0, ja)).toBe('コメントを入力（必須）');
    expect(placeholderFor('request_changes', 3, ja)).toBe('変更が必要な点を入力（任意・行コメント3件も送信されます）');
  });

  it('words the review badge', () => {
    expect(reviewBadge('approved', ja)?.label).toBe('このPull Requestを承認しました');
  });
});

describe('review requests', () => {
  it('words the chip label and the heading', () => {
    expect(reviewRequestsLabel(0, 0, ja)).toBe('レビュー依頼はありません');
    expect(reviewRequestsLabel(3, 0, ja)).toBe('レビュー依頼3件');
    expect(reviewRequestsLabel(3, 2, ja)).toBe('レビュー依頼3件（新着2件）');
    expect(reviewRequestsHeading({ items: [], total: 0 }, ja)).toBe('レビュー依頼（0）');
    expect(reviewRequestsHeading({ items: [], total: 87 }, ja)).toBe('レビュー依頼（87件中0件）');
  });
});

describe('Viewed patterns', () => {
  it('words the summary, the counts and the toast', () => {
    expect(patternsSummary('*_test.go\n*.snap', ja)).toBe('パターン：*_test.go、*.snap');
    expect(patternsSummary('', ja)).toBe('パターン：なし');
    expect(matchesText(3, ja)).toBe('このセッションで3件のファイルに一致');
    expect(applyButtonLabel(2, ja)).toBe('2件を適用する');
    expect(markedToastText(2, ja)).toBe('パターンで2件のファイルをViewedにしました');
  });

  it('words the failures; a server message stays as it is', () => {
    const line = new ApiError(400, 'bad', undefined, undefined, undefined, undefined, 'invalid_pattern', undefined, undefined, 2);
    expect(invalidPatternText(line, ja)).toBe('2行目：bad');
    const moved = new ApiError(409, 'moved', undefined, undefined, undefined, undefined, 'head_moved');
    expect(markFailureText(moved, 'toast', ja)).toBe('ブランチが動いたため、何もViewedにしていません。もう一度実行してください');
    expect(markFailureText(new Error('boom'), 'dialog', ja)).toBe('ファイルをViewedにする処理が失敗しました（boom）');
  });
});
