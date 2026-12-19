// The texts built in `lib/` for the sidebar, in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"):
// the elapsed times and the Checks / Reviewers texts read the dictionary's `ja` side.

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { translator } from '../i18n';
import { ja as jaDict } from '../i18n/ja';
import {
  annotationSourceText,
  checkLogErrorText,
  checkRunTime, checksErrorText,
  checksRerunErrorText,
  formatCheckDuration,
} from './checks';
import {
  conversationDeleteErrorMessage,
  conversationEditErrorMessage,
  conversationPostErrorMessage,
  conversationReviewStateLabel,
} from './conversation';
import { labelCountsText } from './suggestionLabels';
import { questionFailed, questionStatusText } from './questions';
import { threadItemTitle, threadsEmptyText } from './threadsPanel';
import { notAddedText, reviewerName, reviewersCounts, reviewRequestErrorText, suggestedReasonText } from './reviewers';
import {
  acceptAllToast,
  deleteAllToast,
  denyAllToast,
  formatDuration,
  runDisabledReason,
  runInfoParts,
} from './suggestions';

const ja = translator('ja');

const RATE_LIMITED = 'rate_limited';

describe('elapsed times', () => {
  it('formatCheckDuration reads 45秒 / 1分23秒 / 2時間5分', () => {
    expect(formatCheckDuration(45, ja)).toBe('45秒');
    expect(formatCheckDuration(83, ja)).toBe('1分23秒');
    expect(formatCheckDuration(7500, ja)).toBe('2時間5分');
  });

  it('formatDuration keeps the seconds padded: 1分05秒', () => {
    expect(formatDuration('2026-09-30T10:00:00Z', '2026-09-30T10:00:42Z', ja)).toBe('42秒');
    expect(formatDuration('2026-09-30T10:00:00Z', '2026-09-30T10:01:05Z', ja)).toBe('1分05秒');
  });
});

describe('permission hints', () => {
  it('are in Japanese for a 403, and left out for a rate limit (by code)', () => {
    expect(checksErrorText('denied', 403, undefined, ja)).toEqual({
      message: 'denied',
      hint: jaDict['sidebar.checks.forbiddenHint'],
    });
    expect(checksErrorText('limit', 403, RATE_LIMITED, ja).hint).toBeNull();
    expect(checkLogErrorText('denied', 403, undefined, ja).hint).toBe(jaDict['sidebar.checks.logForbiddenHint']);
    expect(checkLogErrorText('limit', 403, RATE_LIMITED, ja).hint).toBeNull();
  });

  it('leave out the re-run hint for already running', () => {
    expect(checksRerunErrorText('denied', 403, undefined, ja).hint).toBe(jaDict['sidebar.checks.rerunForbiddenHint']);
    expect(checksRerunErrorText('running', 403, 'already_running', ja).hint).toBeNull();
    expect(checksRerunErrorText('limit', 403, RATE_LIMITED, ja).hint).toBeNull();
  });

  it('name the permissions and gh in English', () => {
    expect(jaDict['sidebar.checks.forbiddenHint']).toContain('Checks: read');
    expect(jaDict['sidebar.checks.rerunForbiddenHint']).toContain('Actions: write');
    expect(jaDict['sidebar.checks.logForbiddenHint']).toContain('Actions: read');
  });
});

describe('check run time', () => {
  it('reads 1分23秒 for a finished run and adds … for a running one', () => {
    const base = {
      type: 'check_run',
      id: 1,
      name: 'x',
      workflow: null,
      event: null,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      category: 'success',
      started_at: '2026-10-03T10:00:00Z',
      completed_at: '2026-10-03T10:01:23Z',
      details_url: null,
      required: false,
      annotations_count: 0,
      actions: null,
    } as const;
    expect(checkRunTime(base, 0, ja)).toBe('1分23秒');
    const running = { ...base, category: 'pending', completed_at: null } as const;
    expect(checkRunTime(running, Date.parse('2026-10-03T10:02:00Z'), ja)).toBe('2分0秒…');
  });
});

describe('reviewers texts', () => {
  it('words the counts, the hidden Team, the reasons and the failures', () => {
    const rows = [{ state: 'approved' }, { state: 'approved' }, { state: 'awaiting' }] as unknown as Parameters<typeof reviewersCounts>[0];
    expect(reviewersCounts(rows).map((c) => ja(c.label, { n: c.count }))).toEqual(['承認2件', 'レビュー待ち1件']);
    expect(reviewerName({ kind: 'hidden_team', login: '' }, ja)).toBe('チーム（表示できません）');
    expect(suggestedReasonText('author', ja)).toBe('これらのファイルを変更');
    expect(suggestedReasonText(null, ja)).toBeNull();
    expect(reviewRequestErrorText(new ApiError(422, 'nope'), ja)).toBe('GitHubがレビュー依頼を拒否しました（nope）');
    expect(reviewRequestErrorText(new Error('x'), ja)).toBe('レビューを依頼できませんでした（x）');
    expect(notAddedText(['a', 'b'], ja)).toBe('a、bは追加されませんでした。このリポジトリにアクセスできない可能性があります');
  });
});

describe('conversation texts', () => {
  it('words the review states and the failures', () => {
    expect(conversationReviewStateLabel('approved', ja)).toBe('承認済み');
    expect(conversationReviewStateLabel('dismissed', ja)).toBe('取り消し済み');
    expect(conversationPostErrorMessage(new ApiError(422, 'blank'), ja)).toBe('GitHubがコメントを受け付けませんでした（blank）');
    expect(conversationPostErrorMessage(new Error('boom'), ja)).toBe('コメントを投稿できませんでした（boom）');
    expect(conversationPostErrorMessage('x', ja)).toBe('コメントを投稿できませんでした（送信が失敗しました）');
    expect(conversationEditErrorMessage(new Error('boom'), 'review', ja)).toBe('レビューを更新できませんでした（boom）');
    expect(conversationDeleteErrorMessage(new ApiError(422, 'nope'), ja)).toBe('GitHubが削除を受け付けませんでした（nope）');
  });
});

describe('Questions and Threads texts', () => {
  it('words the status of a question item', () => {
    const turn = (status: string) => ({ status }) as never;
    expect(questionStatusText({ turns: [turn('done'), turn('done')] }, ja)).toBe('2ターン');
    expect(questionStatusText({ turns: [turn('running')] }, ja)).toBe('実行中');
    expect(questionStatusText({ turns: [turn('failed')] }, ja)).toBe('失敗');
    expect(questionFailed({ turns: [turn('failed')] })).toBe(true);
  });

  it('words the empty notes and the item title of the Threads panel', () => {
    expect(threadsEmptyText('all', null, ja)).toBe('スレッドはありません');
    expect(threadsEmptyText('new', null, ja)).toBe('まだレビューを送信していません');
    const t = { path: 'src/a.go', subject: 'file' } as never;
    expect(threadItemTitle(t, false, ja)).toBe('src/a.goへ移動');
    expect(threadItemTitle(t, true, ja)).toBe(jaDict['sidebar.threads.itemNotInDiff']);
  });
});

describe('Suggestions texts', () => {
  it('words the bulk toasts', () => {
    expect(denyAllToast(2, ja)).toEqual({ text: '提案2件を却下しました', tone: 'info' });
    expect(denyAllToast(0, ja).text).toBe(jaDict['sidebar.suggestions.denyAllNone']);
    expect(deleteAllToast(3, ja)).toEqual({ text: '提案3件を削除しました', tone: 'info' });
    expect(acceptAllToast({ accepted: [1, 2], failed: [] } as never, ja)).toEqual({ text: '提案2件を採用しました', tone: 'info' });
    expect(acceptAllToast({ accepted: [1], failed: [{ id: 2, code: 'stale_head', error: 'x' }] } as never, ja)).toEqual({
      text: '1件を採用、1件が失敗しました。この提案は古いコミットに対するものなので採用できません',
      tone: 'danger',
    });
  });

  it('words the run info and the reasons a custom run is disabled', () => {
    const run = { started_at: '2026-09-30T10:00:00Z', finished_at: '2026-09-30T10:00:26Z', model: 'opus' } as never;
    expect(runInfoParts(run, 2, ja).slice(1)).toEqual(['Opus', '26秒', '2件を採用']);
    expect(runDisabledReason('custom', ' ', ja)).toBe(jaDict['sidebar.suggestions.run.promptEmpty']);
    expect(runDisabledReason('custom', 'x'.repeat(9000), ja)).toBe('指示が8KiBを超えています');
  });
});

describe('label counts', () => {
  it('uses the Japanese separator', () => {
    const sg = (body: string) => ({ run_id: 1, body }) as never;
    expect(labelCountsText(1, [sg('[must]\nx'), sg('plain')], ja)).toBe('must 1・imo 0・nits 0・other 1');
  });
});

describe('annotation source', () => {
  it('uses the Japanese separator and units', () => {
    const a = { check_name: 'lint', start_line: 3, end_line: 4, start_column: 2 };
    expect(annotationSourceText(a, ja)).toBe('lint・3–4行・2列');
  });
});
