// Pure rules of `MergeDialog` (Issue #433, docs/design.md §16 「マージと close」):
// why a pull request cannot be merged, the button words, the default method
// and commit message. The component only renders what these return.

import { ApiError } from '../api/client';
import type { MergeInfo, MergeMessage, MergeMethod, MergeStackBelow, PrState } from '../api/types';
import type { T } from '../i18n';
import type { Key } from '../i18n/en';

/** The methods in GitHub's own order. */
export const METHOD_ORDER: MergeMethod[] = ['merge', 'squash', 'rebase'];

const METHOD_LABEL: Record<MergeMethod, Key> = {
  merge: 'merge.method.merge',
  squash: 'merge.method.squash',
  rebase: 'merge.method.rebase',
};

/** The radio's label and the confirm button's words for `method`. */
export function methodLabel(method: MergeMethod, t: T): string {
  return t(METHOD_LABEL[method]);
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** The branch the pull request merges into, as GitHub names it: a pull
 * request session's `base_ref` is `origin/<branch>`. */
export function baseBranchName(baseRef: string): string {
  return baseRef.startsWith('origin/') ? baseRef.slice('origin/'.length) : baseRef;
}

const METHOD_DESCRIPTION: Record<MergeMethod, Key> = {
  merge: 'merge.desc.merge',
  squash: 'merge.desc.squash',
  rebase: 'merge.desc.rebase',
};

/** The one-line description under a method in the split button's menu. */
export function methodDescription(method: MergeMethod, t: T): string {
  return t(METHOD_DESCRIPTION[method]);
}

/** The words of the button that really merges, in the commit message step. */
export function confirmMergeLabel(method: MergeMethod, t: T): string {
  switch (method) {
    case 'merge':
      return t('merge.confirm.merge');
    case 'squash':
      return t('merge.confirm.squash');
    case 'rebase':
      return t('merge.confirm.rebase');
  }
}

/** The allowed methods, in GitHub's order (the server's order is not relied on). */
export function orderedMethods(info: MergeInfo): MergeMethod[] {
  return METHOD_ORDER.filter((m) => info.methods.includes(m));
}

/** The method to start with: the server's default if it is allowed, else the
 * first allowed one; `null` when none is allowed. */
export function initialMethod(info: MergeInfo): MergeMethod | null {
  if (info.default_method !== null && info.methods.includes(info.default_method)) return info.default_method;
  return orderedMethods(info)[0] ?? null;
}

/** Whether `method` has a commit title and body (a rebase has none). */
export function hasCommitMessage(method: MergeMethod): boolean {
  return method !== 'rebase';
}

/** The default title and body for `method`; switching methods puts these in
 * even over an edited text (as GitHub does). */
export function defaultMessage(info: MergeInfo, method: MergeMethod): MergeMessage {
  switch (method) {
    case 'merge':
      return info.messages.merge;
    case 'squash':
      return info.messages.squash;
    case 'rebase':
      return { title: '', body: '' };
  }
}

export type ReasonTone = 'ok' | 'warn' | 'danger' | 'muted';

export interface MergeReason {
  tone: ReasonTone;
  text: string;
  /** Show a link to the pull request on GitHub after the text (merge queue). */
  link: boolean;
}

export interface MergeVerdict {
  /** The merge button is disabled. */
  blocked: boolean;
  /** The one line to show, or `null` for none. */
  reason: MergeReason | null;
  /** The status is still being computed by GitHub (`UNKNOWN`): read once more shortly. */
  computing: boolean;
}

/** `MergeVerdict` with the reason as a dictionary key: what the decisions need without any words. */
interface VerdictKeys {
  blocked: boolean;
  reason: { tone: ReasonTone; key: Key; link: boolean } | null;
  computing: boolean;
}

function isUnknown(info: MergeInfo): boolean {
  return info.mergeable === 'UNKNOWN' || info.merge_state_status === 'UNKNOWN';
}

/**
 * The first reason (docs/design.md §16, 1 to 8 in this order) a pull request
 * cannot be merged, else the warning for `UNSTABLE` or "Ready to merge" for
 * `CLEAN` / `HAS_HOOKS`. Only meaningful for `state === 'open'`: a merged
 * pull request can still report `mergeable: CONFLICTING`, so the caller does
 * not ask for a merged or closed one. `develop`: the Develop screen's dialog, whose "head moved" has no
 * Refresh to point at; `held` (there, the session's `remote_head` is set): it must be refreshed in Review.
 */
export function mergeVerdict(info: MergeInfo, t: T, develop = false, held = false): MergeVerdict {
  const v = verdictKeys(info, develop, held);
  return {
    blocked: v.blocked,
    reason: v.reason === null ? null : { tone: v.reason.tone, text: t(v.reason.key), link: v.reason.link },
    computing: v.computing,
  };
}

function verdictKeys(info: MergeInfo, develop = false, held = false): VerdictKeys {
  const blocked = (key: Key, link = false): VerdictKeys => ({
    blocked: true,
    reason: { tone: 'danger', key, link },
    computing: false,
  });
  if (!info.can_merge) return blocked('merge.reason.noPermission');
  if (info.merge_queue) return blocked('merge.reason.queue', true);
  if (info.is_draft) return blocked('merge.reason.draft');
  if (info.mergeable === 'CONFLICTING' || info.merge_state_status === 'DIRTY') {
    return blocked('merge.reason.conflicts');
  }
  if (info.merge_state_status === 'BEHIND') return blocked('merge.reason.behind');
  if (info.merge_state_status === 'BLOCKED') return blocked(blockedReason(info));
  if (isUnknown(info)) {
    return { blocked: true, reason: { tone: 'muted', key: 'merge.reason.checking', link: false }, computing: true };
  }
  if (!info.head_matches) {
    // The Develop screen has no Refresh: the session follows the pull request's new head by itself (§68).
    // A session that holds the follow (`held`) does not catch up by itself: it is refreshed in Review.
    return blocked(develop ? (held ? 'merge.reason.headMovedHeld' : 'merge.reason.headMovedDevelop') : 'merge.reason.headMoved');
  }
  if (info.merge_state_status === 'UNSTABLE') {
    return { blocked: false, reason: { tone: 'warn', key: 'merge.reason.unstable', link: false }, computing: false };
  }
  if (info.merge_state_status === 'CLEAN' || info.merge_state_status === 'HAS_HOOKS') {
    return { blocked: false, reason: { tone: 'ok', key: 'merge.reason.ready', link: false }, computing: false };
  }
  return { blocked: false, reason: null, computing: false };
}

function blockedReason(info: MergeInfo): Key {
  if (info.review_decision === 'REVIEW_REQUIRED') return 'merge.reason.reviewRequired';
  if (info.review_decision === 'CHANGES_REQUESTED') return 'merge.reason.changesRequested';
  if (info.checks_state !== null && info.checks_state !== 'SUCCESS') return 'merge.reason.checksFailed';
  return 'merge.reason.protected';
}

/** Whether the main button can start the merge (step 1): the method is
 * allowed and nothing blocks the merge. The commit title is not looked at yet. */
export function canStartMerge(params: { info: MergeInfo | null; method: MergeMethod | null; busy: boolean }): boolean {
  const { info, method, busy } = params;
  if (info === null || method === null || busy) return false;
  if (info.state !== 'open' || !info.methods.includes(method)) return false;
  return !verdictKeys(info).blocked;
}

/** Whether the `Confirm …` button (step 2) can be pressed: as `canStartMerge`,
 * and a method with a commit message needs a title. */
export function canConfirmMerge(params: {
  info: MergeInfo | null;
  method: MergeMethod | null;
  title: string;
  busy: boolean;
}): boolean {
  const { method, title } = params;
  if (!canStartMerge(params)) return false;
  return method === null || !hasCommitMessage(method) || title.trim().length > 0;
}

/** The body of `POST merge`: always the head the dialog showed; a rebase
 * sends neither title nor body. */
export function mergeRequestBody(method: MergeMethod, title: string, body: string, headSha: string) {
  return hasCommitMessage(method) ? { method, title, body, head_sha: headSha } : { method, head_sha: headSha };
}

/** Whether "Delete branch <name>" shows: merged — unless the repository deletes
 * it by itself; closed — always (GitHub's auto delete only works on merge). */
export function showDeleteBranch(info: MergeInfo): boolean {
  if (!info.can_delete_branch || info.head_branch === null) return false;
  if (info.state === 'merged') return !info.delete_branch_on_merge;
  return info.state === 'closed';
}

/** "Merged as <short sha>", or the plain "Merged" when GitHub gave no commit. */
export function mergedLine(info: MergeInfo, t: T): string {
  return info.merge_commit_sha === null ? t('common.merged') : t('merge.mergedAs', { sha: shortSha(info.merge_commit_sha) });
}

export type MergeVerb = 'merge' | 'close' | 'reopen' | 'delete branch' | 'ready' | 'draft';

const REFUSED_KEY: Record<MergeVerb, Key> = {
  merge: 'merge.refused.merge',
  close: 'merge.refused.close',
  reopen: 'merge.refused.reopen',
  'delete branch': 'merge.refused.deleteBranch',
  // One wording for both directions of the draft switch (docs/design.md §68).
  ready: 'merge.refused.change',
  draft: 'merge.refused.change',
};
const FAILED_KEY: Record<MergeVerb, Key> = {
  merge: 'merge.failed.merge',
  close: 'merge.failed.close',
  reopen: 'merge.failed.reopen',
  'delete branch': 'merge.failed.deleteBranch',
  ready: 'merge.failed.ready',
  draft: 'merge.failed.draft',
};

/** The dictionary key of a failure shown in the dialog (it takes `{message}`): a GitHub refusal (422)
 * is "GitHub refused the <verb>: <message>", anything else "Failed to <verb>: <message>". */
export function mergeFailureKey(verb: MergeVerb, status: number | null): Key {
  return status === 422 ? REFUSED_KEY[verb] : FAILED_KEY[verb];
}

/** The text of a failure shown in the dialog. */
export function mergeFailureText(verb: MergeVerb, status: number | null, message: string, t: T): string {
  return t(mergeFailureKey(verb, status), { message });
}

export type HeaderMergeKind = 'merge' | 'merged' | 'closed';

export interface HeaderMergeButton {
  kind: HeaderMergeKind;
  label: string;
  title: string;
}

/** The header button for a pull request's state (`null` is not read yet: `Merge`). */
export function headerMergeButton(state: PrState | null, t: T): HeaderMergeButton {
  switch (state) {
    case 'merged':
      return { kind: 'merged', label: t('common.merged'), title: t('common.prIsMerged') };
    case 'closed':
      return { kind: 'closed', label: t('diff.header.closed'), title: t('common.prIsClosed') };
    case 'open':
    case null:
      return { kind: 'merge', label: t('diff.header.merge'), title: t('diff.header.merge.title') };
  }
}

export interface PrStateBadge {
  icon: 'merged' | 'closed' | 'open' | 'draft';
  label: string;
}

/**
 * A pull request's mark. Merged and closed always get one. An open one gets a mark only when `draft` is given (the
 * session list, Issue #1167, which passes the session's `pr_draft`: `true` is the draft's, `false` or `null` the open
 * one's); without `draft` (the pull request picker, which has its own Draft badge) open shows nothing. A state not read
 * yet (`null`) shows nothing.
 */
export function prStateBadge(state: PrState | null, t: T, draft?: boolean | null): PrStateBadge | null {
  switch (state) {
    case 'merged':
      return { icon: 'merged', label: t('common.prIsMerged') };
    case 'closed':
      return { icon: 'closed', label: t('common.prIsClosed') };
    case 'open':
      if (draft === undefined) return null;
      return draft === true ? { icon: 'draft', label: t('common.prIsDraft') } : { icon: 'open', label: t('common.prIsOpen') };
    case null:
      return null;
  }
}

/** A merged pull request keeps the merge commit it showed: an answer for the
 * same pull request that is still merged but names no commit (GitHub's read a
 * moment after the merge) must not shrink "Merged as <sha>" to "Merged". */
export function keepMergeCommit(prev: MergeInfo | undefined, next: MergeInfo): MergeInfo {
  if (prev?.state === 'merged' && next.state === 'merged' && next.merge_commit_sha === null && prev.merge_commit_sha !== null) {
    return { ...next, merge_commit_sha: prev.merge_commit_sha };
  }
  return next;
}

/** The pull requests below this one that a merge also merges (Issue #877,
 * docs/design.md §16 「stack の PR と非同期のマージ」): empty when it is not in a
 * stack or is its lowest open step. */
export function stackBelow(info: MergeInfo): MergeStackBelow[] {
  return info.stack?.below ?? [];
}

/** The warning above the list of the pull requests that a merge also merges
 * (`null` when there are none). */
export function stackNotice(info: MergeInfo, t: T): string | null {
  const stack = info.stack;
  if (stack === null || stack.below.length === 0) return null;
  const key = stack.below.length === 1 ? 'merge.stack.noticeOne' : 'merge.stack.noticeMany';
  return t(key, { position: stack.position, size: stack.size });
}

/** The one line above Confirm: `Also merges #141, #140 below this one.`, the
 * numbers in `below`'s order (`null` when there are none). */
export function alsoMergesLine(info: MergeInfo, t: T): string | null {
  const below = stackBelow(info);
  if (below.length === 0) return null;
  const numbers = below.map((p) => `#${p.number}`).join(t('merge.stack.numberSep'));
  return t('merge.stack.alsoMerges', { numbers });
}

/** Status 0 that comes back after this long is a connection cut while GitHub
 * may be merging (the server waits up to 30 seconds, WKWebView's fetch gives
 * up after about 60); a 0 that comes back at once is a plain failure. */
export const UNFINISHED_AFTER_MS = 25_000;

/** A merge write whose outcome is not known yet, so it is not a failure
 * (Issue #877): the server's 504 (GitHub accepted it but has not finished), a
 * 422 `merge_in_progress` (an earlier request of the same pull request is
 * still running) and status 0 after `UNFINISHED_AFTER_MS` (`elapsedMs` since
 * the request was sent). The dialog says so and reads the merge box again. */
export function isUnfinishedMerge(err: unknown, elapsedMs: number): boolean {
  if (!(err instanceof ApiError)) return false;
  return err.status === 504 || err.code === 'merge_in_progress' || (err.status === 0 && elapsedMs >= UNFINISHED_AFTER_MS);
}
