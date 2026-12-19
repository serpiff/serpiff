// Issue #1583 (docs/design.md §16 "フォーカスを引き継ぐ"): where a draft is, and who may take the focus left behind.

import { afterEach, describe, expect, it } from 'vitest';

import { draftPlace, rememberRefocus, resetPendingRefocusForTest, takePendingRefocus } from './editorRefocus';

const base = { path: 'a.ts', side: 'right', line: 3, commentId: null, replyToThreadId: null };

afterEach(() => resetPendingRefocusForTest());

describe('draftPlace', () => {
  it('a new line draft is keyed on its position', () => {
    expect(draftPlace({ ...base, subject: 'line' })).toBe('a.ts\0right\x003');
  });

  it('a reply is keyed on its thread, whatever path and line it has', () => {
    const a = draftPlace({ ...base, subject: 'line', replyToThreadId: 'T1' });
    expect(a).toBe('reply\0T1');
    expect(draftPlace({ ...base, path: 'b.ts', line: 9, subject: 'line', replyToThreadId: 'T1' })).toBe(a);
    expect(draftPlace({ ...base, path: 'a.ts', side: null, line: null, subject: 'file', replyToThreadId: 'T1' })).toBe(a);
  });

  it('an edit is keyed on its comment', () => {
    expect(draftPlace({ ...base, subject: 'line', commentId: 'C1' })).toBe('edit\0C1');
    expect(draftPlace({ ...base, side: null, line: null, subject: 'file', commentId: 'C1' })).toBe('edit\0C1');
  });

  it('the kinds never equal each other, even with the same id', () => {
    const places = [
      draftPlace({ ...base, subject: 'line', replyToThreadId: 'X' }),
      draftPlace({ ...base, subject: 'line', commentId: 'X' }),
      draftPlace({ ...base, path: 'X', subject: 'line' }),
    ];
    expect(new Set(places).size).toBe(3);
  });

  it('a new file draft, and no draft, have no place', () => {
    expect(draftPlace({ ...base, side: null, line: null, subject: 'file' })).toBe('');
    expect(draftPlace(null)).toBe('');
  });
});

describe('takePendingRefocus', () => {
  it('gives what was remembered once, to the matching place', () => {
    rememberRefocus('reply\0T1', 2, 4);
    expect(takePendingRefocus('reply\0T1')).toEqual({ start: 2, end: 4, at: 'reply\0T1' });
    expect(takePendingRefocus('reply\0T1')).toBeNull();
  });

  it('leaves it for the matching editor when another place asks', () => {
    rememberRefocus('reply\0T1', 2, 4);
    expect(takePendingRefocus('reply\0T2')).toBeNull();
    expect(takePendingRefocus('')).toBeNull();
    expect(takePendingRefocus('reply\0T1')).not.toBeNull();
  });

  it('expires at the microtask', async () => {
    rememberRefocus('reply\0T1', 0, 0);
    await Promise.resolve();
    expect(takePendingRefocus('reply\0T1')).toBeNull();
  });

  it('remembers nothing for no place', () => {
    rememberRefocus('', 0, 0);
    expect(takePendingRefocus('')).toBeNull();
  });
});
