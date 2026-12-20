import { describe, expect, it } from 'vitest';

import type { Thread } from '../api/types';
import { translator } from '../i18n/translate';
import { draftLostHint } from './draftHints';
import { draftHomeOf, endOfDiffDraft, lostDraftKind } from './lostDraft';

const thread = (id: string, commentIds: string[]): Thread => ({ id, comments: commentIds.map((c) => ({ id: c })) }) as unknown as Thread;
const NEW = { replyToThreadId: null, commentId: null };

describe('lostDraftKind', () => {
  const threads = [thread('T1', ['c1', 'c2'])];

  it('judges nothing before the threads are read, and never a new comment', () => {
    expect(lostDraftKind({ replyToThreadId: 'T9', commentId: null }, undefined)).toBeNull();
    expect(lostDraftKind(NEW, threads)).toBeNull();
    expect(lostDraftKind(null, threads)).toBeNull();
  });

  it('a reply is lost when its thread is not there, an edit when no thread has the comment', () => {
    expect(lostDraftKind({ replyToThreadId: 'T1', commentId: null }, threads)).toBeNull();
    expect(lostDraftKind({ replyToThreadId: 'T9', commentId: null }, threads)).toBe('reply');
    expect(lostDraftKind({ replyToThreadId: null, commentId: 'c2' }, threads)).toBeNull();
    expect(lostDraftKind({ replyToThreadId: null, commentId: 'c9' }, threads)).toBe('edit');
    expect(lostDraftKind({ replyToThreadId: 'T9', commentId: null }, [])).toBe('reply');
  });
});

describe('endOfDiffDraft', () => {
  const threads = [thread('T1', ['c1'])];
  const files = new Set(['a.go']);
  const base = { draftPath: 'gone.go', draft: NEW, threads, filePaths: files, panelDrawn: () => false };

  it('is nothing while the files are not read, or when the file is in the diff, or without a draft', () => {
    expect(endOfDiffDraft({ ...base, filePaths: null })).toBeNull();
    expect(endOfDiffDraft({ ...base, draftPath: 'a.go' })).toBeNull();
    expect(endOfDiffDraft({ ...base, draftPath: null })).toBeNull();
  });

  it('says file for a new draft, and the thread / comment when that is gone too', () => {
    expect(endOfDiffDraft(base)).toBe('file');
    expect(endOfDiffDraft({ ...base, draft: { replyToThreadId: 'T1', commentId: null } })).toBe('file');
    expect(endOfDiffDraft({ ...base, draft: { replyToThreadId: 'T9', commentId: null } })).toBe('reply');
    expect(endOfDiffDraft({ ...base, draft: { replyToThreadId: null, commentId: 'c9' } })).toBe('edit');
    expect(endOfDiffDraft({ ...base, threads: undefined, draft: { replyToThreadId: 'T9', commentId: null } })).toBe('file');
  });

  it('leaves a thread that still is there to the Threads panel card that draws it', () => {
    const drawn = (id: string) => id === 'T1';
    expect(endOfDiffDraft({ ...base, panelDrawn: drawn, draft: { replyToThreadId: 'T1', commentId: null } })).toBeNull();
    expect(endOfDiffDraft({ ...base, panelDrawn: drawn, draft: { replyToThreadId: null, commentId: 'c1' } })).toBeNull();
    // A draft with no thread has no card.
    expect(endOfDiffDraft({ ...base, panelDrawn: drawn })).toBe('file');
  });
});

describe('draftLostHint', () => {
  it('words the three notes in English and Japanese', () => {
    const en = translator('en');
    const ja = translator('ja');
    expect(draftLostHint('reply', en)).toContain('thread you were replying to is gone');
    expect(draftLostHint('edit', en)).toContain('comment you were editing is gone');
    expect(draftLostHint('file', en)).toContain('file is no longer in the diff');
    expect(draftLostHint('reply', ja)).toBe('返信先のスレッドがなくなりました。テキストをコピーして、別の場所に書き直してください');
    expect(draftLostHint('edit', ja)).toBe('編集中のコメントがなくなりました。テキストをコピーして、別の場所に書き直してください');
    expect(draftLostHint('file', ja)).toBe('このファイルはもう差分にありません。テキストをコピーして、別の場所に書き直してください');
  });
});

describe('draftHomeOf', () => {
  const moved = [{ ...thread('T1', ['c1']), path: 'new.go', subject: 'line', side: 'left', line: null, original_line: 7 } as unknown as Thread];
  const reply = { path: 'old.go', subject: 'line' as const, replyToThreadId: 'T1', commentId: null };

  it('a reply or an edit follows its thread to the new path, with its side and line', () => {
    expect(draftHomeOf(reply, moved)).toEqual({ path: 'new.go', side: 'left', line: 7 });
    expect(draftHomeOf({ ...reply, replyToThreadId: null, commentId: 'c1' }, moved)).toEqual({ path: 'new.go', side: 'left', line: 7 });
  });

  it('a file draft takes the path only', () => {
    expect(draftHomeOf({ ...reply, subject: 'file' }, moved)).toEqual({ path: 'new.go' });
  });

  it('nothing to do for a draft already there, a new one, a thread that is gone, or threads not read', () => {
    expect(draftHomeOf({ ...reply, path: 'new.go' }, moved)).toBeNull();
    expect(draftHomeOf({ ...reply, replyToThreadId: null }, moved)).toBeNull();
    expect(draftHomeOf({ ...reply, replyToThreadId: 'T9' }, moved)).toBeNull();
    expect(draftHomeOf(reply, undefined)).toBeNull();
  });
});
