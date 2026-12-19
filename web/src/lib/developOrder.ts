// Reordering the Develop list's cards (docs/design.md §59 「カードと並べ替え」): the pure part. A range is the repositories' cards, or the
// worktree cards of one repository; the functions here turn "this card goes to this gap" into the ids in their new order.

import type { DevelopGroup, DevelopWorktree } from './develop';

/** What a reorder writes (`PUT /api/develop/order`'s body, in camel case): the repositories, or the worktrees of one repository, in their new order. */
export type DevelopOrderChange = { repoIds: number[] } | { repoId: number; sessionIds: number[] };

/** The worktree cards of a repository that take part in reordering: the ones that have a session, so not the default-branch row (pinned first) and not a worktree being made. */
export function orderedWorktrees(group: DevelopGroup): DevelopWorktree[] {
  return group.worktrees.filter((w) => !w.isClone && w.sessionId !== null && w.creatingKey === null);
}

/** A worktree card that can be grabbed: in the range, and neither being deleted nor in a repository being deleted. */
export function worktreeGrabbable(worktree: DevelopWorktree, group: DevelopGroup): boolean {
  return group.deleting !== true && !worktree.isClone && worktree.sessionId !== null && worktree.creatingKey === null && !worktree.rows.some((r) => r.removing || r.repoDeleting === true);
}

/** A repository card that can be grabbed: not while it is being deleted. */
export function repoGrabbable(group: DevelopGroup): boolean {
  return group.deleting !== true;
}

/** `ids` with `id` taken out and put in the gap `slot` (0 = before the first card, `ids.length` = after the last; counted in `ids` as it was). */
export function moveToSlot<T>(ids: readonly T[], id: T, slot: number): T[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  const rest = ids.filter((x) => x !== id);
  // The gaps after `from` shift down by one once the card is out.
  const to = slot > from ? slot - 1 : slot;
  rest.splice(Math.max(0, Math.min(rest.length, to)), 0, id);
  return rest;
}

/** `ids` with `id` moved one place (`-1` up, `1` down); `null` at the end it cannot go past, or when `id` is not there. */
export function moveByOne<T>(ids: readonly T[], id: T, delta: -1 | 1): T[] | null {
  const from = ids.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  return moveToSlot(ids, id, delta > 0 ? to + 1 : to);
}

/** The gap a pointer at `y` is in: the number of cards whose middle is above it. `tops` and `bottoms` are the cards' edges in one coordinate system, in order. */
export function slotAt(y: number, tops: readonly number[], bottoms: readonly number[]): number {
  let slot = 0;
  for (let i = 0; i < tops.length; i++) if ((tops[i] + bottoms[i]) / 2 < y) slot = i + 1;
  return slot;
}

/** Every item of `list` that is in `ids` gets `develop_position` = its index in `ids` (what the server writes); the others are left as they are. */
export function withPositions<T extends { id: number; develop_position: number | null }>(list: readonly T[], ids: readonly number[]): T[] {
  const position = new Map<number, number>();
  ids.forEach((id) => {
    if (!position.has(id)) position.set(id, position.size);
  });
  return list.map((item) => (position.has(item.id) ? { ...item, develop_position: position.get(item.id)! } : item));
}

/** The request body of a change. */
export function orderBody(change: DevelopOrderChange): { repo_ids: number[] } | { repo_id: number; session_ids: number[] } {
  return 'repoIds' in change ? { repo_ids: change.repoIds } : { repo_id: change.repoId, session_ids: change.sessionIds };
}
