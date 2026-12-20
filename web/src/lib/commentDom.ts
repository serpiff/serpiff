// Finding a comment's own element in the DOM (the landing of a jump to a comment, the search's current match).
//
// A thread can be drawn more than once: in the diff, and again as a copy under a peek card's line (docs/design.md §10
// "カードの行へのコメント"). The copy sits inside the card's `[data-peek-body]` — inside the diff's own grid, and a
// card of another file can sit inside this file's diff — so a bare `querySelector('[data-comment-id=…]')` may meet a
// copy first. Landings and the search's "current" mark belong to the diff's own comment: every lookup goes through here.

/** The card copies' marker: a peek card's body (`PeekPanel.tsx`, `data-peek-body`). */
const CARD_BODY = '[data-peek-body]';

/** The element of comment `commentId` under `root`, never a peek card's copy; `null` when it is not drawn. */
export function findCommentEl(root: ParentNode | null | undefined, commentId: string): HTMLElement | null {
  if (!root) return null;
  for (const el of root.querySelectorAll<HTMLElement>(`[data-comment-id="${commentId}"]`)) {
    if (el.closest(CARD_BODY) === null) return el;
  }
  return null;
}
