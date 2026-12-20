// Where the comments of a peek card's body lines go (docs/design.md §10 "カードの行へのコメント"). Pure, like
// `comments.ts`, which it builds on: a card's body is cut from its file's `FileDiff.rows`, but a thread (or a
// question) is placed against the WHOLE file's rows — exactly as the main diff places it — and only then mapped back
// to the card's own row indexes (`fromLocalIndex` space). Placing against the cut rows would miss a line the cut
// left out of `commentableRows`' reach and could choose a different row for a line number.

import type { RefObject } from 'react';
import type { DiffRow, LineThread, QuestionThread, ThreadsInfo } from '../api/types';
import { placeThreads } from './comments';
import { placeQuestions } from './questions';

/** One card row's comments, by side. A side with nothing is an empty array (never `undefined`). */
export interface CardLineComments {
  left: LineThread[];
  right: LineThread[];
  leftQuestions: QuestionThread[];
  rightQuestions: QuestionThread[];
}

/**
 * Whether the threads' positions can be trusted against the card's rows: the main diff's test (the threads were read
 * at the session's head), and also that the diff the card was cut from is of that head — a file's diff can be one
 * refresh behind the session for a moment, and line numbers of the old text would put a thread on the wrong line.
 */
export function cardHeadMatches(threadsHeadSha: string | undefined, sessionHeadSha: string | undefined, diffHeadSha: string | null | undefined): boolean {
  if (threadsHeadSha === undefined) return true; // Not read yet: nothing to place (the main diff's rule).
  if (threadsHeadSha !== sessionHeadSha) return false;
  return diffHeadSha == null || diffHeadSha === sessionHeadSha;
}

/**
 * The comments of a card, keyed by the card row they sit under. `fileRows` is the whole file's `FileDiff.rows`,
 * `fileIndexes[i]` the file-wide index of the card's `i`-th row (`sliceDeclBodyIndexes`). Only rows the card has
 * appear: a thread on a `removed` row (the card skips those) or outside the declaration places nowhere here.
 */
export function placeCardComments(
  fileRows: DiffRow[],
  fileIndexes: readonly number[],
  threads: readonly LineThread[],
  questions: readonly QuestionThread[],
  headMatches: boolean,
): Map<number, CardLineComments> {
  const out = new Map<number, CardLineComments>();
  if (threads.length === 0 && questions.length === 0) return out;
  const local = new Map<number, number>();
  fileIndexes.forEach((fileIndex, i) => local.set(fileIndex, i));
  const slot = (fileIndex: number): CardLineComments | null => {
    const i = local.get(fileIndex);
    if (i === undefined) return null;
    let c = out.get(i);
    if (!c) {
      c = { left: [], right: [], leftQuestions: [], rightQuestions: [] };
      out.set(i, c);
    }
    return c;
  };
  if (threads.length > 0) {
    for (const [fileIndex, placed] of placeThreads([...threads], fileRows, headMatches).inline) {
      const c = slot(fileIndex);
      if (!c) continue;
      for (const t of placed) (t.side === 'left' ? c.left : c.right).push(t);
    }
  }
  if (questions.length > 0) {
    for (const [fileIndex, placed] of placeQuestions(questions, fileRows)) {
      const c = slot(fileIndex);
      if (!c) continue;
      for (const q of placed) (q.side === 'left' ? c.leftQuestions : c.rightQuestions).push(q);
    }
  }
  return out;
}

/** What `PeekStack` hands each card from `SplitDiff` (one memoized object, `null` where cards show no comments —
 * Commits, Develop's Changes). */
export interface PeekCommentsContext {
  /** A `pull_request` session: threads are read and comments may be written. */
  isPullRequest: boolean;
  /** The poller holds this session's head back for a pending comment (§16). */
  commentsHeld: boolean;
  /** Questions can be asked in this session at all (§41: not read-only, not a remote connection, not the narrow screen);
   * whether the card's own file can be asked about is judged on its `FileEntry` (`canAskFile`). */
  questionsOffered: boolean;
  /** The session's tracked head, which the threads and the card's diff are checked against. */
  sessionHeadSha: string | undefined;
  /** The threads as the hosting `SplitDiff` read them, and whether that read is failing. The card only reads these:
   * the fetch (and its retries) belongs to the diff, so a card mounting and unmounting while scrolled never asks. */
  threads: ThreadsInfo | undefined;
  threadsFailed: boolean;
  /** The pane the diff scrolls in and the height of the file header sticking over its top: a range drag in a card
   * scrolls the pane and stops under the header (docs/design.md §10 "スクロール"); without them (a card outside the grid) there is no auto-scroll. */
  scrollElRef?: RefObject<HTMLElement | null>;
  headerHeight?: number;
}
