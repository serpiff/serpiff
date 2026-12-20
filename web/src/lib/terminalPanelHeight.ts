// Pure helpers for the resizable terminal panel (`components/Terminal/
// TerminalPanel.tsx` / `store.ts`'s `terminalHeight`) — same split as
// `lib/storybookPanelHeight.ts`.

/** The panel's height the first time it is opened, and what double-clicking
 * the resizer resets it to: about 14 rows of text plus the heading. */
export const DEFAULT_TERMINAL_HEIGHT = 300;

/** Shorter than this, the heading and a few rows are all there is. */
export const MIN_TERMINAL_HEIGHT = 120;

/** Taller than this leaves too little of the diff above it. (The panel also
 * stops short of the window's top by `TerminalPanel.module.css`'s
 * `max-height`, so a height saved on a big monitor still fits a small
 * window.) */
export const MAX_TERMINAL_HEIGHT = 800;

/** Clamps a candidate height — while dragging, and when restoring a saved
 * one (a hand-edited or older value must not wedge the layout). */
export function clampTerminalHeight(height: number): number {
  if (!Number.isFinite(height)) return DEFAULT_TERMINAL_HEIGHT;
  return Math.min(Math.max(height, MIN_TERMINAL_HEIGHT), MAX_TERMINAL_HEIGHT);
}

/** The heading's path: the tail is what tells worktrees apart, so a long path
 * loses its start (`…/worktrees/serpiff-42`). Cut at a `/` when there is
 * one near the cut. */
export function shortenPathStart(path: string, max: number): string {
  if (path.length <= max) return path;
  const tail = path.slice(path.length - (max - 1));
  const slash = tail.indexOf('/');
  // Keep whole segments unless that would throw away most of the tail.
  const cut = slash > 0 && slash < tail.length / 2 ? tail.slice(slash) : tail;
  return `…${cut}`;
}
