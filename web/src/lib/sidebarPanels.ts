// The left sidebar's panels (docs/design.md §13「レールと 1 区画ずつの表示」, Issue #988): which
// there are, in the rail's order, and how the saved open panel is read. Pure, so the migration
// from the pre-#988 per-panel collapsed flags and the hidden-panel fallback are unit-testable
// apart from the store and `components/Sidebar/`. (This replaces `lib/sidebarSplit.ts`: with one
// panel open at a time there are no weights, dividers or heights to share.)

/** The left rail's panels, top to bottom (§13). Reviewers, Conversations, Threads and Checks are
 * PR sessions only; Commits (read-only) hides those four too. */
export const LEFT_PANEL_ORDER = ['files', 'calls', 'callers', 'reviewers', 'conversation', 'threads', 'checks'] as const;

export type SidebarPanelId = (typeof LEFT_PANEL_ORDER)[number];

/** Every panel the left rail shows, top to bottom. (Suggestions and Questions are in the right
 * panel, §47.) */
export const SIDEBAR_PANEL_ORDER: readonly SidebarPanelId[] = LEFT_PANEL_ORDER;

/** The panel a fresh install opens, the one shown in place of a saved panel this session hides,
 * and the first `sidebarLastPanel`. */
export const DEFAULT_SIDEBAR_PANEL: SidebarPanelId = 'files';

export function isSidebarPanelId(value: unknown): value is SidebarPanelId {
  return typeof value === 'string' && (SIDEBAR_PANEL_ORDER as readonly string[]).includes(value);
}

/** The id of a panel's body, which its rail icon controls (`aria-controls`). */
export function sidebarPanelBodyId(id: SidebarPanelId): string {
  return `sidebar-panel-${id}`;
}

/** The pre-#988 per-panel flags (persist version <= 9) and the new defaults they meant when the
 * key was missing: only Files was open (Issue #392). */
type LegacyLeftState = {
  sidebarCollapsed?: unknown;
} & Partial<Record<`${SidebarPanelId}PanelCollapsed`, unknown>>;

/**
 * Persist version 10: the saved left state from before Issue #988 as `sidebarPanel`. A closed
 * sidebar (`sidebarCollapsed: true`) stays closed (null); an open one opens the topmost panel
 * that is both still on the left and was open (`…PanelCollapsed: false`, a missing key being the
 * old default: Files open, the rest closed), or Files if none was. Suggestions and Questions are
 * not candidates (§13: they move to the right panel).
 */
export function migrateSidebarPanel(legacy: LegacyLeftState): SidebarPanelId | null {
  if (legacy.sidebarCollapsed === true) return null;
  for (const id of LEFT_PANEL_ORDER) {
    const collapsed = legacy[`${id}PanelCollapsed`];
    if (collapsed === false || (collapsed === undefined && id === DEFAULT_SIDEBAR_PANEL)) return id;
  }
  return DEFAULT_SIDEBAR_PANEL;
}

/** The panel to draw for the saved `panel` (§13「開いている区画がそのセッションで隠れるとき」): the
 * saved one, or Files when this session hides it (Reviewers on a local branch, say). The saved
 * value is never rewritten, so the PR session shows the original panel again. null stays closed. */
export function effectiveSidebarPanel(panel: SidebarPanelId | null, hidden: (id: SidebarPanelId) => boolean): SidebarPanelId | null {
  if (panel === null) return null;
  return hidden(panel) ? DEFAULT_SIDEBAR_PANEL : panel;
}
