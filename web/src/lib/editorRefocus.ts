// Issue #1007 (docs/design.md §41 "下書きの欄をタブの中に"): keeps the focus of a draft's editor when it is remounted under
// another parent because the tabs around it came or went. Issue #1583 (§16 "送り先が消えた下書き" → "フォーカスを引き継ぐ"): also
// when a reply / edit editor is rebuilt elsewhere (thread or comment gone, file gone from the diff, rename).

let pending: { start: number; end: number; at: string } | null = null;

/**
 * Where a draft is, so the focus goes back to an editor of that same draft only (`''`: not one worth keeping the focus for).
 * A new line draft is keyed on its position; a reply on its thread's id and an edit on its comment's id (docs/design.md §16
 * "フォーカスを引き継ぐ", Issue #1583: their path and line are rewritten when the thread moves, so only the id is stable).
 * The kinds are prefixed so a place never equals another kind's.
 */
export function draftPlace(
  draft: { subject: string; path: string; side?: string | null; line?: number | null; commentId: string | null; replyToThreadId: string | null } | null,
): string {
  if (!draft) return '';
  if (draft.replyToThreadId !== null) return `reply\0${draft.replyToThreadId}`;
  if (draft.commentId !== null) return `edit\0${draft.commentId}`;
  return draft.subject === 'line' ? `${draft.path}\0${draft.side}\0${draft.line}` : '';
}

/** The editor in `at` is going away with the focus (caret `start`..`end`): the next mount in this commit may take it. */
export function rememberRefocus(at: string, start: number, end: number) {
  if (at === '') return;
  pending = { start, end, at };
  // Only the commit that remounts the editor may use it.
  queueMicrotask(() => {
    pending = null;
  });
}

/**
 * Takes what `rememberRefocus` left, once, if it is for `place` (an editor of another draft leaves it for the matching one,
 * §16 "フォーカスを引き継ぐ"; it still expires at the microtask, so a destination drawn later never takes the focus).
 */
export function takePendingRefocus(place: string): { start: number; end: number; at: string } | null {
  if (!pending || place === '' || pending.at !== place) return null;
  const p = pending;
  pending = null;
  return p;
}

/** Drops a refocus still waiting (tests, which unmount editors without a following mount). */
export function resetPendingRefocusForTest() {
  pending = null;
}
