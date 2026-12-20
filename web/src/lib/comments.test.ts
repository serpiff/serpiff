import { describe, expect, it } from 'vitest';

import type { DeclEntry, DiffRow, FileThread, LineThread, RowKind, ThreadComment } from '../api/types';
import {
  activeSinceViewedKeys,
  commentableRows,
  describePendingPosition,
  describeThreadPosition,
  isRowFoldedOrHidden,
  isRowGoneForReleasedDraft,
  lineRowIndex,
  pendingOf,
  placeThreads,
} from './comments';
import type { FoldOverride } from './decls';
import { computeDisplayItems, insertComments } from './hunks';
import { translator } from '../i18n';

const tEn = translator('en');

/** `'.'` = context, `'a'` = added, `'r'` = removed, `'m'` = modified,
 * `'w'` = whitespace — line numbers run 1..n on whichever side(s) the kind
 * has (same convention as `hunks.test.ts`'s `rows()`, extended with
 * removed/modified/whitespace so `commentableRows` has something to
 * distinguish). */
function rows(spec: string): DiffRow[] {
  const kinds: Record<string, RowKind> = { '.': 'context', a: 'added', r: 'removed', m: 'modified', w: 'whitespace' };
  return [...spec].map((c, i) => {
    const kind = kinds[c];
    const n = i + 1;
    return {
      left: kind === 'added' ? null : { number: n, text: '' },
      right: kind === 'removed' ? null : { number: n, text: '' },
      kind,
    };
  });
}

function threadComment(overrides: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id: 'PRRC_1',
    author: { login: 'noi', avatar_url: '', bot: false },
    created_at: '2026-09-21T00:00:00Z',
    body: 'hi',
    body_rendered: { segments: [{ type: 'html', html: '<p>hi</p>' }] },
    pending: false,
    published_at: null,
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: false,
    ...overrides,
  };
}

function thread(overrides: Partial<LineThread> = {}): LineThread {
  return {
    id: 'PRRT_1',
    path: 'a.go',
    subject: 'line',
    side: 'right',
    line: 5,
    start_line: null,
    original_line: 5,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [threadComment()],
    ...overrides,
  };
}

function fileThread(overrides: Partial<FileThread> = {}): FileThread {
  return {
    id: 'PRRT_F',
    path: 'a.go',
    subject: 'file',
    side: null,
    line: null,
    start_line: null,
    original_line: null,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [threadComment()],
    ...overrides,
  };
}

describe('file threads (Issue #801)', () => {
  it('placeThreads sends them to the file list, never to a row, the tail or Outdated', () => {
    const line = thread({ id: 'L', line: 2 });
    const file = fileThread({ id: 'F' });
    const placed = placeThreads([file, line], rows('...'), true);
    expect(placed.file.map((t) => t.id)).toEqual(['F']);
    expect([...placed.inline.values()].flat().map((t) => t.id)).toEqual(['L']);
    expect(placed.tail).toEqual([]);
    expect(placed.outdated).toEqual([]);
  });

  it('keeps an outdated (even purely published) file thread in the file list, with the head mismatching too', () => {
    const file = fileThread({ id: 'F', outdated: true, comments: [threadComment({ pending: false })] });
    const placed = placeThreads([file], rows('...'), false);
    expect(placed.file.map((t) => t.id)).toEqual(['F']);
    expect(placed.outdated).toEqual([]);
    expect(placed.tail).toEqual([]);
  });

  it('labels a file thread and its pending comment "File", whatever the head or outdated says', () => {
    const f = fileThread({ outdated: true });
    expect(describeThreadPosition(f, true, tEn)).toBe('File');
    expect(describeThreadPosition(f, false, tEn)).toBe('File');
    const pending = pendingOf([fileThread({ comments: [threadComment({ pending: true })] })])[0]!;
    expect(describePendingPosition(pending, true, tEn)).toBe('File');
  });
});

describe('commentableRows', () => {
  it('context rows are RIGHT-only', () => {
    const r = commentableRows(rows('.a.'));
    // Row 0 (context) is within CONTEXT of the added row -> commentable, RIGHT only.
    expect(r.get(0)).toEqual({ left: false, right: true });
  });

  it('a removed row is LEFT-only (no right line to comment on)', () => {
    const r = commentableRows(rows('.r.'));
    expect(r.get(1)).toEqual({ left: true, right: false });
  });

  it('a modified row accepts both sides', () => {
    const r = commentableRows(rows('.m.'));
    expect(r.get(1)).toEqual({ left: true, right: true });
  });

  it('a whitespace row accepts both sides, same as modified (Issue #162)', () => {
    const r = commentableRows(rows('.w.'));
    expect(r.get(1)).toEqual({ left: true, right: true });
  });

  it('a whitespace row is a ±3 origin, same as any other non-context row', () => {
    const spec = '.'.repeat(10) + 'w' + '.'.repeat(10);
    const r = commentableRows(rows(spec));
    expect(r.has(0)).toBe(false); // far above
    expect(r.has(9)).toBe(true); // 3 rows above the whitespace row (index 10)
    expect(r.has(13)).toBe(true); // 3 rows below
    expect(r.has(14)).toBe(false); // far below
  });

  it('a context row far from any change is not commentable at all', () => {
    // CONTEXT=3, so a run of 10 context rows around one change only keeps
    // the nearest 3 on each side commentable.
    const spec = '.'.repeat(10) + 'a' + '.'.repeat(10);
    const r = commentableRows(rows(spec));
    expect(r.has(0)).toBe(false); // far above
    expect(r.has(9)).toBe(true); // 3 rows above the change (index 10)
    expect(r.has(13)).toBe(true); // 3 rows below
    expect(r.has(14)).toBe(false); // far below
  });

  it('a split context pair (#1498) is no origin of the range but stays commentable near a change', () => {
    const base = (n: number): DiffRow => ({
      left: { number: n, text: 'c' },
      right: { number: n, text: 'c' },
      kind: 'context',
    });
    const moved: DiffRow[] = [
      { left: { number: 11, text: 'm' }, right: null, kind: 'removed', split_context: true },
      { left: null, right: { number: 11, text: 'm' }, kind: 'added', split_context: true },
    ];
    const tail = Array.from({ length: 10 }, (_, i) => base(12 + i));
    const head = Array.from({ length: 10 }, (_, i) => base(1 + i));
    // Only the split pair: nothing is a change, nothing is commentable.
    expect(commentableRows([...head, ...moved, ...tail]).size).toBe(0);
    // With a real change after it, the range starts from that change only.
    const added: DiffRow = { left: null, right: { number: 12, text: 'a' }, kind: 'added' };
    const r = commentableRows([...head, ...moved, added, ...tail]);
    expect([...r.keys()]).toEqual([9, 10, 11, 12, 13, 14, 15]);
    expect(r.get(10)).toEqual({ left: true, right: false });
  });

  it('a change on the very FIRST row clamps the window at the file start', () => {
    // No row -1..-3 to include; the change row itself plus the 3 after it
    // are commentable, and nothing errors on the out-of-range clamp.
    const r = commentableRows(rows('a....'));
    expect(r.has(0)).toBe(true);
    expect(r.has(3)).toBe(true); // 3 rows after the change
    expect(r.has(4)).toBe(false); // 4th row after — out of CONTEXT range
  });

  it('is a STRICT SUBSET of what hunks.ts leaves un-gapped: a short all-context file has nothing commentable', () => {
    // `computeDisplayItems` shows a run of <= CONTEXT*2 (6) context rows
    // as plain rows rather than folding it (not worth a gap for so
    // little) — but that's a DIFFERENT rule from "is this row within
    // CONTEXT of an actual change", which is all `commentableRows` checks.
    // A short file with NO change at all is the clearest case: every row
    // renders as plain content, yet none of them is commentable.
    const allContext = rows('.....'); // 5 rows, <= CONTEXT*2, no change anywhere
    expect(computeDisplayItems(allContext)).toEqual(
      Array.from({ length: 5 }, (_, i) => ({ type: 'row', index: i })),
    );
    expect(commentableRows(allContext).size).toBe(0);
  });

  it('a change on the very LAST row clamps the window at the file end', () => {
    const spec = '....a'; // 4 context rows, then the change at index 4 (last)
    const r = commentableRows(rows(spec));
    expect(r.has(4)).toBe(true); // the change row itself
    expect(r.has(1)).toBe(true); // 3 rows before it
    expect(r.has(0)).toBe(false); // 4th row before — out of range
    // Nothing beyond the last row exists to (incorrectly) mark commentable.
    expect(r.size).toBe(4);
  });
});

describe('lineRowIndex', () => {
  it('finds a row by its right-side line number', () => {
    expect(lineRowIndex(rows('.a.'), 'right', 2)).toBe(1);
  });

  it('finds a row by its left-side line number', () => {
    expect(lineRowIndex(rows('.r.'), 'left', 2)).toBe(1);
  });

  it('returns null when nothing matches', () => {
    expect(lineRowIndex(rows('.a.'), 'right', 99)).toBeNull();
    // An added row has no LEFT line at all.
    expect(lineRowIndex(rows('.a.'), 'left', 2)).toBeNull();
  });

  it('uses the SIDE-SPECIFIC line number once left/right numbering diverges', () => {
    // row0 context  left=1 right=1
    // row1 added    left=-  right=2   (an insertion shifts RIGHT ahead of LEFT)
    // row2 context  left=2 right=3
    // row3 removed  left=3 right=-
    // row4 context  left=4 right=4    (LEFT catches back up)
    const diverging: DiffRow[] = [
      { left: { number: 1, text: '' }, right: { number: 1, text: '' }, kind: 'context' },
      { left: null, right: { number: 2, text: '' }, kind: 'added' },
      { left: { number: 2, text: '' }, right: { number: 3, text: '' }, kind: 'context' },
      { left: { number: 3, text: '' }, right: null, kind: 'removed' },
      { left: { number: 4, text: '' }, right: { number: 4, text: '' }, kind: 'context' },
    ];
    // RIGHT line 3 is row2 (the context row); LEFT line 3 is a DIFFERENT
    // row (row3, the removed one) — a lookup must not conflate the two
    // just because they share a line number.
    expect(lineRowIndex(diverging, 'right', 3)).toBe(2);
    expect(lineRowIndex(diverging, 'left', 3)).toBe(3);
    // Once the two sides re-converge at row4, both numbering schemes
    // agree again.
    expect(lineRowIndex(diverging, 'right', 4)).toBe(4);
    expect(lineRowIndex(diverging, 'left', 4)).toBe(4);
  });
});

describe('placeThreads', () => {
  it('places a plain thread inline at its row', () => {
    const { inline, tail } = placeThreads([thread({ line: 2, side: 'right' })], rows('.a.'), true);
    expect(inline.get(1)).toHaveLength(1);
    expect(tail).toHaveLength(0);
  });

  it('sends a purely-published outdated thread to `outdated`, not inline or the tail', () => {
    const { inline, tail, outdated } = placeThreads([thread({ outdated: true, line: null })], rows('.a.'), true);
    expect(inline.size).toBe(0);
    expect(tail).toHaveLength(0);
    expect(outdated).toHaveLength(1);
  });

  it('keeps an outdated thread with the viewer\'s own pending comment in the tail', () => {
    const t = thread({ outdated: true, line: null, comments: [threadComment(), threadComment({ id: 'PRRC_2', pending: true, mine: true })] });
    const { inline, tail, outdated } = placeThreads([t], rows('.a.'), true);
    expect(inline.size).toBe(0);
    expect(tail).toEqual([t]);
    expect(outdated).toHaveLength(0);
  });

  it('puts a resolved outdated thread in `outdated` and leaves non-outdated threads inline', () => {
    const o = thread({ id: 'o', outdated: true, resolved: true, resolved_by: 'noi', line: 2 });
    const live = thread({ id: 'l', line: 2, side: 'right' });
    const { inline, tail, outdated } = placeThreads([o, live], rows('.a.'), true);
    expect(outdated.map((t) => t.id)).toEqual(['o']);
    expect(inline.get(1)?.map((t) => t.id)).toEqual(['l']);
    expect(tail).toHaveLength(0);
  });

  it('puts a published outdated thread in `outdated` even when the head does not match', () => {
    const { tail, outdated } = placeThreads([thread({ outdated: true, line: null })], rows('.a.'), false);
    expect(tail).toHaveLength(0);
    expect(outdated).toHaveLength(1);
  });

  it('sends every thread to the tail when the head does not match', () => {
    const { inline, tail } = placeThreads([thread({ line: 2, side: 'right' })], rows('.a.'), false);
    expect(inline.size).toBe(0);
    expect(tail).toHaveLength(1);
  });

  it('sends a thread whose line is not in this file to the tail defensively', () => {
    const { inline, tail } = placeThreads([thread({ line: 999, side: 'right' })], rows('.a.'), true);
    expect(inline.size).toBe(0);
    expect(tail).toHaveLength(1);
  });

  it('stacks multiple threads on the same row, in input order', () => {
    const t1 = thread({ id: 't1', line: 2, side: 'right' });
    const t2 = thread({ id: 't2', line: 2, side: 'right' });
    const { inline } = placeThreads([t1, t2], rows('.a.'), true);
    expect(inline.get(1)?.map((t) => t.id)).toEqual(['t1', 't2']);
  });

  it('keeps LEFT and RIGHT threads on the same row separate entries in the same array', () => {
    const left = thread({ id: 'l', line: 2, side: 'left' });
    const right = thread({ id: 'r', line: 2, side: 'right' });
    const { inline } = placeThreads([left, right], rows('.m.'), true);
    expect(inline.get(1)?.map((t) => t.id).sort()).toEqual(['l', 'r']);
  });

  it('places a LEFT and a RIGHT thread on the SAME line number but DIFFERENT rows once numbering diverges', () => {
    const diverging: DiffRow[] = [
      { left: { number: 1, text: '' }, right: { number: 1, text: '' }, kind: 'context' },
      { left: null, right: { number: 2, text: '' }, kind: 'added' },
      { left: { number: 2, text: '' }, right: { number: 3, text: '' }, kind: 'context' },
      { left: { number: 3, text: '' }, right: null, kind: 'removed' },
    ];
    const onRight3 = thread({ id: 'right3', side: 'right', line: 3 });
    const onLeft3 = thread({ id: 'left3', side: 'left', line: 3 });
    const { inline, tail } = placeThreads([onRight3, onLeft3], diverging, true);
    expect(tail).toHaveLength(0);
    expect(inline.get(2)?.map((t) => t.id)).toEqual(['right3']);
    expect(inline.get(3)?.map((t) => t.id)).toEqual(['left3']);
  });
});

describe('production path: a thread keeps its row out of a hunk gap', () => {
  it('placeThreads -> computeDisplayItems({ pinned }) -> insertComments renders a thread that would otherwise be gapped', () => {
    // 20 all-context rows — with nothing pinned, `computeDisplayItems`
    // folds the whole thing into one gap (see `hunks.test.ts`'s own
    // identical case). A thread can still exist on one of these rows
    // (e.g. the change that originally justified it was since reverted
    // elsewhere), and `SplitDiff.tsx`/`FileDiffSection.tsx` pin its row
    // out of the gap so the card stays visible — this test exercises that
    // exact production pipeline, not a synthetic stand-in for it.
    const allContext = rows('.'.repeat(20));
    const onRow10 = thread({ line: 11, side: 'right' }); // row index 10 -> right.number 11
    const { inline } = placeThreads([onRow10], allContext, true);
    const rowIndex = [...inline.keys()][0];
    expect(rowIndex).toBe(10);

    const withoutPin = computeDisplayItems(allContext);
    expect(withoutPin).toEqual([{ type: 'gap', start: 0, end: 20 }]); // confirms it WOULD be gapped

    const items = computeDisplayItems(allContext, { pinned: [rowIndex] });
    const withThreads = insertComments(items, inline, null);
    const commentPos = withThreads.findIndex((it) => it.type === 'comments');
    expect(commentPos).toBeGreaterThan(-1);
    // The thread sits immediately after its own (pinned, still-visible) row.
    expect(withThreads[commentPos - 1]).toEqual({ type: 'row', index: 10 });
    expect(withThreads[commentPos]).toMatchObject({ type: 'comments', index: 10, right: [onRow10] });
  });
});

describe('pendingOf', () => {
  it('flattens only the pending comments, with their thread position attached', () => {
    const t = thread({
      id: 't1',
      path: 'a.go',
      side: 'right',
      line: 12,
      start_line: null,
      original_line: 12,
      comments: [
        threadComment({ id: 'c1', pending: false, body: 'published' }),
        threadComment({ id: 'c2', pending: true, body: 'pending reply' }),
      ],
    });
    const pending = pendingOf([t]);
    expect(pending).toEqual([
      {
        id: 'c2',
        threadId: 't1',
        path: 'a.go',
        side: 'right',
        line: 12,
        start_line: null,
        original_line: 12,
        outdated: false,
        subject: 'line',
        body: 'pending reply',
      },
    ]);
  });

  it('gives a file comment no position (Issue #801)', () => {
    const t = fileThread({ id: 'f1', comments: [threadComment({ id: 'c1', pending: true, body: 'about the file' })] });
    expect(pendingOf([t])).toEqual([
      {
        id: 'c1',
        threadId: 'f1',
        path: 'a.go',
        subject: 'file',
        side: null,
        line: null,
        start_line: null,
        original_line: null,
        outdated: false,
        body: 'about the file',
      },
    ]);
  });

  it('counts every pending comment across every thread, replies included', () => {
    const t1 = thread({ id: 't1', comments: [threadComment({ id: 'a', pending: true })] });
    const t2 = thread({
      id: 't2',
      comments: [
        threadComment({ id: 'b', pending: false }),
        threadComment({ id: 'c', pending: true }),
        threadComment({ id: 'd', pending: true }),
      ],
    });
    expect(pendingOf([t1, t2])).toHaveLength(3);
  });

  it('is empty when no thread has a pending comment', () => {
    expect(pendingOf([thread({ comments: [threadComment({ pending: false })] })])).toEqual([]);
  });
});

describe('describeThreadPosition', () => {
  it('a plain RIGHT inline thread', () => {
    expect(describeThreadPosition(thread({ side: 'right', line: 7 }), true, tEn)).toBe('L7');
  });

  it('a plain LEFT inline thread gets the (base) suffix', () => {
    expect(describeThreadPosition(thread({ side: 'left', line: 11 }), true, tEn)).toBe('L11 (base)');
  });

  it('a multi-line inline thread shows a range', () => {
    expect(describeThreadPosition(thread({ side: 'right', line: 25, start_line: 24 }), true, tEn)).toBe('L24–25');
  });

  it('a multi-line LEFT thread keeps the (base) suffix on the range', () => {
    expect(describeThreadPosition(thread({ side: 'left', line: 25, start_line: 24 }), true, tEn)).toBe('L24–25 (base)');
  });

  it('an outdated thread shows "was L<original_line>"', () => {
    expect(
      describeThreadPosition(thread({ outdated: true, side: 'right', line: null, original_line: 9 }), true, tEn),
    ).toBe('was L9');
  });

  it('an outdated LEFT thread keeps its (base) suffix', () => {
    expect(
      describeThreadPosition(thread({ outdated: true, side: 'left', line: 9, original_line: 9 }), true, tEn),
    ).toBe('was L9 (base)');
  });

  it('unplaced (head mismatch) RIGHT thread says "at the new head"', () => {
    expect(describeThreadPosition(thread({ side: 'right', line: 7, original_line: 7 }), false, tEn)).toBe(
      'L7 at the new head',
    );
  });

  it('unplaced (head mismatch) LEFT thread has no "at the new head" qualifier', () => {
    expect(describeThreadPosition(thread({ side: 'left', line: 11, original_line: 11 }), false, tEn)).toBe(
      'L11 (base)',
    );
  });

  it('unplaced (head mismatch) multi-line RIGHT thread keeps its range: "L24–25 at the new head"', () => {
    expect(
      describeThreadPosition(thread({ side: 'right', line: 25, start_line: 24, original_line: 24 }), false, tEn),
    ).toBe('L24–25 at the new head');
  });

  it('unplaced LEFT thread falls back to original_line when line is somehow null', () => {
    // LEFT never actually goes null in practice (only an outdated RIGHT
    // does — see `Thread.line`'s own doc) — this exercises the defensive
    // `line ?? original_line` fallback directly rather than relying on
    // that invariant holding.
    expect(describeThreadPosition({ ...thread({ side: 'left' }), line: null, original_line: 11 }, false, tEn)).toBe(
      'L11 (base)',
    );
  });
});

describe('describePendingPosition', () => {
  it('reads the same as describeThreadPosition, for a pendingOf() entry', () => {
    const t = thread({
      side: 'right',
      line: 25,
      start_line: 24,
      comments: [threadComment({ id: 'c1', pending: true })],
    });
    const [pending] = pendingOf([t]);
    expect(describePendingPosition(pending, true, tEn)).toBe('L24–25');
  });
});

describe('a draft handed back from a peek card: rows that are not drawn (docs/design.md §10)', () => {
  const unitOf = (key: string, start: number, end: number, over: Partial<DeclEntry> = {}): DeclEntry => ({
    key,
    kind: 'func',
    name: key,
    status: 'modified',
    segments: [{ start, end }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
    ...over,
  });
  const decls = [unitOf('func:a', 0, 4), unitOf('func:b', 4, 8, { viewed: true, since_viewed: true })];
  const none = new Set<string>();

  it('is the plain predicate when nothing of the reviewer\'s own is in play', () => {
    expect(isRowGoneForReleasedDraft(decls, false, undefined, none, 1, 'right')).toBe(false);
    expect(isRowGoneForReleasedDraft(decls, true, undefined, none, 5, 'right')).toBe(true);
    expect(isRowGoneForReleasedDraft(null, true, undefined, none, 1, 'right')).toBe(false);
  });

  it('reads a temporary fold the reviewer made (an override), which the plain predicate does not', () => {
    const folds = new Map<string, FoldOverride>([['func:a', { folded: true, against: false }]]);
    expect(isRowFoldedOrHidden(decls, false, 1)).toBe(false);
    expect(isRowGoneForReleasedDraft(decls, false, folds, none, 1, 'right')).toBe(true);
    expect(isRowGoneForReleasedDraft(decls, false, folds, none, 5, 'right')).toBe(false);
    // An override that expands a unit the server folded.
    const opened = [unitOf('func:a', 0, 4, { collapsed: true })];
    expect(isRowGoneForReleasedDraft(opened, false, new Map([['func:a', { folded: false, against: true }]]), none, 1, 'right')).toBe(false);
  });

  it('a "from viewed" unit draws no base-side line, and its head side stays', () => {
    const active = new Set(['func:b']);
    expect(isRowGoneForReleasedDraft(decls, false, undefined, active, 5, 'left')).toBe(true);
    expect(isRowGoneForReleasedDraft(decls, false, undefined, active, 5, 'right')).toBe(false);
    expect(isRowGoneForReleasedDraft(decls, false, undefined, active, 1, 'left')).toBe(false);
    // A file without declarations is the unit `''`.
    expect(isRowGoneForReleasedDraft(null, false, undefined, new Set(['']), 1, 'left')).toBe(true);
  });

  it('activeSinceViewedKeys: available, since_viewed, not switched to base, not folded', () => {
    const avail = new Set(['func:a', 'func:b']);
    expect(activeSinceViewedKeys(decls, avail, undefined, () => false, true)).toEqual(new Set(['func:b']));
    expect(activeSinceViewedKeys(decls, avail, undefined, (k) => k === 'func:b', true)).toEqual(new Set());
    expect(activeSinceViewedKeys(decls, avail, new Map([['func:b', { folded: true, against: false }]]), () => false, true)).toEqual(new Set());
    expect(activeSinceViewedKeys(decls, new Set(), undefined, () => false, true)).toEqual(new Set());
    expect(activeSinceViewedKeys(null, new Set(['']), undefined, () => false, true)).toEqual(new Set(['']));
    expect(activeSinceViewedKeys(null, new Set(['']), undefined, () => true, true)).toEqual(new Set());
    expect(activeSinceViewedKeys(null, new Set(['']), undefined, () => false, false)).toEqual(new Set());
  });
});
