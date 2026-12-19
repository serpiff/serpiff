import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { MergeInfo } from '../api/types';
import {
  alsoMergesLine,
  baseBranchName,
  canStartMerge,
  confirmMergeLabel,
  methodDescription,
  canConfirmMerge,
  defaultMessage,
  hasCommitMessage,
  headerMergeButton,
  initialMethod,
  keepMergeCommit,
  mergeFailureText,
  mergeRequestBody,
  mergeVerdict,
  mergedLine,
  methodLabel,
  orderedMethods,
  prStateBadge,
  shortSha,
  showDeleteBranch,
  isUnfinishedMerge,
  stackBelow,
  stackNotice,
} from './mergeDialog';
import { translator } from '../i18n';

const t = translator('en');

const base: MergeInfo = {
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
  messages: {
    merge: { title: 'Merge pull request #7 from a/b', body: 'Add the thing' },
    squash: { title: 'Add the thing (#7)', body: '* one\n* two' },
  },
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
const withInfo = (patch: Partial<MergeInfo>): MergeInfo => ({ ...base, ...patch });

describe('mergeVerdict', () => {
  it('is ready on CLEAN and HAS_HOOKS', () => {
    for (const status of ['CLEAN', 'HAS_HOOKS']) {
      expect(mergeVerdict(withInfo({ merge_state_status: status }), t)).toEqual({
        blocked: false,
        reason: { tone: 'ok', text: 'Ready to merge', link: false },
        computing: false,
      });
    }
  });

  it('a moved head points at Refresh, except in the Develop screen which has none', () => {
    const moved = withInfo({ head_matches: false, merge_state_status: 'CLEAN' });
    expect(mergeVerdict(moved, t).reason?.text).toBe('New commits were pushed since this session\'s head. Refresh before merging.');
    const develop = mergeVerdict(moved, t, true);
    expect(develop.blocked).toBe(true);
    expect(develop.reason?.text).toBe('New commits were pushed to the pull request. Wait for this worktree\'s session to catch up before merging.');
  });

  it('in the Develop screen a session that holds the follow is told to refresh in Review', () => {
    const moved = withInfo({ head_matches: false, merge_state_status: 'CLEAN' });
    const held = mergeVerdict(moved, t, true, true);
    expect(held.blocked).toBe(true);
    expect(held.reason?.text).toBe('New commits were pushed to the pull request. Refresh this pull request in Review before merging.');
    // Not held, or not Develop: the other texts.
    expect(mergeVerdict(moved, t, true, false).reason?.text).toContain('Wait for this worktree');
    expect(mergeVerdict(moved, t, false, true).reason?.text).toContain('Refresh before merging');
  });

  it('warns on UNSTABLE but stays mergeable', () => {
    const v = mergeVerdict(withInfo({ merge_state_status: 'UNSTABLE' }), t);
    expect(v.blocked).toBe(false);
    expect(v.reason).toEqual({ tone: 'warn', text: 'Some checks are not passing.', link: false });
  });

  it('1: no permission comes first', () => {
    const v = mergeVerdict(withInfo({ can_merge: false, merge_queue: true, is_draft: true, mergeable: 'CONFLICTING' }), t);
    expect(v.reason?.text).toBe("You don't have permission to merge this pull request.");
    expect(v.blocked).toBe(true);
  });

  it('2: a merge queue links to GitHub', () => {
    const v = mergeVerdict(withInfo({ merge_queue: true, is_draft: true }), t);
    expect(v.reason).toEqual({ tone: 'danger', text: 'This repository requires a merge queue. Merge it on GitHub.', link: true });
  });

  it('3: a draft is seen before the status (a draft reports CLEAN)', () => {
    const v = mergeVerdict(withInfo({ is_draft: true, merge_state_status: 'CLEAN', mergeable: 'CONFLICTING' }), t);
    expect(v.reason?.text).toBe('This pull request is still a draft.');
  });

  it('4: conflicts by mergeable or by DIRTY', () => {
    expect(mergeVerdict(withInfo({ mergeable: 'CONFLICTING', merge_state_status: 'BLOCKED' }), t).reason?.text).toBe(
      'This branch has conflicts that must be resolved.',
    );
    expect(mergeVerdict(withInfo({ merge_state_status: 'DIRTY' }), t).reason?.text).toBe(
      'This branch has conflicts that must be resolved.',
    );
  });

  it('5: behind', () => {
    expect(mergeVerdict(withInfo({ merge_state_status: 'BEHIND' }), t).reason?.text).toBe(
      'This branch is out-of-date with the base branch.',
    );
  });

  it('6: blocked names the review, the checks or branch protection in this order', () => {
    const blocked = { merge_state_status: 'BLOCKED' };
    expect(mergeVerdict(withInfo({ ...blocked, review_decision: 'REVIEW_REQUIRED', checks_state: 'FAILURE' }), t).reason?.text).toBe('Review required.');
    expect(mergeVerdict(withInfo({ ...blocked, review_decision: 'CHANGES_REQUESTED', checks_state: 'FAILURE' }), t).reason?.text).toBe('Changes requested.');
    expect(mergeVerdict(withInfo({ ...blocked, review_decision: 'APPROVED', checks_state: 'PENDING' }), t).reason?.text).toBe('Required checks have not passed.');
    expect(mergeVerdict(withInfo({ ...blocked, review_decision: 'APPROVED', checks_state: 'SUCCESS' }), t).reason?.text).toBe(
      'Merging is blocked by branch protection.',
    );
    expect(mergeVerdict(withInfo({ ...blocked, review_decision: null, checks_state: null }), t).reason?.text).toBe(
      'Merging is blocked by branch protection.',
    );
  });

  it('7: UNKNOWN is being computed', () => {
    for (const patch of [{ mergeable: 'UNKNOWN' }, { merge_state_status: 'UNKNOWN' }]) {
      const v = mergeVerdict(withInfo(patch), t);
      expect(v).toEqual({
        blocked: true,
        reason: { tone: 'muted', text: 'Checking whether this can be merged…', link: false },
        computing: true,
      });
    }
  });

  it('8: a moved head is last', () => {
    expect(mergeVerdict(withInfo({ head_matches: false }), t).reason?.text).toBe(
      "New commits were pushed since this session's head. Refresh before merging.",
    );
    // Conflicts (4) win over a moved head.
    expect(mergeVerdict(withInfo({ head_matches: false, merge_state_status: 'DIRTY' }), t).reason?.text).toBe(
      'This branch has conflicts that must be resolved.',
    );
    // Still computing (7) wins over a moved head.
    expect(mergeVerdict(withInfo({ head_matches: false, mergeable: 'UNKNOWN' }), t).computing).toBe(true);
  });

  it('shows no line for a status it does not know, and does not block', () => {
    expect(mergeVerdict(withInfo({ merge_state_status: null, mergeable: null }), t)).toEqual({
      blocked: false,
      reason: null,
      computing: false,
    });
  });
});

describe('methods', () => {
  it('orders the allowed methods like GitHub', () => {
    expect(orderedMethods(withInfo({ methods: ['rebase', 'merge'] }))).toEqual(['merge', 'rebase']);
  });

  it('starts with the default method when it is allowed', () => {
    expect(initialMethod(base)).toBe('squash');
  });

  it('falls back to the first allowed method', () => {
    expect(initialMethod(withInfo({ default_method: 'merge', methods: ['rebase', 'squash'] }))).toBe('squash');
    expect(initialMethod(withInfo({ default_method: null, methods: ['rebase'] }))).toBe('rebase');
  });

  it('has no method when none is allowed', () => {
    expect(initialMethod(withInfo({ default_method: null, methods: [] }))).toBeNull();
  });

  it('words the buttons with the method', () => {
    expect(methodLabel('merge', t)).toBe('Create a merge commit');
    expect(methodLabel('squash', t)).toBe('Squash and merge');
    expect(methodLabel('rebase', t)).toBe('Rebase and merge');
  });

  it('gives each method its own default message; a rebase has none', () => {
    expect(defaultMessage(base, 'merge')).toEqual(base.messages.merge);
    expect(defaultMessage(base, 'squash')).toEqual(base.messages.squash);
    expect(defaultMessage(base, 'rebase')).toEqual({ title: '', body: '' });
    expect(hasCommitMessage('merge')).toBe(true);
    expect(hasCommitMessage('squash')).toBe(true);
    expect(hasCommitMessage('rebase')).toBe(false);
  });

  it('sends title and body unless rebasing', () => {
    expect(mergeRequestBody('squash', 'T', 'B', 'h')).toEqual({ method: 'squash', title: 'T', body: 'B', head_sha: 'h' });
    expect(mergeRequestBody('rebase', 'T', 'B', 'h')).toEqual({ method: 'rebase', head_sha: 'h' });
  });
});

describe('canConfirmMerge', () => {
  const ok = { info: base, method: 'squash' as const, title: 'T', busy: false };
  it('allows a ready pull request', () => {
    expect(canConfirmMerge(ok)).toBe(true);
  });
  it('needs info and a method', () => {
    expect(canConfirmMerge({ ...ok, info: null })).toBe(false);
    expect(canConfirmMerge({ ...ok, method: null })).toBe(false);
  });
  it('is off while a request is running', () => {
    expect(canConfirmMerge({ ...ok, busy: true })).toBe(false);
  });
  it('needs a title for squash and merge but not rebase', () => {
    expect(canConfirmMerge({ ...ok, title: '  ' })).toBe(false);
    expect(canConfirmMerge({ ...ok, method: 'merge', title: '' })).toBe(false);
    expect(canConfirmMerge({ ...ok, method: 'rebase', title: '' })).toBe(true);
  });
  it('is off when blocked, not open or the method is not allowed', () => {
    expect(canConfirmMerge({ ...ok, info: withInfo({ is_draft: true }) })).toBe(false);
    expect(canConfirmMerge({ ...ok, info: withInfo({ state: 'merged' }) })).toBe(false);
    expect(canConfirmMerge({ ...ok, info: withInfo({ methods: ['merge'] }) })).toBe(false);
  });
  it('stays on for UNSTABLE', () => {
    expect(canConfirmMerge({ ...ok, info: withInfo({ merge_state_status: 'UNSTABLE' }) })).toBe(true);
  });
});

describe('canStartMerge', () => {
  it('ignores the title but not the verdict, the method or busy', () => {
    expect(canStartMerge({ info: withInfo({}), method: 'squash', busy: false })).toBe(true);
    expect(canStartMerge({ info: withInfo({ is_draft: true }), method: 'squash', busy: false })).toBe(false);
    expect(canStartMerge({ info: withInfo({}), method: 'squash', busy: true })).toBe(false);
    expect(canStartMerge({ info: withInfo({ methods: ['merge'] }), method: 'squash', busy: false })).toBe(false);
  });
});

describe('which rows show', () => {
  it('Delete branch after a merge unless the repository deletes it itself', () => {
    expect(showDeleteBranch(withInfo({ state: 'merged' }))).toBe(true);
    expect(showDeleteBranch(withInfo({ state: 'merged', delete_branch_on_merge: true }))).toBe(false);
    expect(showDeleteBranch(withInfo({ state: 'merged', can_delete_branch: false }))).toBe(false);
    expect(showDeleteBranch(withInfo({ state: 'merged', head_branch: null }))).toBe(false);
  });

  it('Delete branch on a closed pull request even with auto delete', () => {
    expect(showDeleteBranch(withInfo({ state: 'closed', delete_branch_on_merge: true }))).toBe(true);
    expect(showDeleteBranch(withInfo({ state: 'closed', can_delete_branch: false }))).toBe(false);
  });

  it('no Delete branch while open', () => {
    expect(showDeleteBranch(base)).toBe(false);
  });
});

describe('text', () => {
  it('shortens a sha to 7', () => {
    expect(shortSha('0123456789abcdef')).toBe('0123456');
  });
  it('says what the merge commit is', () => {
    expect(mergedLine(withInfo({ state: 'merged', merge_commit_sha: 'abcdef0123456789' }), t)).toBe('Merged as abcdef0');
    expect(mergedLine(withInfo({ state: 'merged', merge_commit_sha: null }), t)).toBe('Merged');
  });
  it('words a GitHub refusal (422) and any other failure', () => {
    expect(mergeFailureText('merge', 422, 'Head branch was modified.', t)).toBe('GitHub refused the merge: Head branch was modified.');
    expect(mergeFailureText('merge', 502, 'bad gateway', t)).toBe('Failed to merge: bad gateway');
    expect(mergeFailureText('close', 422, 'x', t)).toBe('GitHub refused the close: x');
    expect(mergeFailureText('reopen', 422, 'x', t)).toBe('GitHub refused the reopen: x');
    expect(mergeFailureText('delete branch', 422, 'x', t)).toBe('GitHub refused the branch deletion: x');
    expect(mergeFailureText('delete branch', null, 'x', t)).toBe('Failed to delete branch: x');
    // Issue #1167 (docs/design.md §68): one refusal wording for both directions of the draft switch.
    expect(mergeFailureText('ready', 422, 'x', t)).toBe('GitHub refused the change: x');
    expect(mergeFailureText('draft', 422, 'x', t)).toBe('GitHub refused the change: x');
    expect(mergeFailureText('ready', 500, 'x', t)).toBe('Failed to mark as ready: x');
    expect(mergeFailureText('draft', 500, 'x', t)).toBe('Failed to convert to draft: x');
  });
});

describe('split button texts', () => {
  it('words the button that really merges', () => {
    expect(confirmMergeLabel('merge', t)).toBe('Confirm merge');
    expect(confirmMergeLabel('squash', t)).toBe('Confirm squash and merge');
    expect(confirmMergeLabel('rebase', t)).toBe('Confirm rebase and merge');
  });
  it('describes each method', () => {
    expect(methodDescription('rebase', t)).toBe('The commits from this branch will be rebased and added to the base branch.');
  });
});

describe('header button and list mark', () => {
  it('is Merge for open and unread', () => {
    expect(headerMergeButton('open', t).kind).toBe('merge');
    expect(headerMergeButton(null, t)).toMatchObject({ kind: 'merge', label: 'Merge' });
  });
  it('is Merged / Closed for those states', () => {
    expect(headerMergeButton('merged', t)).toMatchObject({ kind: 'merged', label: 'Merged' });
    expect(headerMergeButton('closed', t)).toMatchObject({ kind: 'closed', label: 'Closed' });
  });
  it('marks merged and closed rows, and open and draft ones only when the draft flag is given', () => {
    expect(prStateBadge('merged', t)).toEqual({ icon: 'merged', label: 'This pull request is merged' });
    expect(prStateBadge('closed', t)).toEqual({ icon: 'closed', label: 'This pull request is closed' });
    expect(prStateBadge('open', t)).toBeNull();
    expect(prStateBadge(null, t)).toBeNull();
    expect(prStateBadge('open', t, false)).toEqual({ icon: 'open', label: 'This pull request is open' });
    expect(prStateBadge('open', t, null)).toEqual({ icon: 'open', label: 'This pull request is open' });
    expect(prStateBadge('open', t, true)).toEqual({ icon: 'draft', label: 'This pull request is a draft' });
    expect(prStateBadge('merged', t, true)).toEqual({ icon: 'merged', label: 'This pull request is merged' });
    expect(prStateBadge(null, t, false)).toBeNull();
  });
});

describe('keepMergeCommit', () => {
  const merged = withInfo({ state: 'merged', merge_commit_sha: 'abcdef0123' });
  it('keeps the shown commit when the new answer is merged without one', () => {
    expect(keepMergeCommit(merged, withInfo({ state: 'merged', merge_commit_sha: null })).merge_commit_sha).toBe('abcdef0123');
  });
  it('takes a new commit, and leaves other states alone', () => {
    expect(keepMergeCommit(merged, withInfo({ state: 'merged', merge_commit_sha: 'ffff' })).merge_commit_sha).toBe('ffff');
    const open = withInfo({ state: 'open' });
    expect(keepMergeCommit(merged, open)).toBe(open);
    expect(keepMergeCommit(undefined, withInfo({ state: 'merged' })).merge_commit_sha).toBeNull();
  });
});

describe('baseBranchName', () => {
  it('drops the origin/ prefix of a pull request session\'s base', () => {
    expect(baseBranchName('origin/main')).toBe('main');
    expect(baseBranchName('origin/release/1.x')).toBe('release/1.x');
  });
  it('keeps a base without the prefix as it is', () => {
    expect(baseBranchName('main')).toBe('main');
  });
});

describe('stack of a pull request', () => {
  const below = [
    { number: 141, title: 'Second step', is_draft: false, head_sha: 'b'.repeat(40) },
    { number: 140, title: 'First step', is_draft: true, head_sha: 'c'.repeat(40) },
  ];
  const top = withInfo({ stack: { number: 9, position: 3, size: 3, below } });
  const lowest = withInfo({ stack: { number: 9, position: 1, size: 3, below: [] } });

  it('says how many steps are also merged', () => {
    expect(stackNotice(top, t)).toBe(
      'This pull request is 3 of 3 in a stack. Merging it also merges the open pull requests below it, each as its own commit with GitHub\'s default message:',
    );
    expect(stackNotice(withInfo({ stack: { number: 9, position: 2, size: 3, below: below.slice(1) } }), t)).toBe(
      'This pull request is 2 of 3 in a stack. Merging it also merges the open pull request below it, as its own commit with GitHub\'s default message:',
    );
  });

  it('has nothing to say for the lowest step and for a pull request outside a stack', () => {
    for (const info of [lowest, base]) {
      expect(stackNotice(info, t)).toBeNull();
      expect(alsoMergesLine(info, t)).toBeNull();
      expect(stackBelow(info)).toEqual([]);
    }
  });

  it('lists the numbers below in the order of `below`', () => {
    expect(alsoMergesLine(top, t)).toBe('Also merges #141, #140 below this one.');
    expect(alsoMergesLine(top, translator('ja'))).toBe('この下の#141、#140も一緒にマージされます');
  });

  it('does not block the merge for a draft below', () => {
    expect(mergeVerdict(top, t).blocked).toBe(false);
  });
});

describe('isUnfinishedMerge', () => {
  it('is a 504, a merge already in progress, and a lost connection after 25 seconds', () => {
    expect(isUnfinishedMerge(new ApiError(504, 'x'), 100)).toBe(true);
    expect(isUnfinishedMerge(new ApiError(0, 'Load failed'), 25_000)).toBe(true);
    expect(isUnfinishedMerge(new ApiError(0, 'Load failed'), 59_000)).toBe(true);
    const running = new ApiError(422, 'running');
    (running as { code?: string }).code = 'merge_in_progress';
    expect(isUnfinishedMerge(running, 100)).toBe(true);
  });
  it('is not a lost connection that came back at once, a refusal, another failure or a plain error', () => {
    expect(isUnfinishedMerge(new ApiError(0, 'Load failed'), 24_999)).toBe(false);
    expect(isUnfinishedMerge(new ApiError(0, 'Load failed'), 0)).toBe(false);
    expect(isUnfinishedMerge(new ApiError(422, 'Head branch was modified.'), 100)).toBe(false);
    expect(isUnfinishedMerge(new ApiError(502, 'bad gateway'), 100)).toBe(false);
    expect(isUnfinishedMerge(new Error('x'), 100)).toBe(false);
  });
});
