// Which sections of the Develop list are folded (Issue #1549, docs/design.md §59 「区画ごとに畳む」): `"chats"`, `"bots"` and
// `"worktrees"`, as a JSON array under one `localStorage` key. Kept live in `store.ts`'s `developCollapsedSections` (seeded from
// `loadCollapsedSections`) and read again from another window's write (`storage` event, §89), like `collapsedRepos.ts`.
//
// Same best-effort contract as `collapsedRepos.ts`: nothing here throws; a missing key, malformed JSON, unknown values or an
// unavailable `localStorage` read as "nothing folded" and a failed write just isn't remembered.

export const DEVELOP_COLLAPSED_SECTIONS_KEY = 'serpiff-develop-collapsed-sections';

export type DevelopSection = 'chats' | 'bots' | 'worktrees';

const SECTIONS: readonly DevelopSection[] = ['chats', 'bots', 'worktrees'];

function isSection(v: unknown): v is DevelopSection {
  return SECTIONS.includes(v as DevelopSection);
}

/** The set of folded sections stored under `key`. Never throws. */
export function loadCollapsedSections(key: string = DEVELOP_COLLAPSED_SECTIONS_KEY): Set<DevelopSection> {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter(isSection));
  } catch {
    return new Set();
  }
}

/** Best-effort write-through of `next` to `localStorage` under `key`. */
export function persistCollapsedSections(key: string, next: ReadonlySet<DevelopSection>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...next]));
  } catch {
    // Best-effort persistence only.
  }
}

/** `prev` with `section` folded (`collapsed`) or unfolded. Returns `prev` itself when nothing changes. */
export function withSectionCollapsed(prev: ReadonlySet<DevelopSection>, section: DevelopSection, collapsed: boolean): ReadonlySet<DevelopSection> {
  if (prev.has(section) === collapsed) return prev;
  const next = new Set(prev);
  if (collapsed) next.add(section);
  else next.delete(section);
  return next;
}
