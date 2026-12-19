// Where the reader was in a Review session's diff, kept so a remount (Review -> Develop -> Review, or a switch to another
// session and back) can put the pane back there (docs/design.md §70 「位置を覚えて戻す」).
//
// A module-level map, not the store: the value is never rendered and is written on every scroll frame, which would run
// every store subscriber each time. It lives while the app is open and is never saved (a restart, §64, starts at the top).
//
// What is remembered is an ITEM, never a `scrollTop`: lazy fetching, dormant files and row-height estimates change heights
// later, so a number lands somewhere else. The item is the file's path, the key of the virtualized item (`SplitDiff`'s
// `getItemKey`) at the line just under the sticky file header, and how far that item's top is from the line (px). Outside any
// row (on a file's header, or between files) the key is `null` and the offset is from the file section's top.

import { createContext } from 'react';

import { fileDomId } from './domId';
import { forgetSavedReviewPositionIfMoved, takeSavedReviewPosition } from './reviewPositions';

export interface DiffPosition {
  path: string;
  /** `null`: not on a row of the file's grid, so `offset` is measured from the section. */
  key: string | number | null;
  /** The item's (or section's) top minus the line under the header: negative when it starts above the line. */
  offset: number;
  /** The content of that item when remembered (`ItemReader.print`; `null`: none, or no item). A row's key is its row number, so a
   * push that replaced the rows can put the same key on a different row: a different content means the header is used. */
  print?: string | null;
}

/** The sticky file header's height until one is drawn to measure. */
export const FALLBACK_HEADER_HEIGHT_PX = 40;

const positions = new Map<string, DiffPosition>();

/** What a position is kept under: a Review session's id (kept as `review:<id>`), or a string a screen picks for its own places — the
 * Develop screen's Changes keeps one per worktree and range, `develop:<id>:<range>` (docs/design.md §103). */
export type PositionKey = number | string;

function positionSlot(key: PositionKey): string {
  return typeof key === 'number' ? `review:${key}` : key;
}

/** The key of the Develop Changes' place for a worktree and range (§103): the one spelling, for `DiffView` and `KeyboardNav` alike. */
export function developPositionKey(sessionId: number, range: string): string {
  return `develop:${sessionId}:${range}`;
}

// The places waiting to be put back: key -> the remembered file's path. Set by `DiffView` when it plans a restore, cleared when the
// restore starts or the plan is dropped, so `KeyboardNav` can tell "a place is about to be restored" from "the file has left the
// diff" (§69 「取り直し」: that one goes to the first file).
const pendingRestores = new Map<string, string>();

export function setPendingRestore(key: PositionKey, path: string | null): void {
  const slot = positionSlot(key);
  if (path === null) pendingRestores.delete(slot);
  else pendingRestores.set(slot, path);
}

export function pendingRestore(key: PositionKey): string | undefined {
  return pendingRestores.get(positionSlot(key));
}

export function rememberDiffPosition(key: PositionKey, position: DiffPosition): void {
  const slot = positionSlot(key);
  // The newest last: `reviewPositionsInMemory` hands them over in the order they were read.
  positions.delete(slot);
  positions.set(slot, position);
  // The reader went on after a hide that did not close the tab: what that saved is old (§107 「位置の保存」).
  if (typeof key === 'number') forgetSavedReviewPositionIfMoved(key, position);
}

/** The Review sessions' remembered positions, the least recently read first. */
export function reviewPositionsInMemory(): { id: number; position: DiffPosition }[] {
  const out: { id: number; position: DiffPosition }[] = [];
  for (const [slot, position] of positions) {
    const m = /^review:(\d+)$/.exec(slot);
    if (m) out.push({ id: Number(m[1]), position });
  }
  return out;
}

export function recallDiffPosition(key: PositionKey): DiffPosition | undefined {
  const slot = positionSlot(key);
  const known = positions.get(slot);
  if (known !== undefined || typeof key !== 'number') return known;
  // A Review-only tab that was hidden saved where it was (docs/design.md §107 「位置の保存」): the first look at that session takes it,
  // so it is used once, whichever of the token and the diff arrives first.
  const saved = takeSavedReviewPosition(key);
  if (saved === null) return undefined;
  positions.set(slot, saved);
  return saved;
}

/** Forgets everything (the app's restart; tests). */
export function clearDiffPositions(): void {
  positions.clear();
}

/** What a file's grid says about its virtual items: the key of the item at an index, and (asked only for the one item that
 * is remembered, not for every drawn item on every scroll) a fingerprint of its content (the line numbers and texts of its
 * row, the same in Split and Unified), `null` for an item that has no row (a heading, a gap). */
export interface ItemReader {
  key: (index: number) => string | number | null;
  print: (index: number) => string | null;
}
const itemKeyReaders = new WeakMap<Element, ItemReader>();

/** A file's grid says which key the virtual item at `index` has, so a position can be read from the DOM without
 * every row kind carrying the key as an attribute. Returns the way to unregister. */
export function registerItemKeys(grid: Element, read: ItemReader): () => void {
  itemKeyReaders.set(grid, read);
  return () => {
    if (itemKeyReaders.get(grid) === read) itemKeyReaders.delete(grid);
  };
}

/** The height of the sticky file header (all files' are the same), or `fallback` before one is drawn. */
export function paneHeaderHeight(pane: HTMLElement, fallback: number): number {
  const header = pane.querySelector<HTMLElement>('[data-file-header]');
  return header && header.offsetHeight > 0 ? header.offsetHeight : fallback;
}

/** Reads the position from the DOM: the first file whose section reaches below the line just under the header, and in it
 * the item that contains the line. Gap and folded rows carry no `data-index` (react-virtual's `measureElement` reads it),
 * so a line on one of them takes the first item below it (a positive offset), else the last one above; a position taken
 * from the file's header would be a large offset from far away. Only a line outside the grid (on the file's header, or
 * between files) has no key. `null` when there is no section to read. */
export function measureDiffPosition(pane: HTMLElement, paths: readonly string[], headerHeight: number): DiffPosition | null {
  const line = pane.getBoundingClientRect().top + headerHeight;
  for (const path of paths) {
    const section = document.getElementById(fileDomId(path));
    if (!section) continue;
    const sectionRect = section.getBoundingClientRect();
    if (sectionRect.bottom <= line) continue;
    const grid = section.querySelector('[data-diff-grid]');
    const read = grid ? itemKeyReaders.get(grid) : undefined;
    if (grid && read) {
      const gridRect = grid.getBoundingClientRect();
      if (gridRect.top <= line && line < gridRect.bottom) {
        const items: { key: string | number; index: number; top: number; bottom: number }[] = [];
        for (const child of Array.from(grid.children)) {
          const index = Number((child as HTMLElement).dataset.index);
          if (Number.isNaN(index)) continue;
          const key = read.key(index);
          if (key === null) continue;
          const rect = child.getBoundingClientRect();
          items.push({ key, index, top: rect.top, bottom: rect.bottom });
        }
        const containing = items.find((item) => item.top <= line && line < item.bottom);
        const below = items.filter((item) => item.top > line).sort((x, y) => x.top - y.top)[0];
        const above = items.filter((item) => item.bottom <= line).sort((x, y) => y.bottom - x.bottom)[0];
        const item = containing ?? below ?? above;
        if (item) return { path, key: item.key, offset: item.top - line, print: read.print(item.index) };
      }
    }
    return { path, key: null, offset: sectionRect.top - line };
  }
  return null;
}

/** A request from `DiffView` to the file's `SplitDiff`: put this item under the header (the item is in the file's
 * virtualizer, which may not have it in the DOM, so the file does the landing). */
export interface RestoreRequest {
  path: string;
  key: string | number;
  offset: number;
  /** The item's content when remembered (`ItemReader.print`); a different one now means the rows were replaced. */
  print: string | null;
  /** How far under the pane's top a file's header lands when the item cannot be (the file selection's gap). */
  sectionGap: number;
  /** Identifies the request, so a file lands it once and `done` clears the right one. */
  token: number;
  done: (token: number) => void;
}

export const RestorePositionContext = createContext<RestoreRequest | null>(null);
