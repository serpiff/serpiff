// Review n1 (docs/design.md §6 "トグル"): a single, PANE-WIDE mechanism for
// keeping whatever row the reader was looking at fixed on screen across a
// `since_viewed` unit's `from viewed`/`from base` toggle — one shared anchor per
// toggle, not one competing per-file watch. An earlier version of this lived
// inside `SplitDiff.tsx` itself (one `useAppStore.subscribe` PER mounted
// file), which raced: the `s` shortcut's bulk switch can flip units in
// several files at once, and each file's own `alignUnderHeader` window then
// fought over the SAME scroll pane's `scrollTop` for the rest of its 300ms,
// whichever started last simply winning every frame after.
//
// Split the same way this app's other DOM-adjacent pure logic is
// (`lib/scrollCompensation.ts`, `lib/hunks.ts`): the SELECTION rule
// ({@link chooseScrollAnchor}) is pure and framework-free, so it's testable
// without a DOM at all; the `querySelectorAll`/`getBoundingClientRect` work
// ({@link captureVisibleScrollAnchor}/{@link findScrollAnchorElement}) lives
// here too, for a single caller — `DiffView.tsx`, the one place that owns
// the scroll pane every file's `SplitDiff` shares.

import { fileDomId } from './domId';

/** A candidate DOM element's on-screen box, in the SAME viewport-relative
 * coordinates `getBoundingClientRect()` reports (not the scroll pane's own
 * `scrollTop` space). */
export interface ScrollAnchorCandidate {
  top: number;
  bottom: number;
}

/** A row candidate (docs/design.md §6: "右側を持つ行") — every
 * `[data-row-kind="row"]`, present whether the row currently renders as a
 * plain `Row` or a `since-viewed-row`. `hasRight` (review q1, from `Row`'s/
 * `SinceViewedRow`'s own `data-row-right`) is carried alongside rather than
 * filtered out by the DOM scan itself, so {@link chooseScrollAnchor} — the
 * pure half — is the one place deciding which rows are eligible, and that
 * decision stays unit-testable without a DOM: a base-only (deletion) row is
 * still `data-row-kind="row"` but has no `from viewed` counterpart to re-find
 * at all (`applySinceViewed` only ever carries right-side rows through a
 * `since_viewed` unit's replacement), so picking one as the anchor would
 * always miss on a `from base` → `from viewed` toggle. Re-found afterward by
 * `path` (its file section's own id) + `rowIndex` (its own `data-row`,
 * meaningful only within that one file). */
export interface RowScrollAnchor extends ScrollAnchorCandidate {
  kind: 'row';
  path: string;
  rowIndex: number;
  hasRight: boolean;
}

/** A "next-best" candidate (docs/design.md §6: "見出しなど次善の要素でよい")
 * for when no row candidate is visible at all (only a left-only row, or a
 * heading, is on screen) — anything with a STABLE DOM id (`declDomId`: a
 * since-viewed heading or a folded declaration), re-found by that same id
 * directly, no path/key decoding needed. */
export interface IdScrollAnchor extends ScrollAnchorCandidate {
  kind: 'id';
  id: string;
}

export type ScrollAnchor = RowScrollAnchor | IdScrollAnchor;

/**
 * Picks the one anchor to preserve out of every candidate currently in the
 * DOM: the topmost VISIBLE row candidate that {@link RowScrollAnchor.hasRight}
 * (review q1 — a row without a right side has no `from viewed` counterpart to
 * re-find at all, so it's excluded from consideration entirely, same as if
 * it were never in `rowCandidates` to begin with) whose box overlaps
 * `[paneTop, paneBottom)` at all, or — only when NONE of those is visible —
 * the topmost visible id candidate. Both lists are assumed already in
 * visual (top-to-bottom) order, matching `querySelectorAll`'s own DOM-order
 * result for elements the virtualizer renders in index order. `null` when
 * nothing in either list is currently visible (nothing to preserve this
 * time).
 */
export function chooseScrollAnchor(
  rowCandidates: RowScrollAnchor[],
  idCandidates: IdScrollAnchor[],
  paneTop: number,
  paneBottom: number,
): ScrollAnchor | null {
  const visible = (c: ScrollAnchorCandidate) => c.bottom > paneTop && c.top < paneBottom;
  return rowCandidates.find((c) => c.hasRight && visible(c)) ?? idCandidates.find(visible) ?? null;
}

/** The path of whichever file section `el` sits inside — `fileDomId`'s own
 * `file-<encoded path>` id, decoded back. `null` if `el` isn't inside one
 * (shouldn't happen for anything this module queries for, but this is DOM
 * data, not a type-checked invariant). */
function pathOfElement(el: Element): string | null {
  const section = el.closest('[id^="file-"]');
  if (!section?.id) return null;
  try {
    return decodeURIComponent(section.id.slice('file-'.length));
  } catch {
    return null;
  }
}

/**
 * DOM-facing half of {@link chooseScrollAnchor}: scans `paneEl` (the scroll
 * pane) for every candidate element currently rendered — a virtualized row
 * outside the overscan window simply isn't there to find, same as anything
 * else keyed off a live DOM query in this app — and picks the one to
 * preserve. Called ONCE per toggle, from a store subscription that fires
 * synchronously BEFORE React re-renders (`DiffView.tsx`'s own doc), so the
 * elements found here are still in their PRE-toggle shape.
 */
export function captureVisibleScrollAnchor(paneEl: Element, paneTop: number, paneBottom: number): ScrollAnchor | null {
  const rowCandidates: RowScrollAnchor[] = [];
  for (const el of paneEl.querySelectorAll('[data-row-kind="row"]')) {
    const path = pathOfElement(el);
    const rowIndexAttr = el.getAttribute('data-row');
    if (path === null || rowIndexAttr === null) continue;
    const rowIndex = Number(rowIndexAttr);
    if (!Number.isFinite(rowIndex)) continue;
    const rect = el.getBoundingClientRect();
    // Review q1: whether this row has a right side is left for
    // `chooseScrollAnchor` (the pure, tested half) to act on, not decided by
    // this scan itself.
    rowCandidates.push({ kind: 'row', path, rowIndex, hasRight: el.hasAttribute('data-row-right'), top: rect.top, bottom: rect.bottom });
  }
  const idCandidates: IdScrollAnchor[] = [];
  for (const el of paneEl.querySelectorAll('[data-row-kind="since-viewed-header"], [data-row-kind="folded"]')) {
    if (!el.id) continue;
    const rect = el.getBoundingClientRect();
    idCandidates.push({ kind: 'id', id: el.id, top: rect.top, bottom: rect.bottom });
  }
  return chooseScrollAnchor(rowCandidates, idCandidates, paneTop, paneBottom);
}

/**
 * Re-finds the element {@link captureVisibleScrollAnchor} named, after the
 * toggle's own re-render has committed — `null` if it's no longer there
 * (virtualized back out, or genuinely removed, e.g. the file collapsed in
 * the same beat via an unrelated Viewed toggle).
 */
export function findScrollAnchorElement(anchor: ScrollAnchor): HTMLElement | null {
  if (anchor.kind === 'id') return document.getElementById(anchor.id);
  const section = document.getElementById(fileDomId(anchor.path));
  return section?.querySelector<HTMLElement>(`[data-row="${anchor.rowIndex}"][data-row-kind="row"][data-row-right]`) ?? null;
}
