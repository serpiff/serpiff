// M3 stage 3 (2026-09-19 revision, docs/design.md §10 "ピーク": 入れ子は
// 「連鎖」、上限は「窓」): pure helpers over one root row's open-peek CHAIN,
// replacing the earlier depth-capped nesting model. A chain is the single
// line of peeks opened from one root diff row — `chain[d]` is the panel
// at absolute depth `d`; there is at most one child per panel (opening a
// new one from a different row in the same card replaces whatever
// descendant was open). Only the
// LAST `PEEK_WINDOW` links are ever rendered as cards; anything before that
// collapses into one-line "bands" (see `firstVisible`/`SplitDiff.tsx`'s
// `PeekStack`). No depth cap exists any more — a chain can grow arbitrarily
// long, it just scrolls its window forward.

import type { CharRange, DeclRef } from '../api/types';

/** One link in a peek chain: the declaration shown at this depth, plus
 * which row of the PARENT card (local index into that card's own body
 * rows) it was opened from — `null` for the root link (opened from the
 * main diff, not from inside another peek). `SplitDiff.tsx`/`PeekPanel.tsx`
 * use `fromLocalIndex` to decide, for a given body row `i`, whether
 * `chain[depth + 1]` belongs right after it (`fromLocalIndex === i`). */
export interface PeekLink {
  decl: DeclRef;
  fromLocalIndex: number | null;
  /** Issue #55: the line the card is opened FOR — an incoming caller's call line (1-based, in
   * `decl.path`; `CallRef.from_ranges[0]`). Absent/`null` for every other link (Ctrl+click's
   * definition, an outgoing Calls click), whose line is the declaration's name line. Read by
   * {@link peekHeaderLine} (the header's `:line`) only — the peek does not scroll to it
   * (docs/design.md §12). {@link sameChain} compares it (Issue #326: the same caller reached
   * through another call line reopens rather than closes); {@link peekCardId} and
   * `linkIdentity` do not. */
  callLine?: number | null;
  /** The call / use sites this card was opened for, in `decl.path`'s own file (1-based line, `char`
   * columns: `CallRef.from_ranges` of the Calls / Usages row whose click opened it — Usages, and a
   * Calls link whose child hangs inside it). `PeekPanel` draws their lines and identifiers until the
   * card closes (docs/design.md §10 / §12). Neither {@link sameChain} nor {@link peekCardId} reads it. */
  marks?: CharRange[];
  /** Calls: where THIS link's call is made, inside its parent — `CallRef.from_ranges` of the tree
   * row that opened it. The parent card (`chain[depth - 1]`) draws them while this link is open; for
   * the first link the parent is the anchor's main-diff row, drawn by `SplitDiff`. Held by the child
   * so closing or replacing it takes the highlight with it. Like {@link marks}, not part of identity. */
  siteMarks?: CharRange[];
  /** Issue #152 (docs/design.md §10 "巨大な宣言の窓"): how far the reader has widened this card's
   * window beyond its initial one (`lib/peekBody.ts`'s `peekBodyWindow`). Absent = the initial window.
   * Neither {@link sameChain} nor {@link peekCardId} reads it — widening a window must not change
   * which card a search position belongs to. Not persisted (`peeksByPath` is not). */
  bodyWindow?: PeekBodyWindowExpand;
  /** Issue #152: the lines (inclusive indexes into the whole body slice) this card's body window
   * must always cover — where its child cards were opened from (`fromLocalIndex`). Grows when a
   * child is opened ({@link openAt}, {@link withChildOrigins}) and never shrinks, so closing or
   * replacing a child does not narrow the window under the reader. Ignored by {@link sameChain} /
   * {@link peekCardId}. */
  bodyInclude?: { lo: number; hi: number };
}

/** `link` with `bodyInclude` grown to cover `index` (the same object when it already does). */
function includeIndex(link: PeekLink, index: number): PeekLink {
  const cur = link.bodyInclude;
  if (cur && cur.lo <= index && index <= cur.hi) return link;
  return { ...link, bodyInclude: cur ? { lo: Math.min(cur.lo, index), hi: Math.max(cur.hi, index) } : { lo: index, hi: index } };
}

/** `chain` with every parent's `bodyInclude` covering its child's `fromLocalIndex` — for a chain
 * built whole (the Calls tree, `callsTree.ts`'s `peekRequestForClick`) rather than opened link by
 * link through {@link openAt}. */
export function withChildOrigins(chain: PeekChain): PeekChain {
  return chain.map((l, i) => {
    const from = chain[i + 1]?.fromLocalIndex;
    return from == null ? l : includeIndex(l, from);
  });
}

/** Extra lines shown above / below a peek's initial window; `Infinity` opens that whole side. */
export interface PeekBodyWindowExpand {
  above: number;
  below: number;
}

/** The 1-based line the peek header (and band) shows after the path: the call line for an
 * incoming caller, else the declaration's name line (`resolved_line`, `start_line` when that is
 * not a real line) — the same line numbers the card's body draws (docs/design.md §10). */
export function peekHeaderLine(link: PeekLink): number {
  if (link.callLine != null && link.callLine > 0) return link.callLine;
  return link.decl.resolved_line > 0 ? link.decl.resolved_line : link.decl.start_line;
}

/** A full chain for one root row, indexed by absolute depth (`chain[0]` is
 * always the root link, opened from the main diff). */
export type PeekChain = PeekLink[];

/** How many trailing links render as full cards — everything before that
 * collapses into one-line "bands" (docs/design.md §10, "窓"). */
export const PEEK_WINDOW = 3;

/** Opens (or replaces) the link at depth `depth + 1`, from a click inside
 * the card currently at `depth` (row `link.fromLocalIndex` of its body).
 * Truncates anything deeper than `depth` first — a chain holds at most one
 * descendant per card, so opening a new nested peek from a different row
 * discards whatever descendant chain was open before (docs/design.md
 * §10: "カードの中の入れ子は 1 枚だけ（別の行で開くと子孫は置き換わる）"). Use
 * `depth = -1` for the root open (from the main diff, not from inside any
 * card) — `chain.slice(0, 0)` is `[]`, so the result is just `[link]`. */
export function openAt(chain: PeekChain, depth: number, link: PeekLink): PeekChain {
  const kept = chain.slice(0, depth + 1);
  const parent = kept[depth];
  if (parent && link.fromLocalIndex != null) kept[depth] = includeIndex(parent, link.fromLocalIndex);
  return [...kept, link];
}

/** Widens the window of the card at `depth` by `amount` lines (`Infinity`: all of that side) on one
 * side. Only that link changes: descendants stay open, and the identity ({@link sameChain},
 * {@link peekCardId}) is untouched. A `depth` outside the chain returns it as is. */
export function expandBodyWindowAt(chain: PeekChain, depth: number, side: 'above' | 'below', amount: number): PeekChain {
  const link = chain[depth];
  if (!link) return chain;
  const cur = link.bodyWindow ?? { above: 0, below: 0 };
  const bodyWindow = { ...cur, [side]: cur[side] + amount };
  return chain.map((l, i) => (i === depth ? { ...l, bodyWindow } : l));
}

/** Drops the card at `depth`'s `bodyWindow` and `bodyInclude`, back to the initial window — for
 * when its body was re-read (they index the OLD body). The chain itself, as is, when there is
 * nothing to drop. */
export function resetBodyWindowAt(chain: PeekChain, depth: number): PeekChain {
  const link = chain[depth];
  if (!link || (!link.bodyWindow && !link.bodyInclude)) return chain;
  const { bodyWindow: _w, bodyInclude: _i, ...rest } = link;
  return chain.map((l, i) => (i === depth ? rest : l));
}

/** Closes the card at `depth` (and everything deeper, since a descendant
 * can't outlive its parent) — the caller deletes the root map entry
 * entirely once the result is empty (`depth === 0`). */
export function closeAt(chain: PeekChain, depth: number): PeekChain {
  return chain.slice(0, depth);
}

/** A band (or a card the window is about to bring back into view) at depth
 * `depth` was clicked to "return to this peek" — keeps the chain up to and
 * including `depth`, discarding anything deeper, so that card becomes the
 * innermost one again and the window slides to show it. */
export function returnTo(chain: PeekChain, depth: number): PeekChain {
  return chain.slice(0, depth + 1);
}

/** The shallowest depth that should render as a card — everything from `0`
 * up to (not including) this collapses into bands. Never negative: a chain
 * shorter than the window renders every link as a card (no bands at all). */
export function firstVisible(chain: PeekChain): number {
  return Math.max(0, chain.length - PEEK_WINDOW);
}

/** The frame/header colour bucket for absolute depth `depth` — one of 4
 * hues (`--peek-0`..`--peek-3`), fixed to the depth itself so a given
 * card's colour never changes as the window slides past it (only which
 * cards are actually shown changes). */
export function hueOf(depth: number): number {
  return depth % 4;
}

/**
 * One link's Viewed as the chain watcher reads it (docs/design.md §10「読み終えたら閉じる」, Issue #612):
 * `true` / `false` are real values, `null` is "nothing to review" (outside the diff, no key, an
 * `unchanged` declaration), and `'unknown'` is an `in_diff` declaration whose live value is not
 * known yet — neither its file's `FileDiff` nor the file list has it, and the `DeclRef`'s own
 * frozen value may be stale, so it is not used. `'unknown'` turning into a real value is not a tick.
 */
export type ChainViewed = boolean | null | 'unknown';

/**
 * The chain's NEW length after dropping its innermost trailing run of
 * links that are either VIEWED or NOT REVIEWABLE AT ALL (2026-09-19,
 * replacing the earlier "the whole chain closes once every link is viewed"
 * rule — from the real app: "the innermost link closes as soon as it is
 * viewed, and the close cascades outward through links that are already
 * viewed"). `viewed[i]` is link `i`'s
 * {@link ChainViewed}, as `useChainViewed` resolves it (`lib/useChainViewed.ts`)
 * — the value its own card's checkbox shows, except `null` for an
 * `unchanged` declaration (`chainLinkViewed`, `lib/decls.ts`) and `'unknown'`
 * while no live value is known — indexed root-first like
 * `PeekChain` itself, so `viewed[viewed.length - 1]` is the INNERMOST link (the one a
 * card's own × would close first). See `lib/useChainViewed.ts` for how
 * these are actually resolved across every open link, band or card alike.
 *
 * Walks inward from the end and stops at the first `false` (genuinely
 * un-ticked) or `'unknown'` (not known yet, Issue #612 — leaving it open is the safe side). Both `true` (viewed) and `null` (no reviewable state at all —
 * `decl.in_diff` false, no `key`, ... — see `liveDeclState`'s own doc for
 * the full list — or an `unchanged` declaration, #606) fall inward with it: a declaration this diff never had
 * anything to review for it counts as already handled, same as one the
 * reader actually ticked (2026-09-19, from the real app — a peek of a file
 * outside the diff has no checkbox at all, so there is nothing for the
 * reader to leave un-reviewed there in the first place; treating it as a
 * blocker would strand a chain half-closed on a card the reader can never
 * act on). Only a real, currently-un-ticked `false`, or an `'unknown'`
 * (not known yet), stops the cascade — that link genuinely might still need a look.
 *
 * One consequence worth calling out: a chain made ENTIRELY of non-
 * reviewable (`null`) links resolves to `0` here (every link "drops"), but
 * such a chain still never auto-closes itself in practice — see
 * `SplitDiff.tsx`'s `PeekChainWatcher`, which only ever acts on an actual
 * TICK (`wasTicked`, below), and a chain with nothing reviewable in it
 * produces the exact same `null`s on every render forever (nothing can
 * ever tick a checkbox that doesn't exist), so `wasTicked` never once
 * finds the `false → true` it requires.
 *
 * The result is meant to be passed straight to `closeAt` as its own
 * `depth` argument (`SplitDiff.tsx`'s existing `onCloseAt(row, depth)`,
 * which already deletes the row's `peeks` entry once the result is empty)
 * — `viewed.length` itself (a no-op: nothing to close) when the innermost
 * link is a real, un-ticked `false` or `'unknown'`, `0` when every link drops.
 */
export function viewedSuffixStart(viewed: ChainViewed[]): number {
  let i = viewed.length;
  // `'unknown'` stops the walk like `false`: not known to be handled, so it is never closed (Issue #612).
  while (i > 0 && viewed[i - 1] !== false && viewed[i - 1] !== 'unknown') i--;
  return i;
}

/** One link's identity for {@link sameChain}: `path` + (`key`, or
 * `start_line` when there's no key) — same shape/reasoning as
 * `lib/callsTree.ts`'s `idSegment`, just not joined into a single string
 * (nothing here needs one).
 *
 * A nested callee (`key !== null && !decl.is_definition_site` — docs/design.md
 * §12, Issue #40 stage 3, review fix r3) additionally folds in
 * `resolved_line`/`resolved_char` into `id`: several distinct callees
 * nested inside the same bigger declaration unit share the exact same
 * `key` (there's no finer one — a `.d.ts` `namespace`'s members, say), so
 * `key` alone can't tell "clicked the same node again" apart from "clicked
 * a DIFFERENT sibling nested in the same unit" — without this, opening a
 * peek at `useRef` and then, from the same row, opening one at `useState`
 * read as `sameChain` (same `path`/`key`) and closed the peek instead of
 * replacing it with `useState`'s. Same disambiguation `lib/callsTree.ts`'s
 * `idSegment` uses for node ids. */
export function linkIdentity(link: PeekLink): { path: string; id: string | number } {
  const { decl } = link;
  const nested = decl.key !== null && !decl.is_definition_site;
  return {
    path: decl.path,
    id: nested ? `${decl.key}\u0000${decl.resolved_line}:${decl.resolved_char}` : (decl.key ?? decl.start_line),
  };
}

/**
 * An opaque identifier for the CARD at absolute depth `depth` (#149 e2): the
 * identities (`linkIdentity`) and `fromLocalIndex`es of every link from the
 * root down to it, in order. Replacing an ancestor with another declaration
 * (`openAt`) changes the id of every card below it, even when the new card at
 * the same depth has the same declaration and `localIndex`es, so a search
 * "current" held by (card id, line) never jumps onto the replacement.
 */
export function peekCardId(chain: PeekChain, depth: number): string {
  const parts: string[] = [];
  for (let d = 0; d <= depth && d < chain.length; d++) {
    const x = linkIdentity(chain[d]!);
    parts.push(`${x.path}\u0000${x.id}\u0000${chain[d]!.fromLocalIndex ?? ''}`);
  }
  return parts.join('\u0001');
}

/**
 * Whether `a` and `b` are the SAME chain — same length, and each link's
 * `path` + (`key`, or `start_line` when there's no key) and `callLine` equal in order —
 * docs/design.md §12, "同じノードをもう一度クリックしたら閉じる":
 * `SplitDiff.tsx`'s `peekRequest`-consuming effect uses
 * this to tell "the reader clicked the same Calls node again" (close the
 * peek, Ctrl+click's own toggle) apart from "a different node, or the same
 * node reopened after being × away" (replace/open as usual) — `CallsTree`
 * itself holds no memory of what's already open; every click just fires a
 * fresh `requestPeek`, and this comparison is what makes the toggle behave
 * WITHOUT one.
 *
 * Each link's `callLine` is compared too (`null` and absent are both "none"; Issue #326): a
 * Callers caller reached through another call line is the same declaration but a different
 * click, so it reopens (the header's `path:line` updates) instead of closing. outgoing Calls and
 * Ctrl+click carry no `callLine`, so they toggle as before. {@link peekCardId} leaves it out —
 * the card's body is the same declaration, so a search position is kept.
 *
 * Structural, not reference equality — every `requestPeek` call builds a
 * brand new `chain` array (and fresh `DeclRef` objects within it, from
 * whatever the Calls query most recently returned), so `a === b` or even
 * `a[i] === b[i]` would never be `true` even for a literal re-click of the
 * exact same node. `fromLocalIndex` is deliberately NOT compared: it's
 * derived from `from_ranges`/`start_line` (`lib/callsTree.ts`'s
 * `peekRequestForClick`), which only round out to the same chain's own
 * shape anyway — the `path`/`key`/`start_line` identity plus `callLine`
 * below is what actually says "the same declarations, reached the same way,
 * in the same order".
 */
export function sameChain(a: PeekChain, b: PeekChain): boolean {
  if (a.length !== b.length) return false;
  return a.every((link, i) => {
    const x = linkIdentity(link);
    const y = linkIdentity(b[i]);
    return x.path === y.path && x.id === y.id && (link.callLine ?? null) === (b[i]!.callLine ?? null);
  });
}

/**
 * Whether going from `prev` to `next` (both root-first per-link live
 * `viewed` snapshots, same shape `viewedSuffixStart` takes) TICKED at least
 * one link — some index `i` with `prev[i] === false && next[i] === true`
 * (2026-09-19, `SplitDiff.tsx`'s `PeekChainWatcher`: "a cascade is
 * triggered by a tick, and only a tick").
 *
 * This is deliberately narrower than "did `viewedSuffixStart`'s result
 * change" or even "did any value change" — both of those also fire on an
 * UNTICK, which must never close anything: unticking a link the reader is
 * reconsidering must not remove a card they're still looking at, including
 * one nested further in (bug, reproduced in the real app: a chain
 * `[Outside, Memory]` with `viewed = [true, null]` — `Outside` already
 * ticked, `Memory` not reviewable — sits open; unticking `Outside` alone
 * makes `viewed = [false, null]`, and `viewedSuffixStart` on its own still
 * returns `1` — the trailing non-reviewable `null` still pops — which a
 * naive "did the suffix start move" watcher read as "close down to 1",
 * dropping the `Memory` card from an UNTICK). Requiring an actual
 * `false → true` transition at some index rules this out categorically: an
 * untick only ever produces `true → false` transitions, never the reverse,
 * so `wasTicked` is `false` for it.
 *
 * Only a REAL `false` counts as the "from" side: `'unknown' → true` is a
 * stale or missing value being replaced by the actual one (a frozen `false`
 * in the Calls response meeting the file's real `true`), not the reader's
 * tick, so it must not close a card just opened (docs/design.md §10, Issue
 * #612).
 *
 * `prev`/`next` of different lengths (the chain itself was reshaped, not
 * ticked) are treated as "no tick" too — `SplitDiff.tsx`'s own
 * chain-identity guard already keeps this function from ever being asked
 * about that case in practice (a reshape produces a new `chain` array,
 * which that guard catches first), but the mismatch is handled here too
 * so this stays correct in isolation.
 */
export function wasTicked(prev: ChainViewed[], next: ChainViewed[]): boolean {
  if (prev.length !== next.length) return false;
  return prev.some((v, i) => v === false && next[i] === true);
}
