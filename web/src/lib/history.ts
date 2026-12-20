// Pure jump history (docs/design.md §11, "ジャンプと履歴"). Only
// EXPLICIT jumps (Ctrl+Shift+click, a peek's "Go", a Calls
// tree click, a FileTree click) push an entry — `j`/`k`/`n`/`p` cursor
// moves and `focusUnit` (clicking code) never touch this at all, so the
// history stays a "places I asked to go", not a scroll log. State lives in
// `store.ts` (`history`, `jumpTo`/`historyBack`/`historyForward`); this
// module is just the framework-free push/back/forward math, unit-testable
// without zustand.

/**
 * Where, within `HistoryEntry.path`'s diff, `[`/`]` (or a search landing)
 * should land precisely — docs/design.md §11, "戻り先は行": an entry pushed
 * as the ORIGIN of a Ctrl+Shift+click or a peek's "Go" (`store.ts`'s
 * `jumpTo(path, decl, { origin })`) remembers the exact row the reader
 * clicked, not just the declaration it falls in — landing back on the
 * declaration's own first line would be a worse "back" than where they
 * actually were.
 *
 * `'row'`'s `rowIndex` is a raw `FileDiff.rows` index (this diff's own row
 * numbering, NOT a source line number) — meaningful only against the SAME
 * `rows` array it was recorded against; a `SplitDiff` whose `rows` identity
 * has since changed (a push) degrades gracefully (see that component's own
 * scroll-to-declaration effect) rather than erroring.
 *
 * `'renderedRow'` (docs/design.md §20 "検索" "着地") is a SEPARATE kind, not
 * a reinterpretation of `'row'` — its `rowIndex` is a
 * `RenderedDiffResponse.rows` index instead (a completely different
 * row-space than raw's), and `side`/`start` (a search match's own
 * `lib/search.ts` `SearchMatch.side`/`.start`, `side` narrowed to
 * `'left'`/`'right'` — a rendered match's own `'both'` resolves to ONE side
 * before this is built, `lib/renderedSearch.ts`'s
 * `renderedMatchLandingSide`) are what `RenderedDiff.tsx`'s own row-anchor
 * landing effect needs to find the precise match location (a code block's
 * own content line, or an html block's own `Range`).
 *
 * Distinct kinds — not the same `'row'` kind reused across two row-spaces —
 * is what makes a `Selection.anchor` safe to leave pointing at STALE state
 * across a raw/rendered display-mode toggle: `SplitDiff.tsx` interprets
 * ONLY `'row'`/`'peek'`/`'thread'`, `RenderedDiff.tsx` interprets ONLY
 * `'renderedRow'`/`'thread'` — each explicitly ignores the other's own
 * row-space kind (falling back to the plain declaration-first-line landing)
 * rather than misreading a rendered-space index as a raw one, or vice
 * versa, the moment only ONE of the two components is actually mounted for
 * a given toggle state.
 *
 * `'thread'` (docs/design.md §20 "検索" 段階 2a, "b4 着地"): a search landing
 * on a specific COMMENT within a review thread — `threadId`/`commentId`
 * name the exact `Thread`/`ThreadComment` (both GitHub node ids, globally
 * unique, so no row-space/path is needed to disambiguate). Carries no
 * `rowIndex` at all, unlike every other kind: `SplitDiff.tsx`/
 * `RenderedDiff.tsx` each resolve the thread's own row FRESH from their own
 * already-computed placement (`lib/comments.ts`'s `placeThreads`/
 * `lib/renderedComments.ts`'s `placeRenderedThreads`) rather than trusting a
 * row index recorded at search time — the two would otherwise need to agree
 * on which row-space `rowIndex` was even IN (raw vs. rendered), which a
 * `'row'`/`'renderedRow'` anchor only avoids because a `SearchMatch['kind']
 * === 'line'` match's own `mode` already says. A thread placed in a file's
 * trailing tail block (`FileDiffSection.tsx`'s `CommentsTail`) has no row at
 * all either way — that landing is `FileDiffSection.tsx`'s own job, found by
 * walking `tailThreads` for `threadId`, not by resolving a row anywhere.
 *
 * `'peekLine'` (docs/design.md §20 "検索" 段階 2b "着地"): a search landing on
 * one line inside an OPEN peek card — `rowIndex` is the chain's own origin
 * row (same row-space as `'row'`/`'peek'`, this diff's `FileDiff.rows`),
 * `depth` the absolute depth within the chain, `localIndex` that depth's own
 * body-row index (`lib/peekBody.ts`'s `sliceDeclBodyRows` output, same
 * indexing `PeekPanel.tsx`'s `fromLocalIndex`/`data-peek-line-row` use).
 * Distinct from `'peek'` (which targets the chain's `{ type: 'peek' }`
 * display item as a whole, for a `[`/`]` return-to-origin) because a search
 * landing needs to scroll to one SPECIFIC line inside the card, not just
 * bring the card itself into view — `SplitDiff.tsx` resolves it
 * self-contained, the same way it resolves `'thread'`, never falling back to
 * the plain `'peek'`/declaration-first-line logic. Like `'thread'`, this is
 * only ever produced by a search landing, never pushed to history by
 * `jumpTo`.
 */
export type ScrollAnchor =
  | {
      kind: 'row';
      rowIndex: number;
      /** Issue #229 (docs/design.md §2 "Unified 表示" "行 → 表示位置の索引"):
       * set only by a search landing — the matched side. A `'left'` match
       * lands on the row's `-` line in the Unified layout (`SplitDiff.tsx`'s
       * `baseRowDisplayIndex`); anything else, or no `side` at all (a
       * definition jump's origin, `[`/`]`, history), lands on the row's head
       * line. Ignored in Split, where a row is one item. */
      side?: 'left' | 'right' | 'both';
      /** Issue #800 (docs/design.md §24 "ジャンプはカードが見える状態で着地する"):
       * set only by `useJumpToRow` — the source line (on `side`) it jumps to.
       * `RenderedDiff.tsx` resolves the unit covering it (its own rows, so the
       * rendered row-space never leaks into `rowIndex`) and opens its popover;
       * a line in no unit lands on the nearest rendered row
       * (`nearestRenderedRow`, #810) and opens nothing;
       * `SplitDiff.tsx` ignores it. Never in a history entry: the jump selects
       * via `selectDecl`, and an origin carries no anchor of this kind. */
      line?: number;
    }
  | { kind: 'peek'; rowIndex: number }
  | { kind: 'renderedRow'; rowIndex: number; side: 'left' | 'right'; start: number }
  | { kind: 'thread'; threadId: string; commentId: string }
  | {
      kind: 'peekLine';
      rowIndex: number;
      depth: number;
      localIndex: number;
      /** Issue #229: the matched side — a `'left'` match lands on the body
       * row's Unified `-` line when there is one (`peekLineBaseSelector`). */
      side?: 'left' | 'right' | 'both';
    };

/** The (path, decl) half of a `Selection` — what a history entry actually
 * names, deliberately dropping `scroll`/`nonce`/`unfold` (which mean
 * nothing once a jump is over). `anchor` (see `ScrollAnchor`'s own doc) is
 * optional and only ever set on an ORIGIN entry (`jumpTo`'s `origin`
 * option) — a jump DESTINATION always lands on the declaration's own
 * first line, so it never carries one. */
export interface HistoryEntry {
  path: string;
  decl: string | null;
  anchor?: ScrollAnchor;
}

/** A jump-history stack: every entry ever pushed (bounded by
 * `HISTORY_LIMIT`), plus where `[`/`]` currently sit within it. Empty is
 * `{ entries: [], index: -1 }` — no jump has happened yet this session. */
export interface History {
  entries: HistoryEntry[];
  index: number;
}

/** Oldest entries are dropped once the stack grows past this many — a jump
 * history is a convenience, not an audit log, and an unbounded one would
 * grow for as long as a session stays open. */
export const HISTORY_LIMIT = 100;

/** Whether `a` and `b` name the same (path, decl, anchor) — `null` compares
 * equal only to `null` (never to a real entry), matching `Selection`'s own
 * convention that `path === null` means "no entry at all". `anchor` is
 * compared by `kind` and then whichever fields THAT kind carries (both
 * optional fields — two entries with no anchor at all are equal on that
 * count, same as any other `undefined === undefined` field): this is what
 * makes an ANCHORED origin a genuinely distinct entry from a plain `{ path,
 * decl }` one even when they name the exact same declaration, so
 * `pushHistory` doesn't dedupe an anchored jump's origin against a
 * same-(path,decl) entry already at the tail. `'thread'` is never actually
 * pushed to history today (only a search landing produces one, and a search
 * landing never calls `jumpTo`) — compared by `threadId`/`commentId` rather
 * than `rowIndex` (which it doesn't carry at all) purely so this stays total
 * over every `ScrollAnchor` kind rather than assuming one field every
 * variant happens to share. */
export function sameEntry(a: HistoryEntry | null, b: HistoryEntry | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.path !== b.path || a.decl !== b.decl) return false;
  const anchorA = a.anchor;
  const anchorB = b.anchor;
  if (anchorA === undefined || anchorB === undefined) return anchorA === anchorB;
  if (anchorA.kind !== anchorB.kind) return false;
  if (anchorA.kind === 'thread') {
    return anchorB.kind === 'thread' && anchorA.threadId === anchorB.threadId && anchorA.commentId === anchorB.commentId;
  }
  if (anchorA.kind === 'peekLine') {
    return (
      anchorB.kind === 'peekLine' &&
      anchorA.rowIndex === anchorB.rowIndex &&
      anchorA.depth === anchorB.depth &&
      anchorA.localIndex === anchorB.localIndex
    );
  }
  return anchorB.kind !== 'thread' && anchorB.kind !== 'peekLine' && anchorA.rowIndex === anchorB.rowIndex;
}

/**
 * Pushes a jump onto `h`: `dest` is where the reader is jumping TO;
 * `origin` is where they were jumping FROM (the current `selection`, or
 * `null` when nothing was selected yet — see `store.ts`'s `jumpTo`).
 *
 * In order:
 *  1. Discard anything past `h.index` — a jump from a point the reader had
 *     already gone `[` back from starts a new forward branch, same as a
 *     browser's own history.
 *  2. If `origin` is non-null and differs from the new tail, push it too —
 *     this is what lets `[` reliably return to where the reader actually
 *     was, even if THEY got there by `n`/`p` (which never pushes on its
 *     own) rather than by a previous jump.
 *  3. If `dest` differs from the (possibly just-extended) tail, push it.
 *  4. Trim from the front once over `HISTORY_LIMIT`; `index` always ends
 *     up pointing at the new tail.
 */
export function pushHistory(h: History, origin: HistoryEntry | null, dest: HistoryEntry): History {
  let entries = h.entries.slice(0, h.index + 1);
  const tail = (): HistoryEntry | null => (entries.length > 0 ? entries[entries.length - 1] : null);

  if (origin !== null && !sameEntry(origin, tail())) {
    entries = [...entries, origin];
  }
  if (!sameEntry(dest, tail())) {
    entries = [...entries, dest];
  }
  if (entries.length > HISTORY_LIMIT) {
    entries = entries.slice(entries.length - HISTORY_LIMIT);
  }
  return { entries, index: entries.length - 1 };
}

export function canGoBack(h: History): boolean {
  return h.index > 0;
}

export function canGoForward(h: History): boolean {
  return h.index < h.entries.length - 1;
}

/** Moves `index` one step back, or returns `h` unchanged if already at the
 * start — the caller (`store.ts`'s `historyBack`) only acts (calls
 * `selectDecl`) when the result's `index` actually moved. */
export function goBack(h: History): History {
  return canGoBack(h) ? { ...h, index: h.index - 1 } : h;
}

/** Moves `index` one step forward, or returns `h` unchanged at the end —
 * see {@link goBack}. */
export function goForward(h: History): History {
  return canGoForward(h) ? { ...h, index: h.index + 1 } : h;
}
