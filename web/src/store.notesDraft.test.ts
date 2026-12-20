// A note's draft and the "+" of the other kinds (docs/design.md §103 「メモ」): text the reader cannot see does not hold a "+" back, text they can always does.

import { beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from './store';

const open = (path: string, text: string, opts: Parameters<ReturnType<typeof useAppStore.getState>['openCommentDraft']>[3] = {}) => {
  useAppStore.setState({ commentDraft: null });
  useAppStore.getState().openCommentDraft(path, 'right', 3, opts);
  useAppStore.getState().setCommentDraftText(text);
};
const draft = () => useAppStore.getState().commentDraft as { path: string; text: string; noteSurface?: string; origin?: string } | null;

beforeEach(() => useAppStore.setState({ commentDraft: null }));

describe('openCommentDraft over a draft with text', () => {
  it('replaces a comment of Review when a note\'s "+" is pressed: the diff in view cannot show it', () => {
    open('a.ts', 'typed in Review');
    useAppStore.getState().openCommentDraft('b.ts', 'right', 1, { noteSurface: 'diff' });
    expect(draft()).toMatchObject({ path: 'b.ts', text: '', noteSurface: 'diff' });
  });

  it('replaces a note\'s draft when a comment\'s "+" is pressed', () => {
    open('a.ts', 'a note', { noteSurface: 'diff' });
    useAppStore.getState().openCommentDraft('b.ts', 'right', 1, { mode: 'comment' });
    expect(draft()).toMatchObject({ path: 'b.ts', text: '' });
    expect(draft()?.noteSurface).toBeUndefined();
  });

  it('keeps a note\'s draft of another surface when a note\'s "+" is pressed', () => {
    open('a.ts', 'typed in Files', { noteSurface: 'files' });
    useAppStore.getState().openCommentDraft('b.ts', 'right', 1, { noteSurface: 'diff' });
    expect(draft()).toMatchObject({ path: 'a.ts', text: 'typed in Files', noteSurface: 'files' });
  });

  it('keeps a comment of Review when the same kind is opened (as before)', () => {
    open('a.ts', 'typed in Review');
    useAppStore.getState().openCommentDraft('b.ts', 'right', 1, {});
    expect(draft()).toMatchObject({ path: 'a.ts', text: 'typed in Review' });
  });

  it('is never replaced by an open from the Conversation panel (an Edit there), whatever kind it is', () => {
    open('a.ts', 'a note', { noteSurface: 'diff' });
    useAppStore.getState().openCommentDraft('b.ts', 'right', 1, { commentId: 'c1', text: 'old', origin: 'conversation' });
    expect(draft()).toMatchObject({ path: 'a.ts', text: 'a note', noteSurface: 'diff' });
    open('a.ts', 'typed in Review');
    useAppStore.getState().openCommentDraft('b.ts', 'right', 1, { noteSurface: 'diff', origin: 'conversation' });
    expect(draft()).toMatchObject({ path: 'a.ts', text: 'typed in Review' });
  });

  it('never replaces what was started in the Conversation panel', () => {
    open('a.ts', 'a reply', { origin: 'conversation' });
    useAppStore.getState().openCommentDraft('b.ts', 'right', 1, { noteSurface: 'diff' });
    expect(draft()).toMatchObject({ path: 'a.ts', text: 'a reply' });
  });
});
