import { useMemo } from 'react';

import { useFileDiff, useFiles, useSource } from '../../api/queries';
import type { DeclEntry, DeclRef, DiffRow, DiffSide } from '../../api/types';
import { commentableRows } from '../../lib/comments';
import type { CommentableSides } from '../../lib/comments';
import { sliceDeclBodyIndexes, sliceDeclBodyRows } from '../../lib/peekBody';
import type { PeekCommentsContext } from '../../lib/peekComments';
import { canAskFile, type CommentModes } from '../../lib/questions';
import { draftTookTarget, selectionOutcome } from '../../lib/rangeDrag';
import { cardDraftOf, lineDraftOf, useAppStore } from '../../store';
import type { PeekCardRef } from '../../store';

// What a peek card and the host file's selection bar (docs/design.md §10 "範囲と Suggest change") both need of a card's file: its
// body rows, the rules of its "+" and of a comment on its lines, and what a comment from a selection does. Kept out of
// `PeekPanel.tsx` so the host's `CardSelectionBar` reads the very same things (one rule, not two).

const NO_COMMENTABLE: ReadonlyMap<number, CommentableSides> = new Map();
const NO_ROWS: readonly DiffRow[] = [];

/**
 * `decl.start_line`..`decl.end_line` (1-based, inclusive) of `decl.path`,
 * as a `DiffRow[]` — either sliced straight out of this session's own
 * diff (`decl.in_diff`), keeping the real added/removed/modified coloring,
 * or built as synthetic all-context rows from a `source` peek's plain
 * text (`decl.in_diff === false`). Unifying both into the same `DiffRow[]`
 * shape is what lets the card (and its token lookup) not care which case
 * it's in at all.
 */
export function useBodyRows(
  sessionId: number,
  decl: DeclRef,
): {
  rows: DiffRow[] | null;
  status: 'loading' | 'error' | 'ready';
  errorMessage?: string;
  /** The server's reason the source cannot be served (worded when drawn). */
  sourceUnavailable?: string;
  /** This declaration's own CURRENT entry in its file's diff — `undefined`
   * whenever there isn't one to read yet (see `liveDeclState`'s own doc for
   * every such case). Exposed here (rather than a second `useFileDiff` call
   * back in `PeekPanel`) so there's exactly one place reading `decl.path`'s
   * diff query — this hook already fetches it for the body rows above. */
  declEntry: DeclEntry | undefined;
  /** What this panel's body was cut FROM — the whole file's rows, or its
   * source text — rather than the cut itself. New only when the file was
   * genuinely re-read: a review-state patch (`useSetFileState`'s
   * optimistic update) rewrites `FileDiff.decls` and carries `rows` over
   * untouched, so this stays put while the derived `rows` slice above
   * does not. That distinction is what `PeekPanel`'s reset effect needs —
   * ticking Viewed must not be mistaken for a refetch and close every
   * nested peek under it (2026-09-19, from the real app). */
  content: unknown;
  /** The body was cut from the file's diff rows (not from `source`): the card's rows are diff lines, so
   * they take call marks (docs/design.md §10 「カードの中の呼び出しの印」). */
  fromDiff: boolean;
  /** The whole file's rows the body was cut from (`null` unless `fromDiff`): what the card's comments are placed against. */
  fileRows: DiffRow[] | null;
  /** `head_sha` of the diff the rows were cut from. */
  headSha: string | null | undefined;
} {
  const diffQuery = useFileDiff(sessionId, decl.in_diff ? decl.path : undefined);
  // A diff can be skipped server-side for exceeding the session's
  // configured size caps (`FileDiff.binary`/`too_large`) even for a file
  // that IS part of the diff — `diffQuery.data.rows` is empty in that
  // case, which would otherwise silently read as "declaration has no
  // lines" instead of "couldn't read the diff". `source` has its own,
  // separate cap (`core::refs::read_source`) and reads the worktree file
  // directly, so it can usually still serve the file even when the DIFF
  // itself was too big to compute.
  const diffUnusable = decl.in_diff && diffQuery.data !== undefined && (diffQuery.data.binary || diffQuery.data.too_large);
  const needsSource = !decl.in_diff || diffUnusable;
  const sourceQuery = useSource(sessionId, needsSource ? decl.path : undefined);

  // This declaration's own CURRENT `DeclEntry`, straight out of the SAME
  // `diffQuery` fetched for the body rows above — see `liveDeclState`'s own
  // doc for why the header's controls must read this instead of `decl`'s
  // frozen `status`/`viewed`/`changed_since_viewed`.
  const declEntry = decl.in_diff ? diffQuery.data?.decls?.find((d) => d.key === decl.key) : undefined;

  const body = useMemo<{ rows: DiffRow[] | null; status: 'loading' | 'error' | 'ready'; errorMessage?: string; sourceUnavailable?: string }>(() => {
    if (decl.in_diff) {
      if (diffQuery.isError) return { rows: null, status: 'error', errorMessage: diffQuery.error.message };
      if (!diffQuery.data) return { rows: null, status: 'loading' }; // Don't know yet whether it's usable.
      if (!diffUnusable) {
        // `sliceDeclBodyRows` (lib/peekBody.ts, 段階 2b): the declaration's
        // range is HEAD-side (`DeclRef.start_line`/`end_line` — see its own
        // doc), so only rows with a right (head) line in range qualify. A
        // `removed` row (left-only, no `right` at all) is therefore never
        // included here even if it sits between two rows that are —
        // deliberately: there is no head-side line number to place it at,
        // and this is a peek of the declaration as it exists in the diff's
        // head text, not a full context view of every historical edit
        // inside it.
        const rows = sliceDeclBodyRows(decl, { kind: 'diff', rows: diffQuery.data.rows });
        return { rows, status: 'ready' };
      }
      // `diffUnusable`: fall through to the `source` branch below, same
      // as the `!decl.in_diff` case.
    }
    if (sourceQuery.isError) return { rows: null, status: 'error', errorMessage: sourceQuery.error.message };
    if (!sourceQuery.data) return { rows: null, status: 'loading' };
    if (sourceQuery.data.unavailable) {
      return { rows: null, status: 'error', sourceUnavailable: sourceQuery.data.unavailable };
    }
    const rows = sliceDeclBodyRows(decl, { kind: 'source', text: sourceQuery.data.text });
    return { rows, status: 'ready' };
  }, [decl, diffUnusable, diffQuery.data, diffQuery.isError, diffQuery.error, sourceQuery.data, sourceQuery.isError, sourceQuery.error]);

  const content = decl.in_diff && !diffUnusable ? diffQuery.data?.rows : sourceQuery.data?.text;

  const fromDiff = decl.in_diff && !diffUnusable && !diffQuery.isError && diffQuery.data !== undefined;
  return { ...body, declEntry, content, fromDiff, fileRows: fromDiff ? (diffQuery.data?.rows ?? null) : null, headSha: diffQuery.data?.head_sha };
}


/** Why a comment cannot be written on a card's lines now: the head is held / the threads read fails, or the card's diff is of
 * another head than the session's (a "+" is withheld for the same reasons). */
export type CardBlockReason = 'held' | 'head';

/**
 * What a card's file allows (the diff's `plusAllowed` / `numSelectAllowed` / `commentModes`, for the card's own file): which
 * rows take a comment (file-wide, and mapped to the card's rows), what a new draft may be, and why a comment cannot be written now.
 */
export function useCardCommentRules(
  sessionId: number,
  path: string,
  ctx: PeekCommentsContext | null,
  decl: DeclRef,
  fileRows: DiffRow[] | null,
  diffHeadSha: string | null | undefined,
  /** Line numbers are chosen by tap (`selectIsNarrowTouch`; the bar's own rules pass `true`). */
  narrowTouch: boolean,
) {
  const files = useFiles(sessionId, { enabled: ctx !== null });
  const fileEntry = files.data?.find((f) => f.path === path);
  const isPullRequest = ctx?.isPullRequest === true;
  // A question is placed by line numbers of the session's head like a thread: not against a card diff of another head.
  const diffHeadOk = diffHeadSha == null || diffHeadSha === ctx?.sessionHeadSha;
  const fileIndexes = useMemo(() => (fileRows ? sliceDeclBodyIndexes(decl, fileRows) : null), [decl, fileRows]);
  const localOfFile = useMemo(() => new Map((fileIndexes ?? []).map((f, i) => [f, i] as const)), [fileIndexes]);
  const fileCommentable = useMemo(() => (fileRows ? commentableRows(fileRows) : null), [fileRows]);
  const commentable = useMemo(() => {
    const out = new Map<number, CommentableSides>();
    if (!fileCommentable) return out;
    for (const [fileIndex, sides] of fileCommentable) {
      const i = localOfFile.get(fileIndex);
      if (i !== undefined) out.set(i, sides);
    }
    return out;
  }, [fileCommentable, localOfFile]);
  const commentsAllowed = ctx !== null && ctx.isPullRequest && !ctx.commentsHeld && !ctx.threadsFailed;
  const held = ctx !== null && ctx.isPullRequest && ctx.commentsHeld;
  const askAllowed = ctx !== null && ctx.questionsOffered && fileEntry !== undefined && canAskFile(fileEntry);
  const modes = useMemo<CommentModes>(() => ({ comment: commentsAllowed, question: askAllowed, held }), [commentsAllowed, askAllowed, held]);
  const plusAllowed = (commentsAllowed || askAllowed) && diffHeadOk;
  const blockReason: CardBlockReason | null = ctx?.commentsHeld || ctx?.threadsFailed ? 'held' : !diffHeadOk ? 'head' : null;
  return {
    fileIndexes,
    localOfFile,
    commentable,
    fileCommentable: fileCommentable ?? NO_COMMENTABLE,
    modes,
    commentsAllowed,
    diffHeadOk,
    plusAllowed,
    selectAllowed: narrowTouch ? isPullRequest : plusAllowed,
    blockReason,
  };
}

/**
 * The "+" of a card line (also the selection bar's Comment): the last-chosen line of this card's selection makes its range, any
 * other is one line (the diff's rule, #374). The draft is the card's.
 */
export function openCardLineComment(args: {
  card: PeekCardRef;
  path: string;
  side: DiffSide;
  line: number;
  fileRows: readonly DiffRow[] | undefined;
  fileCommentable: ReadonlyMap<number, CommentableSides> | undefined;
  commentMode: boolean;
}) {
  const { card, path, side, line, commentMode } = args;
  const store = useAppStore.getState();
  const mode = commentMode ? 'comment' : 'question';
  const outcome = selectionOutcome(store.lineSelection, lineDraftOf(cardDraftOf(store.commentDraft, card)), path, side, line, args.fileRows ?? NO_ROWS, args.fileCommentable ?? NO_COMMENTABLE, card);
  if (outcome?.type === 'setRange') {
    const nonce = store.commentDraft?.openedNonce;
    store.setCommentDraftRange(outcome.range);
    if (useAppStore.getState().commentDraft?.openedNonce === nonce) store.refocusCommentDraft();
    store.clearLineSelection();
    return;
  }
  const target = outcome ?? { line, startLine: undefined };
  store.openCommentDraft(path, side, target.line, { mode, card, ...(target.startLine === undefined ? {} : { startLine: target.startLine }) });
  // A draft with text elsewhere is kept and refocused instead of opening here: then nothing was made, and the selection stays.
  if (draftTookTarget(lineDraftOf(cardDraftOf(useAppStore.getState().commentDraft, card)), path, side, target.line)) store.clearLineSelection();
}
