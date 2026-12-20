// Pure parts of the review-request chip and its dialog (Issues #497, #532,
// docs/design.md §34): the count, the labels and the grouping by repo.
// Framework-free, like `lib/headerNotices.ts` (apart from the one store
// action at the end).

import type { ReviewRequestEntry, ReviewRequestSeenItem, ReviewRequestsResponse } from '../api/types';
import type { T } from '../i18n';
import { useAppStore } from '../store';

/** The rows the list and the chip's number show: everything but the Dismissed
 * ones (Issue #532, docs/design.md §34 「Dismiss と新規」). */
export function activeReviewRequests(items: readonly ReviewRequestEntry[]): ReviewRequestEntry[] {
  return items.filter((i) => !i.dismissed);
}

/** The rows under `Dismissed (K)`. */
export function dismissedReviewRequests(items: readonly ReviewRequestEntry[]): ReviewRequestEntry[] {
  return items.filter((i) => i.dismissed);
}

/** The count the chip shows: the rows that are not Dismissed, NOT `total` (which
 * also counts the rows past each search's `first: 50`; §34 「チップ」).
 * `undefined` while there is no value yet — the chip is not drawn then, but a
 * `0` is (the grey chip). */
export function reviewRequestCount(data: ReviewRequestsResponse | undefined): number | undefined {
  return data === undefined ? undefined : activeReviewRequests(data.items).length;
}

/** How many rows are new — what the chip's red dot and the Dock badge say
 * (§34). `!dismissed &&` is belt and braces: the server already clears `new`
 * on a Dismissed row. */
export function reviewRequestNewCount(data: ReviewRequestsResponse | undefined): number {
  return data?.items.filter((i) => !i.dismissed && i.new).length ?? 0;
}

/** The chip's `aria-label` / `title` — always the plural, even for 1
 * (docs/design.md §7 "件数の文言"), like `noticesLabel`. 0 rows reads `No review requests`;
 * with new rows it adds how many. */
export function reviewRequestsLabel(count: number, newCount: number, t: T): string {
  if (count <= 0) return t('reviewRequests.label.none');
  return newCount > 0 ? t('reviewRequests.label.countNew', { n: count, new: newCount }) : t('reviewRequests.label.count', { n: count });
}

/** The dialog's heading: `Review requests (N)` with the chip's N (Dismissed
 * rows left out), or `(50 of 87)` once `total` is more than the rows that came
 * back (`total` is as the server sent it). */
export function reviewRequestsHeading(data: ReviewRequestsResponse, t: T): string {
  const shown = activeReviewRequests(data.items).length;
  return data.total > data.items.length
    ? t('reviewRequests.headingOf', { shown, total: data.total })
    : t('reviewRequests.headingCount', { shown });
}

/** A row's identity on the wire (the write endpoints take owner / name /
 * number, lower-cased on the server; the dialog only compares rows of one
 * response, so the exact spelling is enough). */
export function reviewRequestKey(entry: Pick<ReviewRequestEntry, 'owner' | 'name' | 'number'>): string {
  return `${entry.owner}/${entry.name}#${entry.number}`;
}

/** The cache after Dismiss (`dismissed: true`; the row stops being new, as the
 * server also records it as seen) or Restore (`false`; stays not new). Only the
 * row named by `target` changes, and only if it is still the same request
 * (`requested_at`) — a refetch may have brought a re-request. */
export function withReviewRequestDismissed(
  data: ReviewRequestsResponse,
  target: ReviewRequestSeenItem,
  dismissed: boolean,
): ReviewRequestsResponse {
  return mapMatching(data, target, (i) => ({ ...i, dismissed, new: false }));
}

/** The cache with one row put back to `previous` (a failed Dismiss / Restore). */
export function withReviewRequestFlags(
  data: ReviewRequestsResponse,
  target: ReviewRequestSeenItem,
  previous: { dismissed: boolean; new: boolean },
): ReviewRequestsResponse {
  return mapMatching(data, target, (i) => ({ ...i, ...previous }));
}

function mapMatching(
  data: ReviewRequestsResponse,
  target: ReviewRequestSeenItem,
  f: (entry: ReviewRequestEntry) => ReviewRequestEntry,
): ReviewRequestsResponse {
  const key = reviewRequestKey(target);
  return {
    ...data,
    items: data.items.map((i) => (reviewRequestKey(i) === key && i.requested_at === target.requested_at ? f(i) : i)),
  };
}

/** What closing the dialog marks as seen: every new row of `data` (§34
 * 「ダイアログ」 — rows that arrived by a refetch while it was open were drawn
 * with a dot too). Empty when none is new. */
export function seenItemsFor(data: ReviewRequestsResponse | undefined): ReviewRequestSeenItem[] {
  return (data?.items ?? [])
    .filter((i) => !i.dismissed && i.new)
    .map((i) => ({ owner: i.owner, name: i.name, number: i.number, requested_at: i.requested_at }));
}

/** The cache with those items' rows no longer new (so the dots go at once). */
export function withReviewRequestsSeen(
  data: ReviewRequestsResponse,
  items: readonly ReviewRequestSeenItem[],
): ReviewRequestsResponse {
  const keys = new Map(items.map((i) => [reviewRequestKey(i), i.requested_at]));
  return {
    ...data,
    items: data.items.map((i) => (keys.get(reviewRequestKey(i)) === i.requested_at ? { ...i, new: false } : i)),
  };
}

export interface ReviewRequestGroup {
  repoId: number;
  /** The section heading is this repo's `owner/name` (same as the PR picker's);
   * the dialog draws it with `RepoLabel`. */
  owner: string;
  name: string;
  items: ReviewRequestEntry[];
}

/** Groups `items` by `repo_id`. The server sends them newest `updated_at`
 * first, so the first row of each repo is its newest, and keeping the order
 * of first appearance sorts the repos by their newest row (§34 「ダイアログ」);
 * rows keep their order inside a group. */
export function groupReviewRequests(items: readonly ReviewRequestEntry[]): ReviewRequestGroup[] {
  const groups = new Map<number, ReviewRequestGroup>();
  for (const item of items) {
    let group = groups.get(item.repo_id);
    if (group === undefined) {
      group = { repoId: item.repo_id, owner: item.owner, name: item.name, items: [] };
      groups.set(item.repo_id, group);
    }
    group.items.push(item);
  }
  return [...groups.values()];
}

/** The `Create session` request body: a PR session on a Managed worktree
 * (no `external_worktree`; §34 「ダイアログ」). */
export function createSessionBodyFor(entry: Pick<ReviewRequestEntry, 'repo_id' | 'number'>) {
  return { repo_id: entry.repo_id, kind: { type: 'pull_request' as const, number: entry.number } };
}

/**
 * What the dialog's "open this session" does: close the dialog and open the
 * session in the Review mode (`openSessionInReview`: from the Develop mode, whose
 * footer also has the chip, it switches to Review first; `developSessionId` is
 * kept; docs/design.md §34 「ダイアログ」, Issue #1138) — but only while the dialog is still open. A creation started from
 * it can finish after it was closed (the request outlives the row, §34); the
 * reader may be looking at another session by then, and must not be moved.
 * Returns whether it moved.
 */
export function openSessionFromReviewRequests(sessionId: number): boolean {
  const { reviewRequestsOpen, setReviewRequestsOpen, openSessionInReview } = useAppStore.getState();
  if (!reviewRequestsOpen) return false;
  setReviewRequestsOpen(false);
  openSessionInReview(sessionId);
  return true;
}
