// Pure operations on the terminal layout (docs/design.md §27 「タブと分割」): the tabs of a
// session's panel, each 1 to 4 panes side by side. Framework-free, like `terminalConnection.ts`;
// `components/Terminal/TerminalPanel.tsx` applies them and PUTs the result.
//
// Every function returns a new layout (or the same object when nothing changed) and never mutates.

import type { TerminalLayout, TerminalShellState, TerminalTab } from '../api/types';

/** Panes in one tab, and shells in the whole session (the server refuses more with 400). */
export const MAX_PANES_PER_TAB = 4;
export const MAX_SHELLS = 8;
/** The narrowest a pane may be dragged to. */
export const MIN_PANE_WIDTH_PX = 160;

/** Why [+] / [⫿] is disabled (the hover text). */
export type AddBlock = 'maxShells' | 'maxPanes';

export function shellCount(layout: TerminalLayout): number {
  return layout.tabs.reduce((n, tab) => n + tab.panes.length, 0);
}

export function allShells(layout: TerminalLayout): string[] {
  return layout.tabs.flatMap((tab) => tab.panes);
}

export function activeTab(layout: TerminalLayout): TerminalTab | undefined {
  return layout.tabs.find((tab) => tab.id === layout.active_tab) ?? layout.tabs[0];
}

/** The tab's focused pane; the first one when the layout has no entry for it. */
export function focusedShell(layout: TerminalLayout, tab: TerminalTab): string {
  const f = layout.focused[tab.id];
  return f !== undefined && tab.panes.includes(f) ? f : tab.panes[0];
}

/** The title a tab's name shows: the focused pane's, or, while that shell has none yet (a pane
 * just split off), the first other pane's that has one — so the name does not drop to the bare
 * number and back, shifting the bar, on every split. */
export function tabTitle(layout: TerminalLayout, tab: TerminalTab, titles: Record<string, string>): string {
  const focused = focusedShell(layout, tab);
  for (const id of [focused, ...tab.panes.filter((p) => p !== focused)]) {
    const title = titles[id];
    if (title !== undefined && title !== '') return title;
  }
  return '';
}

/** Why a new tab cannot be added, or `null`. */
export function addTabBlock(layout: TerminalLayout): AddBlock | null {
  return shellCount(layout) >= MAX_SHELLS ? 'maxShells' : null;
}

/** Why the active tab's focused pane cannot be split, or `null`. */
export function splitBlock(layout: TerminalLayout): AddBlock | null {
  const tab = activeTab(layout);
  if (tab === undefined) return null;
  if (tab.panes.length >= MAX_PANES_PER_TAB) return 'maxPanes';
  return shellCount(layout) >= MAX_SHELLS ? 'maxShells' : null;
}

// --- ids and numbers ----------------------------------------------------------------------------
// The layout has no field for a tab's number, and the server stores the layout as it is given, so
// the number lives in the id: `t<number>` (the server's initial tab is `t1`) or `t<number>-<random>`.
// A reload or another window reads the same numbers back.

const TAB_ID_NUMBER = /^t(\d+)(?:-|$)/;

/** The number a tab shows. A tab whose id was not made by this code (it cannot happen unless
 * something else PUT it) shows its position. */
export function tabNumber(tab: TerminalTab, index: number): number {
  const m = TAB_ID_NUMBER.exec(tab.id);
  return m === null ? index + 1 : Number(m[1]);
}

/** The next number: after the biggest one in the layout, and after every number this window has
 * handed out for the session (`handedOut`), so a tab closed in this window does not give its
 * number to the next one. A reload forgets the closed ones. */
export function nextTabNumber(layout: TerminalLayout, handedOut: number): number {
  let max = handedOut;
  layout.tabs.forEach((tab, i) => {
    max = Math.max(max, tabNumber(tab, i));
  });
  return max + 1;
}

/** `suffix`: 8 random hex characters (`randomSuffix`; a parameter so tests are deterministic). */
export function newTabId(number: number, suffix: string): string {
  return `t${number}-${suffix}`;
}

export function newShellId(suffix: string): string {
  return `s-${suffix}`;
}

/** 8 random `[0-9a-f]` characters. */
export function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// --- edits --------------------------------------------------------------------------------------

/** Appends a tab with one pane and makes it the active, focused one. No change at the shell limit. */
export function addTab(layout: TerminalLayout, tabId: string, shellId: string): TerminalLayout {
  if (addTabBlock(layout) !== null) return layout;
  return {
    tabs: [...layout.tabs, { id: tabId, panes: [shellId], sizes: [1] }],
    active_tab: tabId,
    focused: { ...layout.focused, [tabId]: shellId },
  };
}

/** Splits the active tab's focused pane: the new pane goes to its right, and every pane of the tab
 * gets the same width (§27「タブと分割」; widths dragged before are not kept). The new pane gets the
 * focus. No change at a limit. */
export function splitFocused(layout: TerminalLayout, shellId: string): TerminalLayout {
  const tab = activeTab(layout);
  if (tab === undefined || splitBlock(layout) !== null) return layout;
  const at = tab.panes.indexOf(focusedShell(layout, tab));
  const panes = [...tab.panes.slice(0, at + 1), shellId, ...tab.panes.slice(at + 1)];
  const sizes = panes.map(() => 1 / panes.length);
  return {
    tabs: layout.tabs.map((t) => (t.id === tab.id ? { ...t, panes, sizes } : t)),
    active_tab: tab.id,
    focused: { ...layout.focused, [tab.id]: shellId },
  };
}

/** The shells a close would stop: the tab's all, or the pane's one. */
export function shellsOfTab(layout: TerminalLayout, tabId: string): string[] {
  return layout.tabs.find((t) => t.id === tabId)?.panes ?? [];
}

/** Removes a tab. The active tab moves to the neighbour on its right (the left one for the last
 * tab). The result may have no tabs: the caller then PUTs `{ tabs: [] }` and closes the panel. */
export function closeTab(layout: TerminalLayout, tabId: string): TerminalLayout {
  const i = layout.tabs.findIndex((t) => t.id === tabId);
  if (i < 0) return layout;
  const tabs = layout.tabs.filter((t) => t.id !== tabId);
  const focused = { ...layout.focused };
  delete focused[tabId];
  let active = layout.active_tab;
  if (active === tabId) active = (tabs[i] ?? tabs[i - 1])?.id ?? '';
  return { tabs, active_tab: active, focused };
}

/** Removes a pane; its width goes to the pane on its left (on its right for the first one), which
 * takes the focus when the closed pane had it. The tab's last pane closes the tab. */
export function closePane(layout: TerminalLayout, tabId: string, shellId: string): TerminalLayout {
  const tab = layout.tabs.find((t) => t.id === tabId);
  if (tab === undefined) return layout;
  const at = tab.panes.indexOf(shellId);
  if (at < 0) return layout;
  if (tab.panes.length === 1) return closeTab(layout, tabId);
  const heir = at > 0 ? at - 1 : 1;
  const sizes = tab.sizes.slice();
  sizes[heir] += sizes[at];
  sizes.splice(at, 1);
  const panes = tab.panes.filter((s) => s !== shellId);
  const focused = { ...layout.focused };
  if (focused[tabId] === shellId) focused[tabId] = tab.panes[heir];
  return { ...layout, tabs: layout.tabs.map((t) => (t.id === tabId ? { ...t, panes, sizes } : t)), focused };
}

export function setActiveTab(layout: TerminalLayout, tabId: string): TerminalLayout {
  if (layout.active_tab === tabId || !layout.tabs.some((t) => t.id === tabId)) return layout;
  return { ...layout, active_tab: tabId };
}

export function setFocusedShell(layout: TerminalLayout, tabId: string, shellId: string): TerminalLayout {
  const tab = layout.tabs.find((t) => t.id === tabId);
  if (tab === undefined || !tab.panes.includes(shellId) || layout.focused[tabId] === shellId) return layout;
  return { ...layout, focused: { ...layout.focused, [tabId]: shellId } };
}

/** Nothing changes when the tab is gone or its pane count is no longer `sizes`' (a pane was closed
 * or added during a drag). */
export function setSizes(layout: TerminalLayout, tabId: string, sizes: number[]): TerminalLayout {
  const tab = layout.tabs.find((t) => t.id === tabId);
  if (tab === undefined || tab.sizes.length !== sizes.length) return layout;
  return { ...layout, tabs: layout.tabs.map((t) => (t.id === tabId ? { ...t, sizes } : t)) };
}

/** `⌘⇧[` / `⌘⇧]`: the tab `step` away from the active one, wrapping around. */
export function switchTab(layout: TerminalLayout, step: 1 | -1): TerminalLayout {
  const n = layout.tabs.length;
  if (n < 2) return layout;
  const i = layout.tabs.findIndex((t) => t.id === layout.active_tab);
  return setActiveTab(layout, layout.tabs[(Math.max(i, 0) + step + n) % n].id);
}

/** `⌘⌥←` / `⌘⌥→`: the pane next to the focused one in the active tab. Stops at the ends. */
export function moveFocus(layout: TerminalLayout, step: 1 | -1): TerminalLayout {
  const tab = activeTab(layout);
  if (tab === undefined) return layout;
  const to = tab.panes.indexOf(focusedShell(layout, tab)) + step;
  if (to < 0 || to >= tab.panes.length) return layout;
  return setFocusedShell(layout, tab.id, tab.panes[to]);
}

// --- resizing -----------------------------------------------------------------------------------

/** Moves the boundary between pane `boundary` and `boundary + 1` by `deltaPx` (positive = right),
 * starting from `start` sizes in a row `widthPx` wide. The two neighbours trade width; the rest
 * keep theirs. Neither goes under {@link MIN_PANE_WIDTH_PX} (or an equal share, in a row too narrow
 * for that). */
export function dragBoundary(start: number[], boundary: number, deltaPx: number, widthPx: number): number[] {
  if (boundary < 0 || boundary + 1 >= start.length || !(widthPx > 0)) return start;
  const min = Math.min(MIN_PANE_WIDTH_PX / widthPx, 1 / start.length);
  const pair = start[boundary] + start[boundary + 1];
  // A pair narrower than two minimums (a pane already squeezed) splits in the middle at most.
  const lo = Math.min(min, pair / 2);
  const left = Math.min(Math.max(start[boundary] + deltaPx / widthPx, lo), pair - lo);
  const next = start.slice();
  next[boundary] = left;
  next[boundary + 1] = pair - left;
  return next;
}

// --- reconciling with the server ----------------------------------------------------------------

/** Whether a shell is in the layout. */
export function hasShell(layout: TerminalLayout, shellId: string): boolean {
  return layout.tabs.some((t) => t.panes.includes(shellId));
}

/** Whether any of `shells` is running a foreground command. */
export function anyBusy(shells: string[], states: Record<string, { state: TerminalShellState }>): boolean {
  return shells.some((s) => states[s]?.state === 'busy');
}
