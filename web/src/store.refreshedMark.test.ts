// A moved head marks the drafts as refreshed wherever they are (Issue #1603, docs/design.md §69 "store の差分の状態" and §16
// "退避中の下書き"): the live one and both parked copies (`savedChanges`, `developDiffSaved`). A move the Develop diff saw first is
// announced by Review on return (Issue #1609), when the parked drafts are back: see `DiffViewReturnToast.dom.test.ts`.

import { beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from './store';
import type { CommentDraft } from './store';

const st = () => useAppStore.getState();

const base = {
  origin: 'diff',
  text: 'typed',
  commentId: null,
  editThreadId: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  openedNonce: 1,
} as const;
const lineDraft = (over: Record<string, unknown> = {}) =>
  ({ ...base, subject: 'line', path: 'a.ts', side: 'right', line: 3, startLine: null, ...over }) as unknown as CommentDraft;

// One draft of each kind (line, file, reply, edit, question).
const kinds: { name: string; make: (text?: string) => CommentDraft }[] = [
  { name: 'line', make: (text = 'typed') => lineDraft({ text }) },
  { name: 'file', make: (text = 'typed') => ({ ...base, text, subject: 'file', path: 'a.ts' }) as unknown as CommentDraft },
  { name: 'reply', make: (text = 'typed') => lineDraft({ text, replyToThreadId: 'T1' }) },
  { name: 'edit', make: (text = 'typed') => lineDraft({ text, commentId: 'C1' }) },
  { name: 'question', make: (text = 'typed') => lineDraft({ text, mode: 'question' }) },
];

const places = {
  live: () => st().commentDraft,
  savedChanges: () => st().savedChanges?.commentDraft,
  developDiffSaved: () => st().developDiffSaved?.view.commentDraft,
};

/** Puts `drafts` in the three places with the store's own parking, then overwrites each place's draft. */
function setup(drafts: { live: CommentDraft | null; savedChanges: CommentDraft | null; developDiffSaved: CommentDraft | null }) {
  st().setView('commits');
  st().setDevelopDiffOpen(true);
  const s = st();
  useAppStore.setState({
    commentDraft: drafts.live,
    savedChanges: s.savedChanges && { ...s.savedChanges, commentDraft: drafts.savedChanges },
    developDiffSaved: s.developDiffSaved && { ...s.developDiffSaved, view: { ...s.developDiffSaved.view, commentDraft: drafts.developDiffSaved } },
  });
}

beforeEach(() => {
  useAppStore.setState({ view: 'changes', savedChanges: null, developDiffOpen: false, developDiffSaved: null, commentDraft: null, selectedSessionId: 1, reviewViewOwner: null });
});

describe('markCommentDraftRefreshed()', () => {
  for (const k of kinds) {
    it(`marks a ${k.name} draft in all three places`, () => {
      setup({ live: k.make(), savedChanges: k.make(), developDiffSaved: k.make() });
      st().markCommentDraftRefreshed();
      for (const [name, read] of Object.entries(places)) expect(read(), name).toMatchObject({ text: 'typed', refreshedSinceOpened: true });
    });
  }

  it('does not mark an empty (blank) draft, whichever place it is in', () => {
    setup({ live: lineDraft({ text: '' }), savedChanges: lineDraft({ text: '' }), developDiffSaved: lineDraft({ text: '  \n' }) });
    const before = st();
    st().markCommentDraftRefreshed();
    expect(st()).toBe(before);
    for (const read of Object.values(places)) expect(read()?.refreshedSinceOpened).toBe(false);
  });

  it('keeps the card of a marked draft', () => {
    const card = { hostPath: 'h.ts', originRow: 1, depth: 0 };
    setup({ live: null, savedChanges: null, developDiffSaved: lineDraft({ card }) });
    st().markCommentDraftRefreshed();
    expect(places.developDiffSaved()).toMatchObject({ refreshedSinceOpened: true, card });
  });

  it('keeps the same state when everything is marked already', () => {
    setup({ live: null, savedChanges: null, developDiffSaved: lineDraft() });
    st().markCommentDraftRefreshed();
    const marked = places.developDiffSaved();
    st().markCommentDraftRefreshed();
    expect(places.developDiffSaved()).toBe(marked);
  });
});
