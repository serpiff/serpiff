// The Develop screen's Changes (docs/design.md §69): the rules around the worktree snapshot — which range is
// shown, the words of the band, the empty and failure messages, and when the snapshot is taken again. Pure, so
// they are tested without React.

import type { DevelopStatusEntry, WorktreeChanges, WorktreeChangesRange } from '../api/types';
import type { T } from '../i18n';

/**
 * The band's ranges (§69 「範囲」, §103): the two the server takes plus `files`, which reads the worktree's files one by one
 * in full and is the web's own — the server is never sent it (`snapshotRange`).
 */
export type DevelopRange = WorktreeChangesRange | 'files';

/** What `Files` has open in a worktree (§103): the file and where its text was scrolled to. */
export interface DevelopFilesView {
  path: string | null;
  /** The text's scroll offset in px. */
  scrollTop: number;
  /** Where the text was left, as the line at the top and how far into it: put back by line (the rows under which notes stand are taller than a line, so px is not the same place after the text is drawn again). */
  top?: { line: number; offset: number };
  /** A jump to a line of the file (a note's, §103): the text lands there and lights it, once (`nonce` tells a second jump to the same line). */
  jump?: { line: number; start: number; nonce: number };
}

/** The ranges, in the order of the band's segments. */
export const DEVELOP_RANGES: readonly DevelopRange[] = ['branch', 'unpushed', 'files'];

/** The `range` the snapshot is taken with (§103): `Files` reads the same snapshot as `Branch`, so its tree is the one Branch's diff shows. */
export function snapshotRange(range: DevelopRange): WorktreeChangesRange {
  return range === 'files' ? 'branch' : range;
}

/**
 * The range shown for a worktree (§69 「範囲」): what the reader picked, else `unpushed` when there is a pull
 * request target and `branch` when there is none. A pick of `unpushed` that has lost its pull request target goes
 * back to `branch` (the pick itself is left, so it comes back with the target). `canFiles` is false on the narrow screen.
 */
export function effectiveRange(picked: DevelopRange | undefined, hasPrTarget: boolean, canFiles = true): DevelopRange {
  // `Files` is not offered where the screen is narrow (§98, §103): the pick is left, so it comes back on the wide screen.
  if (picked === undefined || (picked === 'files' && !canFiles)) return hasPrTarget ? 'unpushed' : 'branch';
  return picked === 'unpushed' && !hasPrTarget ? 'branch' : picked;
}

/** `1 commit` / `3 commits`. */
export function commitsText(n: number, t: T): string {
  return n === 1 ? t('develop.changes.commits.one') : t('develop.changes.commits.other', { n });
}

/** `1 uncommitted file` / `2 uncommitted files`. */
export function uncommittedText(n: number, t: T): string {
  return n === 1 ? t('develop.changes.uncommitted.one') : t('develop.changes.uncommitted.other', { n });
}

/**
 * The band's summary (§69 「帯」): `N commits and M uncommitted files ahead of <base branch>` for `branch`, `… ahead
 * of #<number>` for `unpushed`. A side with 0 is written too.
 */
export function summaryText(info: Pick<WorktreeChanges, 'range' | 'commits_ahead' | 'uncommitted_files' | 'pr_number'>, baseName: string, t: T): string {
  const target = info.range === 'unpushed' && info.pr_number !== null ? `#${info.pr_number}` : baseName;
  return t('develop.changes.summary', {
    commits: commitsText(info.commits_ahead, t),
    files: uncommittedText(info.uncommitted_files, t),
    target,
  });
}

/** What is shown for an empty diff: `Everything is pushed.` for `unpushed`, else `No changes.`. */
export function emptyText(range: DevelopRange, t: T): string {
  return range === 'unpushed' ? t('develop.changes.pushed') : t('develop.changes.empty');
}

/** The words for a failed snapshot, by the server's `code` (§69 「画面」); a code not listed shows the error's own message. */
export function snapshotFailureText(code: string | undefined, message: string, t: T): string {
  switch (code) {
    case 'worktree_missing':
      return t('develop.changes.error.worktreeMissing');
    case 'pr_head_missing':
      return t('develop.changes.error.prHeadMissing');
    case 'unborn_head':
      return t('develop.changes.error.unbornHead');
    default:
      return t('develop.changes.error.other', { message });
  }
}

/** Whether any chat of the worktree's session is answering now (the Develop status's `busy`). */
export function sessionBusy(status: readonly DevelopStatusEntry[] | undefined, sessionId: number | null): boolean {
  if (status === undefined || sessionId === null) return false;
  return status.some((e) => e.session_id === sessionId && e.claude === 'busy');
}
