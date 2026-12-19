// The Develop screen's right panel (docs/design.md §68 「画面」): which panels the rail has, the saved
// width and the rule that decides whether the open panel sits beside the chat or floats over it. Pure,
// so the store, the screen and the resizer share one definition and the rule is tested without the DOM.

import { RAIL_WIDTH } from './sidebarLayout';
import { clampSidebarWidth, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from './sidebarWidth';
import type { SidebarPanelId } from './sidebarPanels';

/** The panels of the Develop rail, top to bottom: the same order and ids as the Review rail's
 * (`reviewers` is Details, §54). Files, Calls and Usages hang on the worktree's changes (docs/design.md §69), so
 * they are there only while the diff is shown; Threads is not here: it hangs on diff rows. */
export const DEVELOP_PANEL_ORDER = ['files', 'calls', 'callers', 'reviewers', 'conversation', 'checks'] as const satisfies readonly SidebarPanelId[];

export type DevelopPanelId = (typeof DEVELOP_PANEL_ORDER)[number];

/** The panels that hang on the diff (shown only while the changes are). */
export const DEVELOP_DIFF_PANELS: readonly DevelopPanelId[] = ['files', 'calls', 'callers'];

/** What decides which panels the rail has (§68, §69): the changes are shown, the worktree has a pull request target. */
export interface DevelopPanelContext {
  diff: boolean;
  pr: boolean;
}

/** Whether the rail leaves `id` out: the diff's panels while the chat shows, the pull request's while there is none. */
export function developPanelHidden(id: DevelopPanelId, ctx: DevelopPanelContext): boolean {
  return DEVELOP_DIFF_PANELS.includes(id) ? !ctx.diff : !ctx.pr;
}

/** Whether the rail is drawn at all: with a pull request target, or while the changes are shown (§69). */
export function developRailShown(ctx: DevelopPanelContext): boolean {
  return ctx.diff || ctx.pr;
}

/**
 * The panel to draw for the saved one: the saved one, or — when this screen hides it (Files while the chat shows,
 * Details with no pull request) — Files while the changes show, else none (closed). The saved value is never
 * rewritten, so the panel comes back when the changes do (§69 「右のレール」).
 */
export function effectiveDevelopPanel(saved: DevelopPanelId | null, ctx: DevelopPanelContext): DevelopPanelId | null {
  if (saved === null || !developPanelHidden(saved, ctx)) return saved;
  return ctx.diff ? 'files' : null;
}

/** The panel `b` opens the first time (`developLastPanel`'s start). */
export const DEFAULT_DEVELOP_PANEL: DevelopPanelId = 'reviewers';

/** The width before the reader has dragged the edge, and what a double-click resets it to. */
export const DEFAULT_DEVELOP_PANEL_WIDTH = 360;

/** The chat keeps at least this much (docs/design.md §68 「並べる・重ねる」): below it the panel floats over the chat. */
export const MIN_DEVELOP_CHAT_WIDTH = 400;

export function isDevelopPanelId(value: unknown): value is DevelopPanelId {
  return typeof value === 'string' && (DEVELOP_PANEL_ORDER as readonly string[]).includes(value);
}

/** Clamps a width to the sidebar's range (200 to 600px); a value that is not a finite number is the default. */
export function clampDevelopPanelWidth(width: unknown, max: number = MAX_SIDEBAR_WIDTH): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return DEFAULT_DEVELOP_PANEL_WIDTH;
  return clampSidebarWidth(width, MIN_SIDEBAR_WIDTH, max);
}

export type DevelopPanelForm = 'docked' | 'card' | 'closed';

/** What is left for the chat (the list, the panel and the rail come off the window). */
function chatRoom(windowWidth: number, listWidth: number, panelWidth: number): number {
  return windowWidth - listWidth - panelWidth - RAIL_WIDTH;
}

/** The shape of the open panel: beside the chat when it leaves the chat `MIN_DEVELOP_CHAT_WIDTH`, else a card over it. */
export function developPanelForm(open: boolean, windowWidth: number, listWidth: number, panelWidth: number): DevelopPanelForm {
  if (!open) return 'closed';
  return chatRoom(windowWidth, listWidth, panelWidth) >= MIN_DEVELOP_CHAT_WIDTH ? 'docked' : 'card';
}

/** The resizer's upper limit while docked: the chat keeps `MIN_DEVELOP_CHAT_WIDTH`. Never below the
 * sidebar's minimum, never above its maximum. */
export function maxDockedDevelopPanelWidth(windowWidth: number, listWidth: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, windowWidth - listWidth - RAIL_WIDTH - MIN_DEVELOP_CHAT_WIDTH));
}
