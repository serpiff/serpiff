import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import type { FileThread, LineThread, ThreadComment } from '../api/types';
import {
  adjacentNewThread,
  defaultThreadsFilter,
  filterThreads,
  isNewComment,
  isNewThread,
  isThreadOffDiff,
  jumpTargetComment,
  newCommentCount,
  sortThreads,
  threadHasEditor,
  threadItemLabel,
  threadItemPreview,
  threadItemTitle,
  threadsCounts,
  threadsEmptyText,
} from './threadsPanel';

const BOUNDARY = '2026-10-10T12:00:00Z';
const NOW = new Date('2026-10-10T14:00:00Z');
const en = translator('en');

function comment(id: string, over: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id,
    author: { login: 'mika', avatar_url: '', bot: false },
    created_at: '2026-10-10T11:00:00Z',
    body: `body ${id}`,
    body_rendered: { segments: [] },
    pending: false,
    published_at: '2026-10-10T11:00:01Z',
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: false,
    ...over,
  };
}

const NEW_AT = '2026-10-10T13:00:00Z';

function thread(id: string, over: Partial<LineThread> = {}): LineThread {
  return {
    id,
    path: 'a.go',
    subject: 'line',
    side: 'right',
    line: 12,
    start_line: null,
    original_line: 12,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment(`${id}-1`)],
    ...over,
  };
}

function fileThread(id: string, over: Partial<FileThread> = {}): FileThread {
  return {
    id,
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
    comments: [comment(`${id}-1`)],
    ...over,
  };
}

const withNew = (id: string, over: Partial<LineThread> = {}) =>
  thread(id, { comments: [comment(`${id}-1`), comment(`${id}-2`, { published_at: NEW_AT, created_at: NEW_AT })], ...over });

describe('isNewComment', () => {
  it('is someone else, published, after the boundary', () => {
    expect(isNewComment(comment('c', { published_at: NEW_AT }), BOUNDARY)).toBe(true);
    expect(isNewComment(comment('c', { published_at: '2026-10-10T11:59:59Z' }), BOUNDARY)).toBe(false);
    expect(isNewComment(comment('c', { published_at: BOUNDARY }), BOUNDARY)).toBe(false);
  });

  it('is never New for my own, a pending one, or without a boundary', () => {
    expect(isNewComment(comment('c', { published_at: NEW_AT, mine: true }), BOUNDARY)).toBe(false);
    expect(isNewComment(comment('c', { published_at: null, pending: true }), BOUNDARY)).toBe(false);
    expect(isNewComment(comment('c', { published_at: NEW_AT }), null)).toBe(false);
  });

  it('compares instants, not strings', () => {
    // 13:00+09:00 is 04:00Z: before the boundary though "13" > "12" as text.
    expect(isNewComment(comment('c', { published_at: '2026-10-10T13:00:00+09:00' }), BOUNDARY)).toBe(false);
    expect(isNewComment(comment('c', { published_at: '2026-10-10T22:00:00+09:00' }), BOUNDARY)).toBe(true);
  });

  it('judges by published_at, not created_at', () => {
    expect(isNewComment(comment('c', { created_at: '2026-10-10T11:00:00Z', published_at: NEW_AT }), BOUNDARY)).toBe(true);
    expect(isNewComment(comment('c', { created_at: NEW_AT, published_at: '2026-10-10T11:00:00Z' }), BOUNDARY)).toBe(false);
  });
});

describe('thread newness', () => {
  it('counts New comments and flags the thread, resolved or outdated included', () => {
    const t = withNew('t', { resolved: true, outdated: true });
    expect(newCommentCount(t, BOUNDARY)).toBe(1);
    expect(isNewThread(t, BOUNDARY)).toBe(true);
    expect(isNewThread(thread('u'), BOUNDARY)).toBe(false);
    expect(newCommentCount(t, null)).toBe(0);
  });
});

describe('file-level threads', () => {
  it('count for New, the filters and the next New thread like any other', () => {
    const f = fileThread('f', { comments: [comment('f-1'), comment('f-2', { published_at: NEW_AT, created_at: NEW_AT })] });
    const l = withNew('l');
    expect(isNewThread(f, BOUNDARY)).toBe(true);
    expect(newCommentCount(f, BOUNDARY)).toBe(1);
    expect(filterThreads([f, l], 'new', BOUNDARY).map((t) => t.id)).toEqual(['f', 'l']);
    expect(threadsCounts([f, l, fileThread('q')], BOUNDARY)).toEqual({ new: 2, unresolved: 3, all: 3 });
    expect(adjacentNewThread([f, l], BOUNDARY, 'f', 1)?.id).toBe('l');
    expect(adjacentNewThread([f, l], BOUNDARY, 'l', 1)?.id).toBe('f');
  });
});

describe('filter', () => {
  const threads = [withNew('n'), thread('u'), thread('r', { resolved: true })];

  it('defaults to New with a boundary, else Unresolved', () => {
    expect(defaultThreadsFilter(BOUNDARY)).toBe('new');
    expect(defaultThreadsFilter(null)).toBe('unresolved');
  });

  it('filters and counts', () => {
    expect(filterThreads(threads, 'new', BOUNDARY).map((t) => t.id)).toEqual(['n']);
    expect(filterThreads(threads, 'unresolved', BOUNDARY).map((t) => t.id)).toEqual(['n', 'u']);
    expect(filterThreads(threads, 'all', BOUNDARY).map((t) => t.id)).toEqual(['n', 'u', 'r']);
    expect(threadsCounts(threads, BOUNDARY)).toEqual({ new: 1, unresolved: 2, all: 3 });
    expect(threadsCounts(threads, null)).toEqual({ new: 0, unresolved: 2, all: 3 });
  });
});

describe('sortThreads', () => {
  it('orders by the diff file order, then line; unknown paths last by path', () => {
    const sorted = sortThreads(
      [
        thread('z', { path: 'zz.go', line: 1 }),
        thread('b2', { path: 'src/b.go', line: 9 }),
        thread('c', { path: 'src/deep/c.go', line: 3 }),
        thread('b1', { path: 'src/b.go', line: 2 }),
        thread('o', { path: 'src/b.go', line: null, original_line: 5, outdated: true }),
        thread('x', { path: 'x.go', line: 1 }),
      ],
      ['src/deep/c.go', 'src/b.go'],
    );
    expect(sorted.map((t) => t.id)).toEqual(['c', 'b1', 'o', 'b2', 'x', 'z']);
  });

  it('puts the file-level threads first within a file, keeping the given order among them', () => {
    const sorted = sortThreads(
      [
        thread('l1', { path: 'src/b.go', line: 1 }),
        fileThread('f2', { path: 'src/b.go' }),
        thread('c', { path: 'src/deep/c.go', line: 3 }),
        fileThread('f1', { path: 'src/b.go' }),
        fileThread('fc', { path: 'src/deep/c.go' }),
      ],
      ['src/deep/c.go', 'src/b.go'],
    );
    expect(sorted.map((t) => t.id)).toEqual(['fc', 'c', 'f2', 'f1', 'l1']);
  });
});

describe('labels', () => {
  it('names the file and the line (L for base, original_line when outdated without a line)', () => {
    expect(threadItemLabel(thread('a', { path: 'src/a.go', line: 12 }))).toBe('a.go:12');
    expect(threadItemLabel(thread('a', { path: 'src/a.go', side: 'left', line: 12 }))).toBe('a.go:L12');
    expect(threadItemLabel(thread('a', { line: null, original_line: 7, outdated: true }))).toBe('a.go:7');
    expect(threadItemTitle(thread('a', { path: 'src/a.go', line: null, original_line: 7 }), false, en)).toBe('Go to src/a.go:7');
    // A file-level thread has no line: the file name only, and the path alone in the title.
    expect(threadItemLabel(fileThread('f', { path: 'src/a.go' }))).toBe('a.go');
    expect(threadItemTitle(fileThread('f', { path: 'src/a.go' }), false, en)).toBe('Go to src/a.go');
  });

  it('previews the last comment with login, quote and the time (published_at when New)', () => {
    const t = thread('t', {
      comments: [comment('1'), comment('2', { body: 'Fixed it\nsecond', created_at: '2026-10-10T11:00:00Z', published_at: NEW_AT })],
    });
    expect(threadItemPreview(t, BOUNDARY, en, NOW)).toEqual({ text: 'mika: "Fixed it"', time: '1h ago' });
    // Not New (no boundary): created_at.
    expect(threadItemPreview(t, null, en, NOW)).toEqual({ text: 'mika: "Fixed it"', time: '3h ago' });
  });
});

describe('jumpTargetComment', () => {
  it('is the first New comment, else the first comment', () => {
    const t = withNew('t');
    expect(jumpTargetComment(t, BOUNDARY)?.id).toBe('t-2');
    expect(jumpTargetComment(t, null)?.id).toBe('t-1');
    expect(jumpTargetComment({ comments: [] }, BOUNDARY)).toBeNull();
  });
});

describe('adjacentNewThread', () => {
  const sorted = [thread('a'), withNew('b'), thread('c'), withNew('d'), thread('e')];

  it('goes to the next / previous New thread', () => {
    expect(adjacentNewThread(sorted, BOUNDARY, 'b', 1)?.id).toBe('d');
    expect(adjacentNewThread(sorted, BOUNDARY, 'c', 1)?.id).toBe('d');
    expect(adjacentNewThread(sorted, BOUNDARY, 'd', -1)?.id).toBe('b');
    expect(adjacentNewThread(sorted, BOUNDARY, 'c', -1)?.id).toBe('b');
  });

  it('wraps at the ends', () => {
    expect(adjacentNewThread(sorted, BOUNDARY, 'd', 1)?.id).toBe('b');
    expect(adjacentNewThread(sorted, BOUNDARY, 'e', 1)?.id).toBe('b');
    expect(adjacentNewThread(sorted, BOUNDARY, 'b', -1)?.id).toBe('d');
    expect(adjacentNewThread(sorted, BOUNDARY, 'a', -1)?.id).toBe('d');
  });

  it('starts at the first (last) without a usable start', () => {
    expect(adjacentNewThread(sorted, BOUNDARY, null, 1)?.id).toBe('b');
    expect(adjacentNewThread(sorted, BOUNDARY, 'gone', 1)?.id).toBe('b');
    expect(adjacentNewThread(sorted, BOUNDARY, null, -1)?.id).toBe('d');
  });

  it('stays on the only New thread and finds none without New', () => {
    expect(adjacentNewThread([thread('a'), withNew('b')], BOUNDARY, 'b', 1)?.id).toBe('b');
    expect(adjacentNewThread(sorted, null, null, 1)).toBeNull();
  });
});

describe('threadsEmptyText', () => {
  it('words the empty states', () => {
    expect(threadsEmptyText('new', BOUNDARY, en, NOW)).toBe('No new replies since your last review (2h ago)');
    expect(threadsEmptyText('new', null, en, NOW)).toBe('No review submitted yet');
    expect(threadsEmptyText('unresolved', BOUNDARY, en, NOW)).toBe('No unresolved threads');
    expect(threadsEmptyText('all', null, en, NOW)).toBe('No threads');
  });
});

describe('isThreadOffDiff', () => {
  const files = new Set(['a.go', 'new.go']);
  it('is true for a path the files lack, a renamed file\'s old path included', () => {
    expect(isThreadOffDiff(thread('a', { path: 'gone.go' }), files)).toBe(true);
    expect(isThreadOffDiff(thread('b', { path: 'old-name.go' }), files)).toBe(true);
    expect(isThreadOffDiff(thread('c', { path: 'a.go' }), files)).toBe(false);
  });
  it('is false until the files have loaded', () => {
    expect(isThreadOffDiff(thread('a', { path: 'gone.go' }), null)).toBe(false);
  });
});

describe('threadItemTitle for a thread not in the diff', () => {
  it('says to open it here', () => {
    expect(threadItemTitle(thread('a'), true, en)).toBe('Not in the diff. Open the thread here');
    expect(threadItemTitle(thread('a'), false, en)).toBe('Go to a.go:12');
  });
});

describe('threadHasEditor', () => {
  const t = thread('a', { comments: [comment('c1'), comment('c2')] });
  const draft = (over: { commentId?: string | null; replyToThreadId?: string | null }) => ({ commentId: null, replyToThreadId: null, ...over });
  it('is true for a reply to the thread or an edit of one of its comments', () => {
    expect(threadHasEditor(t, draft({ replyToThreadId: 'a' }))).toBe(true);
    expect(threadHasEditor(t, draft({ commentId: 'c2' }))).toBe(true);
  });
  it('is false for no draft or another thread\'s', () => {
    expect(threadHasEditor(t, null)).toBe(false);
    expect(threadHasEditor(t, draft({ replyToThreadId: 'b' }))).toBe(false);
    expect(threadHasEditor(t, draft({ commentId: 'zz' }))).toBe(false);
    expect(threadHasEditor(t, draft({}))).toBe(false);
  });
});
