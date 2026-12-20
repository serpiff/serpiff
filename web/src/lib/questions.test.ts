import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { DiffRow, QuestionThread, QuestionTurn } from '../api/types';
import {
  askDisabledReason,
  canAskFile,
  effectiveDraftMode,
  isQuestionCurrent,
  isSendablePath,
  currentQuestionCount,
  partitionQuestions,
  questionItemLabel,
  questionPreview,
  questionStatusText,
  sortQuestionThreads,
  placeableQuestions,
  placeQuestions,
  QUESTION_MAX_BYTES,
  questionBytes,
  questionCodeMessage,
  questionErrorMessage,
  cardPlaceKey,
  cardTabAnchor,
  cardTabKey,
  resolveCardTab,
  shownCardTab,
  questionRangeLabel,
  questionThreadCopyText,
  questionThreadMemoText,
  questionTurnCopyText,
  questionRangeProblem,
  runningTurn,
} from './questions';
import { translator } from '../i18n';

const tEn = translator('en');

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const session = { head_sha: HEAD, merge_base_sha: BASE };

function turn(over: Partial<QuestionTurn> = {}): QuestionTurn {
  return {
    id: 1,
    question: 'Why?',
    answer: 'Because.',
    answer_html: '<p>Because.</p>',
    contains_link: false,
    model: 'opus',
    status: 'done',
    error: null,
    started_at: '2026-10-14T06:10:00Z',
    finished_at: '2026-10-14T06:10:05Z',
    ...over,
  };
}

let nextId = 1;
function thread(over: Partial<QuestionThread> = {}): QuestionThread {
  return {
    id: nextId++,
    path: 'a.go',
    side: 'right',
    line: 3,
    start_line: null,
    head_sha: HEAD,
    merge_base_sha: BASE,
    is_current: true,
    created_at: '2026-10-14T06:10:00Z',
    turns: [turn()],
    ...over,
  };
}

const ctx = (l: number, r: number): DiffRow => ({ left: { number: l, text: 'c' }, right: { number: r, text: 'c' }, kind: 'context' });
const add = (r: number): DiffRow => ({ left: null, right: { number: r, text: 'a' }, kind: 'added' });
const del = (l: number): DiffRow => ({ left: { number: l, text: 'd' }, right: null, kind: 'removed' });

describe('questionRangeLabel', () => {
  it('writes R12, R12-R14 and L7 as the prompt does', () => {
    expect(questionRangeLabel('right', 12, null)).toBe('R12');
    expect(questionRangeLabel('right', 14, 12)).toBe('R12-R14');
    expect(questionRangeLabel('left', 7, null)).toBe('L7');
    expect(questionRangeLabel('left', 9, 7)).toBe('L7-L9');
  });
});

describe('canAskFile / isSendablePath', () => {
  const file = { path: 'a.go', generated: false, too_large: false, image: null };

  it('accepts an ordinary file', () => {
    expect(canAskFile(file)).toBe(true);
  });

  it('refuses a generated, too large or image file (SVG included)', () => {
    expect(canAskFile({ ...file, generated: true })).toBe(false);
    expect(canAskFile({ ...file, too_large: true })).toBe(false);
    expect(canAskFile({ ...file, image: { base_bytes: null, head_bytes: 10, mime: 'image/svg+xml' } as never })).toBe(false);
  });

  it('refuses a path with a control character, "<" or a line separator', () => {
    expect(isSendablePath('dir/a b.go')).toBe(true);
    expect(isSendablePath('日本語/ファイル.md')).toBe(true);
    expect(isSendablePath('a\nb.go')).toBe(false);
    expect(isSendablePath('a\u0000b.go')).toBe(false);
    expect(isSendablePath('<script>.js')).toBe(false);
    expect(isSendablePath('a b.go')).toBe(false);
    expect(canAskFile({ ...file, path: 'a<b.go' })).toBe(false);
  });
});

describe('questionRangeProblem', () => {
  // Rows 0-5 are one hunk around the change at row 2; rows 6-13 are a gap;
  // rows 14-17 are a second hunk around the change at row 17.
  const rows: DiffRow[] = [
    ctx(1, 1),
    ctx(2, 2),
    add(3),
    ctx(3, 4),
    ctx(4, 5),
    ctx(5, 6),
    ...Array.from({ length: 8 }, (_, i) => ctx(6 + i, 7 + i)),
    ctx(14, 15),
    ctx(15, 16),
    ctx(16, 17),
    add(18),
  ];

  it('has nothing to say about a single line or an unknown diff', () => {
    expect(questionRangeProblem(rows, 'right', 3, null, tEn)).toBeNull();
    expect(questionRangeProblem(undefined, 'right', 18, 1, tEn)).toBeNull();
    expect(questionRangeProblem([], 'right', 18, 1, tEn)).toBeNull();
  });

  it('accepts a range within one hunk', () => {
    expect(questionRangeProblem(rows, 'right', 5, 2, tEn)).toBeNull();
  });

  it('refuses a range across two hunks', () => {
    expect(questionRangeProblem(rows, 'right', 18, 3, tEn)).toMatch(/cannot span separate hunks/);
  });

  it('refuses a range whose start is not a commentable line', () => {
    expect(questionRangeProblem(rows, 'right', 18, 9, tEn)).not.toBeNull();
  });

  it('takes a LEFT range from the left side numbers only', () => {
    const mixed: DiffRow[] = [ctx(1, 1), del(2), add(2), ctx(3, 3)];
    // LEFT 1 (context) is not commentable on the left; LEFT 2 is.
    expect(questionRangeProblem(mixed, 'left', 2, 1, tEn)).not.toBeNull();
    expect(questionRangeProblem([del(1), del(2), del(3)], 'left', 3, 1, tEn)).toBeNull();
  });
});

describe('isQuestionCurrent / placeableQuestions', () => {
  it('needs both the head and the merge base to match', () => {
    expect(isQuestionCurrent(thread(), session)).toBe(true);
    expect(isQuestionCurrent(thread({ head_sha: OLD }), session)).toBe(false);
    expect(isQuestionCurrent(thread({ merge_base_sha: OLD }), session)).toBe(false);
  });

  it('keeps only the current threads of the path', () => {
    const a = thread();
    const b = thread({ path: 'b.go' });
    const stale = thread({ head_sha: OLD });
    expect(placeableQuestions([a, b, stale], session, 'a.go')).toEqual([a]);
  });
});

describe('placeQuestions', () => {
  const rows = [ctx(1, 1), add(2), ctx(2, 3)];

  it('anchors a thread at the row of its end line, keeping the given order', () => {
    const a = thread({ line: 2 });
    const b = thread({ line: 2, start_line: 1 });
    const c = thread({ line: 3 });
    const placed = placeQuestions([a, b, c], rows);
    expect(placed.get(1)).toEqual([a, b]);
    expect(placed.get(2)).toEqual([c]);
  });

  it('resolves a base-side line by the left numbers', () => {
    const l = thread({ side: 'left', line: 2 });
    expect(placeQuestions([l], rows).get(2)).toEqual([l]);
  });

  it('leaves out a thread whose line is not in the rows', () => {
    expect(placeQuestions([thread({ line: 99 })], rows).size).toBe(0);
  });
});

describe('runningTurn', () => {
  it('finds the turn being answered', () => {
    const running = turn({ id: 2, status: 'running' });
    expect(runningTurn(thread({ turns: [turn(), running] }))).toBe(running);
    expect(runningTurn(thread())).toBeNull();
  });
});

describe('effectiveDraftMode', () => {
  it('is the comment editor without modes', () => {
    expect(effectiveDraftMode(undefined, 'question')).toBe('comment');
  });

  it("follows the draft's own mode when both tabs are there", () => {
    expect(effectiveDraftMode({ comment: true, question: true }, 'question')).toBe('question');
    expect(effectiveDraftMode({ comment: true, question: true }, 'comment')).toBe('comment');
  });

  it('is a comment without the Question tab', () => {
    expect(effectiveDraftMode({ comment: true, question: false }, 'question')).toBe('comment');
  });

  it('does not turn a stored comment draft into a question where only Question is offered', () => {
    expect(effectiveDraftMode({ comment: false, question: true }, 'comment')).toBe('comment');
    expect(effectiveDraftMode({ comment: false, question: true }, 'question')).toBe('question');
  });
});

describe('askDisabledReason', () => {
  it('has no reason for an ordinary or empty question', () => {
    expect(askDisabledReason('Why?', tEn)).toBeNull();
    expect(askDisabledReason('   ', tEn)).toBeNull();
  });

  it('counts bytes, trimmed', () => {
    expect(questionBytes('  あ  ')).toBe(3);
    expect(askDisabledReason('x'.repeat(QUESTION_MAX_BYTES), tEn)).toBeNull();
    expect(askDisabledReason('x'.repeat(QUESTION_MAX_BYTES + 1), tEn)).toMatch(/over 8 KiB/);
  });
});

describe('questionErrorMessage', () => {
  const err = (status: number, message: string, code?: string) =>
    new ApiError(status, message, undefined, undefined, undefined, undefined, code);

  it('says the diff moved on head_moved', () => {
    expect(questionErrorMessage('ask', err(409, 'x', 'head_moved'), tEn)).toMatch(/moved to a newer commit/);
  });

  it('says to wait on already_running', () => {
    expect(questionErrorMessage('ask', err(409, 'x', 'already_running'), tEn)).toMatch(/already being answered/);
  });

  it('says a stale thread cannot be continued', () => {
    expect(questionErrorMessage('ask again', err(409, 'x', 'stale'), tEn)).toMatch(/older commit and cannot be continued/);
  });

  it('is not an error when the turn had already finished (re-read only)', () => {
    expect(questionErrorMessage('cancel the question', err(409, 'x', 'already_finished'), tEn)).toBeNull();
  });

  it('treats an already deleted thread as done', () => {
    expect(questionErrorMessage('delete the thread', err(404, 'no such question thread'), tEn)).toBeNull();
  });

  it('falls back to "Failed to <action>: <message>"', () => {
    expect(questionErrorMessage('ask', err(400, 'question is required'), tEn)).toBe('Failed to ask: question is required');
    expect(questionErrorMessage('ask', new Error('boom'), tEn)).toBe('Failed to ask: boom');
    expect(questionCodeMessage(null, 500, 'x', 'delete the thread', tEn)).toBe('Failed to delete the thread: x');
  });
});

describe('sortQuestionThreads', () => {
  it('orders by the diff file order, then line, then the base side first, then id', () => {
    const a1 = thread({ path: 'a.go', line: 30 });
    const a2 = thread({ path: 'a.go', line: 4, side: 'right' });
    const a3 = thread({ path: 'a.go', line: 4, side: 'left' });
    const b1 = thread({ path: 'b.go', line: 1 });
    const out = sortQuestionThreads([a1, b1, a2, a3], ['b.go', 'a.go']);
    expect(out.map((t) => t.id)).toEqual([b1.id, a3.id, a2.id, a1.id]);
  });

  it('puts a path the file list lacks after the rest, by path', () => {
    const z = thread({ path: 'z.go' });
    const y = thread({ path: 'y.go' });
    const a = thread({ path: 'a.go' });
    expect(sortQuestionThreads([z, y, a], ['a.go']).map((t) => t.path)).toEqual(['a.go', 'y.go', 'z.go']);
  });

  it('does not change its input', () => {
    const list = [thread({ line: 9 }), thread({ line: 2 })];
    const before = list.map((t) => t.id);
    sortQuestionThreads(list, []);
    expect(list.map((t) => t.id)).toEqual(before);
  });
});

describe('partitionQuestions', () => {
  it('splits by the session as the web has it, not by is_current', () => {
    const cur = thread({ is_current: false });
    const old = thread({ head_sha: OLD, is_current: true });
    const baseMoved = thread({ merge_base_sha: OLD });
    const out = partitionQuestions([cur, old, baseMoved], session, []);
    expect(out.current.map((t) => t.id)).toEqual([cur.id]);
    expect(out.stale.flatMap((g) => g.threads.map((t) => t.id)).sort()).toEqual([old.id, baseMoved.id].sort());
  });

  it('groups by head_sha and merge_base_sha; a moved base with the same head is baseMoved', () => {
    const moved = thread({ merge_base_sha: OLD });
    const movedAgain = thread({ merge_base_sha: OLD, path: 'b.go' });
    const otherHead = thread({ head_sha: OLD });
    const otherBoth = thread({ head_sha: OLD, merge_base_sha: OLD });
    const out = partitionQuestions([moved, otherHead, movedAgain, otherBoth], session, ['a.go', 'b.go']);
    expect(out.stale.map((g) => [g.headSha, g.mergeBaseSha, g.baseMoved])).toEqual([
      [OLD, OLD, false],
      [OLD, BASE, false],
      [HEAD, OLD, true],
    ]);
    expect(out.stale[2]!.threads.map((t) => t.id)).toEqual([moved.id, movedAgain.id]);
  });

  it('groups the rest by head_sha, the group with the newest thread first', () => {
    const OLDER = 'd'.repeat(40);
    const x = thread({ head_sha: OLDER });
    const y = thread({ head_sha: OLD, path: 'b.go' });
    const z = thread({ head_sha: OLDER });
    const w = thread({ head_sha: OLD, path: 'a.go' });
    const out = partitionQuestions([x, y, z, w], session, ['a.go', 'b.go']);
    expect(out.stale.map((g) => g.headSha)).toEqual([OLD, OLDER]);
    expect(out.stale[0]!.threads.map((t) => t.id)).toEqual([w.id, y.id]);
  });

  it('counts the current threads', () => {
    expect(currentQuestionCount([thread(), thread({ head_sha: OLD }), thread()], session)).toBe(2);
  });
});

describe('question item text', () => {
  it('labels with the file name and the end line, L for the base side', () => {
    expect(questionItemLabel({ path: 'src/deep/a.go', side: 'right', line: 12 })).toBe('a.go:12');
    expect(questionItemLabel({ path: 'a.go', side: 'left', line: 7 })).toBe('a.go:L7');
  });

  it('previews the first non-empty line of the first question', () => {
    expect(questionPreview({ turns: [turn({ question: '\n  Why this?\nmore' }), turn({ question: 'second' })] })).toBe('Why this?');
    expect(questionPreview({ turns: [] })).toBe('');
  });

  it('reads Running, Failed or the turn count (always plural)', () => {
    expect(questionStatusText({ turns: [turn()] }, tEn)).toBe('1 turns');
    expect(questionStatusText({ turns: [turn(), turn()] }, tEn)).toBe('2 turns');
    expect(questionStatusText({ turns: [turn(), turn({ status: 'running' })] }, tEn)).toBe('Running');
    expect(questionStatusText({ turns: [turn(), turn({ status: 'failed' })] }, tEn)).toBe('Failed');
    expect(questionStatusText({ turns: [turn({ status: 'failed' }), turn()] }, tEn)).toBe('2 turns');
    expect(questionStatusText({ turns: [turn({ status: 'canceled' })] }, tEn)).toBe('1 turns');
  });
});

describe('copy text', () => {
  const done = (question: string, answer: string) => ({ question, answer, status: 'done' }) as QuestionTurn;

  it('writes a turn as Q, a blank line and A', () => {
    expect(questionTurnCopyText(done('Why?', 'Because.\n\n- x'))).toBe('Q: Why?\n\nA: Because.\n\n- x');
  });

  it('writes a thread as path and range, then the done turns', () => {
    const turns = [
      done('One?', 'Yes.'),
      { question: 'Two?', answer: null, status: 'failed' } as QuestionTurn,
      { question: 'Three?', answer: null, status: 'running' } as QuestionTurn,
      done('Four?', 'No.'),
    ];
    expect(questionThreadCopyText({ path: 'a/b.go', side: 'right', line: 14, start_line: 12, turns })).toBe(
      'a/b.go R12-R14\n\nQ: One?\n\nA: Yes.\n\nQ: Four?\n\nA: No.',
    );
    expect(questionThreadCopyText({ path: 'a.go', side: 'left', line: 7, start_line: null, turns: [] })).toBe('a.go L7');
  });
});

describe('questionThreadMemoText', () => {
  const done = (q: string, a: string) => ({ status: 'done', question: q, answer: a }) as never;
  it('is a [memo] line and the done turns as Q / A, without the position line', () => {
    const turns = [done('One?', 'Yes.'), { status: 'failed', question: 'Two?', answer: null } as never, done('Three?', 'No.')];
    expect(questionThreadMemoText({ turns })).toBe('[memo]\nQ: One?\n\nA: Yes.\n\nQ: Three?\n\nA: No.');
  });
});

describe('cardTabKey', () => {
  it('names a place by path, side and line', () => {
    expect(cardTabKey('a/b.go', 'right', 12)).toBe('a/b.go\x00right\x0012');
    expect(cardTabKey('a/b.go', 'left', 12)).not.toBe(cardTabKey('a/b.go', 'right', 12));
  });
});

describe('resolveCardTab', () => {
  it('defaults to Comments, or to Questions where only questions are', () => {
    expect(resolveCardTab({}, ['k'])).toBe('comment');
    expect(resolveCardTab({}, ['k'], { comment: 1, question: 1 })).toBe('comment');
    expect(resolveCardTab({}, ['k'], { comment: 0, question: 2 })).toBe('question');
    expect(resolveCardTab({}, ['k'], { comment: 2, question: 0 })).toBe('comment');
  });

  it('lets a stored choice win over the counts, the latest of the keys', () => {
    expect(resolveCardTab({ k: { tab: 'comment', seq: 1 } }, ['k'], { comment: 0, question: 2 })).toBe('comment');
    expect(resolveCardTab({ a: { tab: 'comment', seq: 1 }, b: { tab: 'question', seq: 2 } }, ['a', 'b'])).toBe('question');
  });
});

describe('cardTabAnchor', () => {
  it('takes the first comment thread with a line, then the first question', () => {
    const t = (line: number | null, start_line: number | null) => ({ side: 'right' as const, line, start_line });
    expect(cardTabAnchor([t(null, null), t(5, 3), t(6, null)], [{ side: 'left', line: 9, start_line: null }])).toEqual({
      side: 'right',
      line: 5,
      startLine: 3,
    });
    expect(cardTabAnchor([], [{ side: 'left', line: 9, start_line: 7 }])).toEqual({ side: 'left', line: 9, startLine: 7 });
    expect(cardTabAnchor([], [])).toBeNull();
  });
});

describe('shownCardTab', () => {
  it('shows the chosen side unless it has no threads and no draft of its mode is open there', () => {
    expect(shownCardTab('question', { comment: 1, question: 2 }, null)).toBe('question');
    // The last question was deleted (or the last comment): the side with threads is shown, whatever the store holds.
    expect(shownCardTab('question', { comment: 1, question: 0 }, null)).toBe('comment');
    expect(shownCardTab('comment', { comment: 0, question: 1 }, 'question')).toBe('question');
    expect(shownCardTab('comment', { comment: 0, question: 1 }, null)).toBe('question');
    // An open draft of the chosen empty side keeps it shown, so its editor is not hidden.
    expect(shownCardTab('question', { comment: 1, question: 0 }, 'question')).toBe('question');
    expect(shownCardTab('question', { comment: 1, question: 0 }, 'comment')).toBe('comment');
  });
});

describe('resolveCardTab: a place that holds an editor follows only its own choices (docs/design.md §10)', () => {
  const tabs = (tab: 'comment' | 'question', place?: string) => ({ k: { tab, seq: 1, ...(place !== undefined ? { place } : {}) } });

  it('a place with no editor follows the latest choice wherever it was made', () => {
    expect(resolveCardTab(tabs('question', 'card A'), ['k'], undefined, { place: undefined, editorTab: null })).toBe('question');
    expect(resolveCardTab(tabs('question'), ['k'], undefined, { place: 'card A', editorTab: null })).toBe('question');
    expect(resolveCardTab(tabs('question'), ['k'])).toBe('question');
  });

  it('the diff with an editor ignores the card\'s choice and shows its editor\'s tab; its own and a landing\'s count', () => {
    expect(resolveCardTab(tabs('question', 'card A'), ['k'], undefined, { place: undefined, editorTab: 'comment' })).toBe('comment');
    expect(resolveCardTab(tabs('question'), ['k'], undefined, { place: undefined, editorTab: 'comment' })).toBe('question');
  });

  it('a card with an editor ignores the diff\'s choice (a landing, a send, a tab) and another card\'s, not its own', () => {
    expect(resolveCardTab(tabs('question'), ['k'], undefined, { place: 'card A', editorTab: 'comment' })).toBe('comment');
    expect(resolveCardTab(tabs('question', 'card B'), ['k'], undefined, { place: 'card A', editorTab: 'comment' })).toBe('comment');
    expect(resolveCardTab(tabs('question', 'card A'), ['k'], undefined, { place: 'card A', editorTab: 'comment' })).toBe('question');
  });

  it('nothing chosen: the default, editor or not', () => {
    expect(resolveCardTab({}, ['k'], { comment: 0, question: 2 }, { place: 'card A', editorTab: 'comment' })).toBe('question');
  });

  it('cardPlaceKey names a card by its identity, and the main diff by nothing', () => {
    expect(cardPlaceKey(undefined)).toBeUndefined();
    expect(cardPlaceKey({ hostPath: 'a.ts', originRow: 1, depth: 0, cardId: 'x' })).not.toBe(cardPlaceKey({ hostPath: 'a.ts', originRow: 1, depth: 1, cardId: 'x' }));
  });
});
