// A send's result reaches the draft wherever it is (Issue #1596, docs/design.md §16 "退避中の下書き"): the live one, the one
// parked for Changes while Commits shows (`savedChanges`), or the one parked while the Develop changes show (`developDiffSaved`).

import { beforeEach, describe, expect, it } from 'vitest';

import { findCommentDraft, useAppStore } from './store';
import type { CommentDraft } from './store';

const st = () => useAppStore.getState();
const reply = (d: CommentDraft) => d.replyToThreadId === 'T1';
const edit = (d: CommentDraft) => d.commentId === 'C1';

beforeEach(() => {
  useAppStore.setState({ view: 'changes', savedChanges: null, developDiffOpen: false, developDiffSaved: null, commentDraft: null, selectedSessionId: 1 });
});

// Each place where a draft can be, and how to get it there with the store's own actions.
const places: { name: string; park: () => void; read: () => CommentDraft | null | undefined }[] = [
  { name: 'live', park: () => {}, read: () => st().commentDraft },
  {
    name: 'savedChanges (Commits showing)',
    park: () => st().setView('commits'),
    read: () => st().savedChanges?.commentDraft,
  },
  {
    name: 'developDiffSaved (Develop changes showing)',
    park: () => st().setDevelopDiffOpen(true),
    read: () => st().developDiffSaved?.view.commentDraft,
  },
  {
    name: 'savedChanges, with the Develop changes opened over Commits',
    park: () => {
      st().setView('commits');
      st().setDevelopDiffOpen(true);
    },
    read: () => st().savedChanges?.commentDraft,
  },
];

describe('a draft in each place', () => {
  for (const p of places) {
    describe(p.name, () => {
      beforeEach(() => {
        st().openReplyDraft('T1', 'a.go', 'right', 3);
        st().setCommentDraftText('typed');
        p.park();
        expect(p.read()).toMatchObject({ replyToThreadId: 'T1', text: 'typed' });
      });

      it('is found by `findCommentDraft`, and not when the predicate refuses', () => {
        expect(findCommentDraft(st(), reply)).toMatchObject({ replyToThreadId: 'T1' });
        expect(findCommentDraft(st(), edit)).toBeNull();
      });

      it('is closed where it is, leaving the rest of the state alone', () => {
        const before = st().selection;
        st().closeCommentDraftWhere(reply);
        expect(p.read()).toBeNull();
        expect(st().commentDraft).toBeNull();
        expect(st().selection).toBe(before);
      });

      it('gets the submit error written, keeping its text', () => {
        st().setCommentDraftSubmitErrorWhere(reply, { message: 'refused' });
        expect(p.read()).toMatchObject({ replyToThreadId: 'T1', text: 'typed', submitError: { message: 'refused' } });
      });

      it('is left alone when the predicate does not match', () => {
        const before = p.read();
        st().closeCommentDraftWhere(edit);
        st().setCommentDraftSubmitErrorWhere(edit, { message: 'refused' });
        expect(p.read()).toBe(before);
      });

      it('clears an error written before, with null', () => {
        st().setCommentDraftSubmitErrorWhere(reply, { message: 'refused' });
        st().setCommentDraftSubmitErrorWhere(reply, null);
        expect(p.read()?.submitError).toBeUndefined();
      });
    });
  }

  it('a note at the same position as the parked Review draft: the parked draft is reached, the live note is not', () => {
    const same = (d: CommentDraft) => d.commentId === null && d.replyToThreadId === null && d.path === 'a.go' && d.line === 3;
    st().openCommentDraft('a.go', 'right', 3, { text: 'review' });
    st().setDevelopDiffOpen(true);
    st().openCommentDraft('a.go', 'right', 3, { text: 'note', noteSurface: 'diff' });
    const note = st().commentDraft;
    expect(note).toMatchObject({ noteSurface: 'diff' });
    st().setCommentDraftSubmitErrorWhere(same, { message: 'x' });
    expect(st().commentDraft).toBe(note);
    expect(st().developDiffSaved?.view.commentDraft).toMatchObject({ text: 'review', submitError: { message: 'x' } });
    st().closeCommentDraftWhere(same);
    expect(st().commentDraft).toBe(note);
    expect(st().developDiffSaved?.view.commentDraft).toBeNull();
  });

  it('a note alone in the live draft is not touched, and not found', () => {
    const same = (d: CommentDraft) => d.commentId === null && d.path === 'a.go';
    st().setDevelopDiffOpen(true);
    st().openCommentDraft('a.go', 'right', 3, { text: 'note', noteSurface: 'diff' });
    const note = st().commentDraft;
    st().setCommentDraftSubmitErrorWhere(same, { message: 'x' });
    st().closeCommentDraftWhere(same);
    expect(st().commentDraft).toBe(note);
    expect(findCommentDraft(st(), same)).toBeNull();
  });

  it('the Develop changes opened over Commits: the Changes draft in `savedChanges` is the one reached; the parked view holds none', () => {
    st().openReplyDraft('T1', 'a.go', 'right', 3);
    st().setView('commits');
    st().setDevelopDiffOpen(true);
    expect(st().developDiffSaved?.view.commentDraft).toBeNull();
    st().setCommentDraftSubmitErrorWhere(reply, { message: 'refused' });
    expect(st().developDiffSaved?.view.commentDraft).toBeNull();
    st().setDevelopDiffOpen(false);
    st().setView('changes');
    expect(st().commentDraft).toMatchObject({ replyToThreadId: 'T1', submitError: { message: 'refused' } });
  });

  it('the error written while parked comes back with the draft', () => {
    st().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    st().setView('commits');
    st().setCommentDraftSubmitErrorWhere((d) => d.commentId === null, { headMoved: true });
    st().setView('changes');
    expect(st().commentDraft).toMatchObject({ text: 'typed', submitError: { headMoved: true } });
  });

  it('a draft closed while parked does not come back', () => {
    st().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    st().setDevelopDiffOpen(true);
    st().closeCommentDraftWhere((d) => d.commentId === null);
    st().setDevelopDiffOpen(false);
    expect(st().commentDraft).toBeNull();
  });
});
