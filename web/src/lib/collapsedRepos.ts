// Which repos a list has folded, one set of repo ids per list, each under its own
// `localStorage` key: the Review session list's (Issue #343, docs/design.md §1
// "リポジトリ単位で畳む", `COLLAPSED_REPOS_KEY`) and the Develop worktree list's
// (Issue #1502, §59 "リポジトリごとに畳む", `DEVELOP_COLLAPSED_REPOS_KEY`). Persisted
// by repo id so a repo the reader never uses stays folded across panel opens. Kept
// live in `store.ts`'s `collapsedRepos` / `developCollapsedRepos` (seeded from
// `loadRepoIdSet`); the Review one is shared by
// `SessionSwitcher`'s popover and `SessionPanelInline`'s in-flow panel — the
// same shape and reasoning as `lspTrustDismissed.ts`. Known and accepted:
// recreating the DB renumbers ids, so a different repo can come up folded.
// Only a recreated DB reuses ids — within one DB ids are AUTOINCREMENT, and a
// deleted repo's id is dropped once its DELETE succeeds or 404s (Issue #401).
// Another window's write is read again by `store.ts` (`storage` event, §89).
//
// Same best-effort contract as `lspTrustDismissed.ts`: nothing here throws;
// a missing key, malformed JSON or unavailable `localStorage` reads as "no
// repo folded" and a failed write just isn't remembered.

export const COLLAPSED_REPOS_KEY = 'serpiff-collapsed-repos';
/** The Develop worktree list's own set (Issue #1502, docs/design.md §59 「リポジトリごとに畳む」): the repos one only reviews and the repos one makes worktrees in differ. */
export const DEVELOP_COLLAPSED_REPOS_KEY = 'serpiff-develop-collapsed-repos';

/** The set of repo ids stored under `key`. Never throws. */
export function loadRepoIdSet(key: string): Set<number> {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is number => typeof v === 'number'));
  } catch {
    return new Set();
  }
}

/** Best-effort write-through of `next` to `localStorage` under `key`. */
export function persistRepoIdSet(key: string, next: ReadonlySet<number>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...next]));
  } catch {
    // Best-effort persistence only.
  }
}

/** `prev` with `id` folded (`collapsed`) or unfolded. Returns `prev` itself
 * when nothing changes. */
export function withRepoCollapsed(
  prev: ReadonlySet<number>,
  id: number,
  collapsed: boolean,
): ReadonlySet<number> {
  if (prev.has(id) === collapsed) return prev;
  const next = new Set(prev);
  if (collapsed) next.add(id);
  else next.delete(id);
  return next;
}
