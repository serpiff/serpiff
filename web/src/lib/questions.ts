// Pure logic for Question (Issue #774, docs/design.md §41): which files and
// ranges take a question, where a thread's card lands on a diff, the range
// label and how each failure reads. Framework-free so it is cheap to unit
// test; the components (`QuestionCard`, `CommentEditor`) only render what
// these return. The shapes follow `lib/suggestions.ts` (§24).

import { ApiError } from '../api/client';
import type { DiffRow, DiffSide, FileEntry, QuestionThread, QuestionTurn, SessionRecord } from '../api/types';
import type { T } from '../i18n';
import type { Key } from '../i18n/en';
import type { PeekCardRef } from '../store';
import { commentableRows, lineRowIndex } from './comments';
import { CUSTOM_PROMPT_MAX_BYTES, customPromptBytes, MODEL_CHOICES } from './suggestions';

// -- which files and ranges take a question ------------------------------------

/** Paths the server will not put in a prompt: a control character, `<`, or a
 * Unicode line separator (`core::suggestions::input::is_sendable_path`). */
const UNSENDABLE_PATH = /[\p{Cc}<\u2028\u2029]/u;

/** Whether the path is one the server can send to `claude`. */
export function isSendablePath(path: string): boolean {
  return !UNSENDABLE_PATH.test(path);
}

/**
 * Whether a question can be asked about this file at all (docs/design.md §41
 * "入力"): the web's counterpart of the server's `can_send_file` — not
 * generated, not an image (SVG included), not `too_large` (also while forced
 * open), and a path that can be sent. A binary file has no commentable row, so
 * it never offers a "+" in the first place. The tabs are not shown otherwise.
 */
export function canAskFile(entry: Pick<FileEntry, 'path' | 'generated' | 'too_large' | 'image'>): boolean {
  return !entry.generated && !entry.too_large && !entry.image && isSendablePath(entry.path);
}

/**
 * What a NEW draft's editor offers on this file (docs/design.md §41 "表示
 * （web）"): the Comment tab (a `pull_request` session, no hold) and/or the
 * Question tab (`questionsAllowed` and a file that can be asked about).
 * Without `modes` the editor is the plain comment editor.
 */
export interface CommentModes {
  comment: boolean;
  question: boolean;
  /** Why `comment` is false, when it is: the head is held (`remote_head` set — Refresh brings comments back),
   * rather than the threads failing to load (Issue #1417). Only the wording of the reason changes. */
  held: boolean;
}

/**
 * The mode a NEW draft shows: the draft's own `mode`, except that without the
 * Question tab it is always a comment.
 */
export function effectiveDraftMode(
  modes: Pick<CommentModes, 'comment' | 'question'> | undefined,
  mode: 'comment' | 'question',
): 'comment' | 'question' {
  // Without the Question tab it is the plain comment editor. Where only
  // Question is offered a stored `comment` draft is NOT turned into a question
  // (its text was written as a comment and must not be sent to claude); the
  // editor shows the Comment tab disabled with the reason instead.
  if (!modes || !modes.question) return 'comment';
  return mode;
}

/**
 * The hunk a `(side, line)` sits in, or `null` when it is not a row that takes
 * a comment: hunks are the maximal runs of consecutive row indices
 * `commentableRows` keeps (`core::suggestions::commentable::hunks`), so a range
 * may not span the gap between two of them.
 */
function hunkOf(rows: readonly DiffRow[], side: DiffSide, line: number): number | null {
  const commentable = commentableRows(rows as DiffRow[]);
  let hunk = -1;
  let prev = -2;
  for (const [i, sides] of commentable) {
    if (i !== prev + 1) hunk++;
    prev = i;
    const row = rows[i];
    const number = side === 'left' ? row.left?.number : row.right?.number;
    if (number === line && (side === 'left' ? sides.left : sides.right)) return hunk;
  }
  return null;
}

/**
 * Why a range cannot be sent as a question, or `null` when it can. The server
 * answers 400 for a `start_line` that is not on the same side and in the same
 * hunk as `line` (docs/design.md §41 "API"), and the "+" drag
 * (`lib/rangeDrag.ts`) can make a range across hunks, so Ask is disabled with
 * this reason instead of sending it. Without `rows` (the diff is not loaded)
 * nothing can be judged and the server decides.
 */
export function questionRangeProblem(
  rows: readonly DiffRow[] | undefined,
  side: DiffSide,
  line: number,
  startLine: number | null,
  t: T,
): string | null {
  if (startLine === null || !rows || rows.length === 0) return null;
  const end = hunkOf(rows, side, line);
  const start = hunkOf(rows, side, startLine);
  if (end === null || start === null || end !== start) {
    return t('diff.question.spansHunks');
  }
  return null;
}

// -- labels --------------------------------------------------------------------

/** A range's label as the prompt writes it (docs/design.md §41 "入力"): `R12`,
 * `R12-R14` for a range, `L7` on the base side. */
export function questionRangeLabel(side: DiffSide, line: number, startLine: number | null): string {
  const p = side === 'left' ? 'L' : 'R';
  return startLine !== null ? `${p}${startLine}-${p}${line}` : `${p}${line}`;
}

// -- the tabs under a line -------------------------------------------------------

/** The store's `cardTabs` key for the cards at `(path, side, line)` — a row's
 * line number on that side, which is what both a comment thread and a question
 * thread are placed by (`placeQuestions`, `placeThreads`). */
export function cardTabKey(path: string, side: DiffSide, line: number): string {
  return `${path}\0${side}\0${line}`;
}

/** Where a tab was chosen (docs/design.md §10 "カードの行へのコメント"): `undefined` is the main diff (and a landing or a
 * send, which are the diff's), a string is a peek card's own key (`cardPlaceKey`). */
export type CardTabPlace = string | undefined;

/** A peek card as a place of tab choices: the card the draft is in, by its identity. */
export function cardPlaceKey(card: { hostPath: string; originRow: number; depth: number; cardId: string } | undefined): CardTabPlace {
  return card === undefined ? undefined : `${card.hostPath}\0${card.originRow}\0${card.depth}\0${card.cardId}`;
}

/** The tab a place shows: of the choices stored under `keys`, the latest one (largest `seq`); Comments when
 * none was made. A Split / Unified line has the one key; a Rendered popover also follows the keys of the
 * lines of the threads inside it, so what is sent from a line shows there too.
 *
 * `here` is the place asking, for the rule of §10: a place that holds an editor (`editorTab`: the tab its new draft's
 * mode shows, or Comments for a reply / edit; `null` when it holds none) follows only a choice made in its own place
 * (`place`), and shows its editor's tab when the latest choice was made in another one — a click in the card's copy of
 * a line, or in the diff's, must not hide the text being written in the other. A place with no editor follows the
 * latest choice wherever it was made. Shared by `CardTabs` and the search's reach (`useSearch`). */
export function resolveCardTab(
  cardTabs: Readonly<Record<string, { tab: 'comment' | 'question'; seq: number; place?: CardTabPlace }>>,
  keys: readonly string[],
  counts?: { comment: number; question: number },
  here?: { place: CardTabPlace; editorTab: 'comment' | 'question' | null },
): 'comment' | 'question' {
  let best: { tab: 'comment' | 'question'; seq: number; place?: CardTabPlace } | undefined;
  for (const k of keys) {
    const c = cardTabs[k];
    if (c && (!best || c.seq > best.seq)) best = c;
  }
  if (best) return here?.editorTab && best.place !== here.place ? here.editorTab : best.tab;
  // Nothing chosen: Comments, unless the place has questions only (docs/design.md §41 "片方でもあればタブにする").
  return counts && counts.comment === 0 && counts.question > 0 ? 'question' : 'comment';
}

/** The tab a place draws (docs/design.md §41 "0 件の側のタブ"): the chosen one, except that a side with no threads is
 * drawn only while its new line draft is open there (`draftTab`, the draft's mode as the editor shows it; `null` for
 * none) — otherwise the side that has threads. Shared by `CardTabs` and the search's reach (`useSearch`). */
export function shownCardTab(
  chosen: 'comment' | 'question',
  counts: { comment: number; question: number },
  draftTab: 'comment' | 'question' | null,
): 'comment' | 'question' {
  if (counts[chosen] === 0 && draftTab !== chosen) return chosen === 'comment' ? 'question' : 'comment';
  return chosen;
}

/** Where `CardTabs`' button in a 0-count tab starts a new draft: the position (and range) of the first thread
 * there — comment threads first, then questions; a thread with no current `line` is skipped. `null` when none. */
export function cardTabAnchor(
  threads: readonly { side: DiffSide; line: number | null; start_line: number | null }[],
  questions: readonly { side: DiffSide; line: number; start_line: number | null }[],
): { side: DiffSide; line: number; startLine: number | null } | null {
  for (const t of threads) {
    if (t.line !== null) return { side: t.side, line: t.line, startLine: t.start_line };
  }
  const q = questions[0];
  return q ? { side: q.side, line: q.line, startLine: q.start_line } : null;
}

export interface NewDraftInfo {
  path: string;
  anchor: { side: DiffSide; line: number; startLine: number | null } | null;
  commentTab: boolean;
  modes: CommentModes;
  /** The peek card the place is in: a draft its button opens starts there (docs/design.md §10 "カードの行へのコメント"). */
  card?: PeekCardRef;
}

/** Whether `CardTabs` draws its tab row for a place with these counts (docs/design.md §41 "片方でもあればタブにする"). */
export function cardTabsShown(commentCount: number, questionCount: number, newDraft: NewDraftInfo | undefined): boolean {
  return (
    (commentCount > 0 && questionCount > 0) ||
    (newDraft !== undefined &&
      newDraft.anchor !== null &&
      commentCount + questionCount > 0 &&
      (commentCount > 0 || newDraft.commentTab) &&
      (questionCount > 0 || newDraft.modes.question))
  );
}

// -- copying -------------------------------------------------------------------

/** What a turn's Copy puts on the clipboard (docs/design.md §41 "Copy"): `Q: `
 * the question, a blank line, `A: ` the answer's Markdown. */
export function questionTurnCopyText(turn: Pick<QuestionTurn, 'question' | 'answer'>): string {
  return `Q: ${turn.question}\n\nA: ${turn.answer ?? ''}`;
}

/** The done turns of a thread, i.e. the ones Copy all writes out. */
export function copyableTurns(thread: Pick<QuestionThread, 'turns'>): QuestionTurn[] {
  return thread.turns.filter((t) => t.status === 'done' && t.answer !== null);
}

/** The marker of a question posted as a comment (docs/design.md §41 "行コメントにする"); not translated. */
export const MEMO_PREFIX = '[memo]\n';

/** The body of the draft `Post as comment` opens: `[memo]` on a line of its own and the done turns as Copy all
 * writes them, without the `<path> <range>` line — `Q: <first question>`, a blank line, `A: <answer>`, and so on. */
export function questionThreadMemoText(thread: Pick<QuestionThread, 'turns'>): string {
  return MEMO_PREFIX + copyableTurns(thread).map(questionTurnCopyText).join('\n\n');
}

/** What Copy all puts on the clipboard (docs/design.md §41 "Copy"): `<path>
 * <range>` and then each done turn as `questionTurnCopyText`, blank-line
 * separated. Running, failed and canceled turns are left out. */
export function questionThreadCopyText(thread: Pick<QuestionThread, 'path' | 'side' | 'line' | 'start_line' | 'turns'>): string {
  const head = `${thread.path} ${questionRangeLabel(thread.side, thread.line, thread.start_line)}`;
  return [head, ...copyableTurns(thread).map(questionTurnCopyText)].join('\n\n');
}

// -- placement on a diff -------------------------------------------------------

/** The one test behind "current" (docs/design.md §41 "保存"): the thread was
 * asked against exactly the session's head AND merge-base — what the server
 * reports as `is_current`, compared here against the session as the web has
 * it now (like `lib/suggestions.ts`'s `isSuggestionCurrent`), so a head
 * update never leaves a card up for the moment before the questions are read
 * again. */
export function isQuestionCurrent(
  t: Pick<QuestionThread, 'head_sha' | 'merge_base_sha'>,
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
): boolean {
  return t.head_sha === session.head_sha && t.merge_base_sha === session.merge_base_sha;
}

/** The threads of `path` that belong on its diff: the current ones. The one
 * predicate behind the cards (`useFileQuestions`) and search's pinned-rows
 * reproduction (`lib/useSearch.ts`). */
export function placeableQuestions(
  threads: readonly QuestionThread[],
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
  path: string,
): QuestionThread[] {
  return threads.filter((t) => t.path === path && isQuestionCurrent(t, session));
}

/**
 * Row index -> the threads anchored there (at the range's END line, like a
 * comment), in the order given — the counterpart of `lib/suggestions.ts`'s
 * `placeSuggestions`. A thread whose line isn't in `rows` (defensive: the
 * server only keeps lines that were commentable) is left out; it stays in the
 * sidebar's list, never in a file's tail.
 */
export function placeQuestions(threads: readonly QuestionThread[], rows: readonly DiffRow[]): Map<number, QuestionThread[]> {
  const byRow = new Map<number, QuestionThread[]>();
  for (const t of threads) {
    const rowIndex = lineRowIndex(rows, t.side, t.line);
    if (rowIndex === null) continue;
    const existing = byRow.get(rowIndex);
    if (existing) existing.push(t);
    else byRow.set(rowIndex, [t]);
  }
  return byRow;
}

// -- a thread's state ----------------------------------------------------------

/** The thread's turn being answered, if any (the server keeps at most one). */
export function runningTurn(thread: Pick<QuestionThread, 'turns'>): QuestionTurn | null {
  return thread.turns.find((t) => t.status === 'running') ?? null;
}

// -- the sidebar's Questions section ------------------------------------------

/** The sidebar's list (docs/design.md §41 "サイドバーの Questions の区画"). */
export interface PartitionedQuestions {
  /** Current threads, in the diff's file order, then line order. */
  current: QuestionThread[];
  /** Threads asked against another head / merge-base, grouped by `head_sha`
   * AND `merge_base_sha` (newest group first), each group in the same
   * file/line order. `baseMoved`: the head is the session's, only the
   * merge-base differs. */
  stale: { headSha: string; mergeBaseSha: string; baseMoved: boolean; threads: QuestionThread[] }[];
}

/**
 * Sorts threads by the diff's file order (`paths`, the Files list; a path the
 * list does not have goes after the rest, by path), then by line (the end
 * line, left before right on the same line), then by id.
 */
export function sortQuestionThreads(threads: readonly QuestionThread[], paths: readonly string[]): QuestionThread[] {
  const order = new Map(paths.map((p, i) => [p, i]));
  const rank = (path: string) => order.get(path) ?? Number.MAX_SAFE_INTEGER;
  return [...threads].sort(
    (a, b) =>
      rank(a.path) - rank(b.path) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.line - b.line ||
      (a.side === b.side ? 0 : a.side === 'left' ? -1 : 1) ||
      a.id - b.id,
  );
}

/**
 * Splits the session's threads into the current ones (same head and
 * merge-base as the session as the web has it, the same test as the cards on
 * the diff) and the rest grouped by the head and merge-base they were asked at. A group's
 * place is its newest thread's: the server lists threads oldest first, so the
 * group seen last comes first.
 */
export function partitionQuestions(
  threads: readonly QuestionThread[],
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
  paths: readonly string[],
): PartitionedQuestions {
  const current: QuestionThread[] = [];
  const byKey = new Map<string, QuestionThread[]>();
  for (const t of threads) {
    if (isQuestionCurrent(t, session)) current.push(t);
    else {
      const key = `${t.head_sha}:${t.merge_base_sha}`;
      const list = byKey.get(key);
      if (list) list.push(t);
      else byKey.set(key, [t]);
    }
  }
  const stale = [...byKey.values()]
    .map((list) => ({
      headSha: list[0]!.head_sha,
      mergeBaseSha: list[0]!.merge_base_sha,
      baseMoved: list[0]!.head_sha === session.head_sha,
      threads: sortQuestionThreads(list, paths),
      newest: Math.max(...list.map((t) => t.id)),
    }))
    .sort((a, b) => b.newest - a.newest)
    .map(({ newest: _newest, ...group }) => group);
  return { current: sortQuestionThreads(current, paths), stale };
}

/** The panel header's count: the current threads. */
export function currentQuestionCount(
  threads: readonly QuestionThread[],
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
): number {
  return threads.filter((t) => isQuestionCurrent(t, session)).length;
}

/** The item's `<file name>:<line>`: the line is the range's end; the base
 * side reads `L12` (the head side is a bare number, like the file's lines). */
export function questionItemLabel(t: Pick<QuestionThread, 'path' | 'side' | 'line'>): string {
  const name = t.path.slice(t.path.lastIndexOf('/') + 1);
  return `${name}:${t.side === 'left' ? 'L' : ''}${t.line}`;
}

/** The first non-empty line of the thread's first question. */
export function questionPreview(t: Pick<QuestionThread, 'turns'>): string {
  const first = t.turns[0]?.question ?? '';
  return (first.split('\n').find((l) => l.trim().length > 0) ?? '').trim();
}

/** The item's right-end state: `Running` while a turn runs, `Failed` when the
 * last turn failed, else the number of turns (always plural, docs/design.md
 * §7 「件数の文言」: `1 turns`). */
export function questionStatusText(t: Pick<QuestionThread, 'turns'>, tr: T): string {
  if (runningTurn(t) !== null) return tr('common.running');
  if (questionFailed(t)) return tr('common.failed');
  return tr('sidebar.questions.turns', { n: t.turns.length });
}

/** Whether the item's state reads `Failed` (not running, and the last turn failed): the panel marks it. */
export function questionFailed(t: Pick<QuestionThread, 'turns'>): boolean {
  return runningTurn(t) === null && t.turns[t.turns.length - 1]?.status === 'failed';
}

// -- the editor ----------------------------------------------------------------

export { MODEL_CHOICES };

/** The server's cap on a question, in bytes after trimming
 * (`core::questions::MAX_QUESTION_BYTES`) — the same 8 KiB as Suggestions' custom prompt. */
export const QUESTION_MAX_BYTES = CUSTOM_PROMPT_MAX_BYTES;

/** UTF-8 byte length of the trimmed question. */
export const questionBytes = customPromptBytes;

/** Why Ask is disabled for this text, or `null` when it can be sent (an empty
 * text is just disabled, with no reason worth saying). */
export function askDisabledReason(text: string, t: T): string | null {
  if (questionBytes(text) > QUESTION_MAX_BYTES) return t('diff.question.tooLong', { n: QUESTION_MAX_BYTES / 1024 });
  return null;
}

// -- error text ----------------------------------------------------------------

/** Why an ask was not sent: the session (so the head the line numbers belong to) is not loaded yet.
 * `questionErrorMessage` words it. */
export class SessionNotLoadedError extends Error {
  constructor() {
    super('session is not loaded yet');
  }
}

export type QuestionAction = 'ask' | 'ask again' | 'cancel the question' | 'delete the thread';

const QUESTION_FAIL_KEY = {
  ask: 'diff.question.fail.ask',
  'ask again': 'diff.question.fail.askAgain',
  'cancel the question': 'diff.question.fail.cancel',
  'delete the thread': 'diff.question.fail.delete',
} as const satisfies Record<QuestionAction, Key>;

/**
 * How a failed Question request reads, by the error's `code` (docs/design.md
 * §41 "API"; `null` = not an error: the caller just re-reads). `action`
 * completes the fallback "Failed to <action>: <message>".
 */
export function questionErrorMessage(action: QuestionAction, err: unknown, t: T): string | null {
  if (err instanceof SessionNotLoadedError) return t('diff.question.sessionNotLoaded');
  const message = err instanceof Error ? err.message : t('common.requestFailed');
  if (err instanceof ApiError) return questionCodeMessage(err.code ?? null, err.status, message, action, t);
  return t(QUESTION_FAIL_KEY[action], { message });
}

/** {@link questionErrorMessage} for a `code` already in hand. */
export function questionCodeMessage(
  code: string | null,
  status: number | null,
  message: string,
  action: QuestionAction,
  t: T,
): string | null {
  switch (code) {
    case 'already_finished':
      return null;
    case 'head_moved':
      return t('diff.question.headMoved');
    case 'already_running':
      return t('diff.question.alreadyRunning');
    case 'stale':
      return t('diff.question.stale');
  }
  if (status === 404 && action === 'delete the thread') return null;
  return t(QUESTION_FAIL_KEY[action], { message });
}
