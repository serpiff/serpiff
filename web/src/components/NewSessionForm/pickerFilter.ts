// The picker dialogs' as-you-type filtering (docs/design.md §1
// 「ピッカーの開き方」): the query is trimmed and compared case-insensitively.

import type { BranchPickerEntry, PullRequestPickerEntry } from '../../api/types';

function normalize(query: string): string {
  return query.trim().toLowerCase();
}

/** PRs whose number starts with the query (a leading `#` is ignored). An empty query keeps
 * everything. Titles are not matched: a title is searched (docs/design.md §1 「PR の検索」). */
export function filterPullRequests(
  entries: PullRequestPickerEntry[],
  query: string,
): PullRequestPickerEntry[] {
  const q = normalize(query).replace(/^#/, '');
  if (q === '') return entries;
  return entries.filter((e) => String(e.number).startsWith(q));
}

/** Branches whose name contains the query. An empty query keeps everything. */
export function filterBranches(entries: BranchPickerEntry[], query: string): BranchPickerEntry[] {
  const q = normalize(query);
  if (q === '') return entries;
  return entries.filter((e) => e.name.toLowerCase().includes(q));
}
