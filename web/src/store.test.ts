// M4 段階 4b review fix: the "keep an unsaved draft rather than replace it"
// rules (`openCommentDraft`/`openReplyDraft`) and the range setter
// (`setCommentDraftRange`) are exercised directly against the real store —
// see each action's own doc comment in `store.ts` for the rules under
// test here.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileEntry } from './api/types';
import { DEVELOP_PANEL_ORDER } from './lib/developPanel';
import { isForceShown } from './lib/forceShown';
import { PENDING_PREPARING_TIMEOUT_MS } from './lib/lspStartingText';
import { isLfsFallback } from './lib/imageDiffMode';
import { MAX_STORYBOOK_PANEL_HEIGHT, MIN_STORYBOOK_PANEL_HEIGHT } from './lib/storybookPanelHeight';
import { MAX_TERMINAL_HEIGHT, MIN_TERMINAL_HEIGHT } from './lib/terminalPanelHeight';
import {
  closeSession,
  decideAllSinceViewedVsBase,
  mergeAppState,
  migrateAppState,
  PENDING_MARK_DELAY_MS,
  partializeAppState,
  selectDiffCovered,
  selectFrontDialogOpen,
  selectShownDiffLayout,
  selectSidebarForm,
  sinceViewedUnitKey,
  useAppStore,
  versionedExpandedRows,
  versionedOpenPopoverKey,
  versionedPeeks,
  versionedRanges,
} from './store';

function resetDraft() {
  useAppStore.setState({ commentDraft: null });
}

describe('Question draft mode (Issue #774)', () => {
  beforeEach(resetDraft);

  it('opens in the Comment tab unless asked for the Question tab', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    expect(useAppStore.getState().commentDraft?.mode).toBe('comment');
    resetDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { mode: 'question' });
    expect(useAppStore.getState().commentDraft?.mode).toBe('question');
  });

  it('a reply is always a comment', () => {
    useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 10);
    expect(useAppStore.getState().commentDraft?.mode).toBe('comment');
  });

  it('switching the tab keeps the text', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { text: 'why?' });
    useAppStore.getState().setCommentDraftMode('question');
    expect(useAppStore.getState().commentDraft).toMatchObject({ mode: 'question', text: 'why?' });
    useAppStore.getState().setCommentDraftMode('comment');
    expect(useAppStore.getState().commentDraft).toMatchObject({ mode: 'comment', text: 'why?' });
  });

  it('setCommentDraftMode is a no-op without a draft', () => {
    useAppStore.getState().setCommentDraftMode('question');
    expect(useAppStore.getState().commentDraft).toBeNull();
  });

  it('keeps the chosen Comments / Questions tab per place, Comments by default, and clears on a session switch', () => {
    useAppStore.setState({ cardTabs: {} });
    useAppStore.getState().setCardTab('k1', 'question');
    useAppStore.getState().setCardTab('k2', 'comment');
    expect(useAppStore.getState().cardTabs.k1?.tab).toBe('question');
    expect(useAppStore.getState().cardTabs.k2?.tab).toBe('comment');
    // Every write takes the next seq, also one that changes nothing.
    const before = useAppStore.getState().cardTabs.k2!.seq;
    expect(useAppStore.getState().cardTabs.k1!.seq).toBeLessThan(before);
    useAppStore.getState().setCardTab('k2', 'comment');
    expect(useAppStore.getState().cardTabs.k2!.seq).toBeGreaterThan(before);
    useAppStore.getState().setCardTab('k1', 'comment');
    expect(useAppStore.getState().cardTabs.k1?.tab).toBe('comment');
    useAppStore.getState().clearCardTabs();
    expect(useAppStore.getState().cardTabs).toEqual({});
    useAppStore.getState().setCardTab('k1', 'comment');
    useAppStore.getState().setSelectedSessionId(3);
    expect(useAppStore.getState().cardTabs).toEqual({});
  });

  it('keeps follow-up text per thread, drops an emptied one and clears all on a session switch', () => {
    useAppStore.setState({ followUpDrafts: {} });
    useAppStore.getState().setFollowUpDraft(4, 'a');
    useAppStore.getState().setFollowUpDraft(5, 'b');
    expect(useAppStore.getState().followUpDrafts).toEqual({ 4: 'a', 5: 'b' });
    useAppStore.getState().setFollowUpDraft(4, '');
    expect(useAppStore.getState().followUpDrafts).toEqual({ 5: 'b' });
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().followUpDrafts).toEqual({});
  });
});

describe('fromQuestionThreadId (Issue #1007)', () => {
  it('is on the new line draft, kept through text and range edits, and gone with the next draft', () => {
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { text: 'memo', fromQuestionThreadId: 5 });
    useAppStore.getState().setCommentDraftText('edited');
    useAppStore.getState().setCommentDraftRange({ start: 8, end: 10 });
    expect(useAppStore.getState().commentDraft).toMatchObject({ fromQuestionThreadId: 5, text: 'edited', startLine: 8 });
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    expect(useAppStore.getState().commentDraft?.fromQuestionThreadId).toBeUndefined();
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { text: 'x', fromQuestionThreadId: 5 });
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 10);
    expect(useAppStore.getState().commentDraft?.fromQuestionThreadId).toBeUndefined();
  });
});

describe('the draft selects its tab (Issue #1007)', () => {
  const key = 'a.go\0right\x0010';
  it('opening a new line draft, and changing its mode, set the place\'s tab', () => {
    useAppStore.setState({ cardTabs: {}, commentDraft: null });
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { mode: 'question' });
    expect(useAppStore.getState().cardTabs[key]?.tab).toBe('question');
    useAppStore.getState().setCommentDraftMode('comment');
    expect(useAppStore.getState().cardTabs[key]?.tab).toBe('comment');
  });
  it('leaves replies, edits and a draft kept elsewhere alone', () => {
    useAppStore.setState({ cardTabs: {}, commentDraft: null });
    useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 10);
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { commentId: 'C1', text: 'x' });
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft('b.go', 'right', 3, { text: 'unsent', mode: 'comment' });
    useAppStore.setState({ cardTabs: {} });
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { mode: 'question' });
    // Only the kept draft's own place is written (b.go, a comment), never the place asked for.
    expect(Object.keys(useAppStore.getState().cardTabs)).toEqual(['b.go\0right\x003']);
  });
});

describe('the draft keeps its tab visible (Issue #1007)', () => {
  const k = (line: number) => `a.go\0right\x00${line}`;
  const fresh = () => {
    useAppStore.setState({ cardTabs: {}, commentDraft: null });
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { mode: 'question', text: 'q?' });
  };
  it('clearCardTabs (a head change) rewrites the open draft\'s place only', () => {
    fresh();
    useAppStore.getState().setCardTab('other', 'question');
    useAppStore.getState().clearCardTabs();
    expect(Object.keys(useAppStore.getState().cardTabs)).toEqual([k(10)]);
    expect(useAppStore.getState().cardTabs[k(10)]?.tab).toBe('question');
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().clearCardTabs();
    expect(useAppStore.getState().cardTabs).toEqual({});
  });
  it('a range that moves the end line writes the mode at the new line', () => {
    fresh();
    useAppStore.getState().setCommentDraftRange({ start: 10, end: 14 });
    expect(useAppStore.getState().cardTabs[k(14)]?.tab).toBe('question');
  });
  it('a "+" elsewhere that keeps the draft, and a refocus, bring its tab back', () => {
    fresh();
    useAppStore.getState().setCardTab(k(10), 'comment');
    useAppStore.getState().openCommentDraft('a.go', 'right', 20);
    expect(useAppStore.getState().cardTabs[k(10)]?.tab).toBe('question');
    useAppStore.getState().setCardTab(k(10), 'comment');
    useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 3);
    expect(useAppStore.getState().cardTabs[k(10)]?.tab).toBe('question');
    useAppStore.getState().setCardTab(k(10), 'comment');
    useAppStore.getState().refocusCommentDraft();
    expect(useAppStore.getState().cardTabs[k(10)]?.tab).toBe('question');
  });
});

describe('openCommentDraft — keep rules', () => {
  beforeEach(resetDraft);

  it('opens a fresh NEW draft when none is open', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    expect(useAppStore.getState().commentDraft).toMatchObject({
      path: 'a.go',
      side: 'right',
      line: 10,
      text: '',
      commentId: null,
      replyToThreadId: null,
      startLine: null,
    });
  });

  it('records opts.editThreadId for a published edit, and null when omitted', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { commentId: 'C1', editThreadId: 'T1', text: 'hi' });
    expect(useAppStore.getState().commentDraft).toMatchObject({ commentId: 'C1', editThreadId: 'T1', text: 'hi' });
    resetDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { commentId: 'P1', text: 'hi' });
    expect(useAppStore.getState().commentDraft).toMatchObject({ commentId: 'P1', editThreadId: null });
    resetDraft();
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    expect(useAppStore.getState().commentDraft?.editThreadId).toBeNull();
  });

  it('opens as a range when given opts.startLine (a "+" drag)', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 12, { startLine: 10 });
    expect(useAppStore.getState().commentDraft).toMatchObject({ line: 12, startLine: 10 });
  });

  it('drops an opts.startLine that is not before the line', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 12, { startLine: 12 });
    expect(useAppStore.getState().commentDraft?.startLine).toBeNull();
    useAppStore.getState().openCommentDraft('b.go', 'right', 12, { startLine: 20 });
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'b.go', startLine: null });
  });

  it('ignores opts.startLine when an open draft with text is kept', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    useAppStore.getState().setCommentDraftText('unsaved');
    useAppStore.getState().openCommentDraft('a.go', 'right', 20, { startLine: 15 });
    expect(useAppStore.getState().commentDraft).toMatchObject({ line: 10, startLine: null, text: 'unsaved' });
  });

  it('keeps unsaved text at a DIFFERENT target rather than replacing it, but bumps the nonce', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    useAppStore.getState().setCommentDraftText('unsaved');
    const nonceBefore = useAppStore.getState().commentDraft?.openedNonce;

    useAppStore.getState().openCommentDraft('a.go', 'right', 20);

    const draft = useAppStore.getState().commentDraft;
    expect(draft?.line).toBe(10); // unchanged — the stray click didn't replace it
    expect(draft?.text).toBe('unsaved');
    expect(draft?.openedNonce).not.toBe(nonceBefore); // still refocused
  });

  it('replaces an EMPTY draft at a different target', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    useAppStore.getState().openCommentDraft('a.go', 'right', 20);
    expect(useAppStore.getState().commentDraft?.line).toBe(20);
  });

  it('re-clicking the same target keeps its text and bumps the nonce (never resets to opts.text)', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    useAppStore.getState().setCommentDraftText('draft text');
    const nonceBefore = useAppStore.getState().commentDraft?.openedNonce;

    useAppStore.getState().openCommentDraft('a.go', 'right', 10);

    const draft = useAppStore.getState().commentDraft;
    expect(draft?.text).toBe('draft text');
    expect(draft?.openedNonce).not.toBe(nonceBefore);
  });
});

describe('openReplyDraft — keep rules', () => {
  beforeEach(resetDraft);

  it('opens a fresh REPLY draft when none is open', () => {
    useAppStore.getState().openReplyDraft('t1', 'a.go', 'right', 10);
    expect(useAppStore.getState().commentDraft).toMatchObject({
      path: 'a.go',
      side: 'right',
      line: 10,
      text: '',
      commentId: null,
      replyToThreadId: 't1',
      startLine: null,
    });
  });

  it('keeps an unsaved reply rather than replacing it with a different thread', () => {
    useAppStore.getState().openReplyDraft('t1', 'a.go', 'right', 10);
    useAppStore.getState().setCommentDraftText('reply text');

    useAppStore.getState().openReplyDraft('t2', 'a.go', 'right', 20);

    const draft = useAppStore.getState().commentDraft;
    expect(draft?.replyToThreadId).toBe('t1');
    expect(draft?.text).toBe('reply text');
  });

  it('replaces an EMPTY reply draft targeting a different thread', () => {
    useAppStore.getState().openReplyDraft('t1', 'a.go', 'right', 10);
    useAppStore.getState().openReplyDraft('t2', 'a.go', 'right', 20);
    expect(useAppStore.getState().commentDraft?.replyToThreadId).toBe('t2');
  });

  it('re-clicking Reply on the SAME thread keeps its text and bumps the nonce', () => {
    useAppStore.getState().openReplyDraft('t1', 'a.go', 'right', 10);
    useAppStore.getState().setCommentDraftText('reply text');
    const nonceBefore = useAppStore.getState().commentDraft?.openedNonce;

    useAppStore.getState().openReplyDraft('t1', 'a.go', 'right', 10);

    const draft = useAppStore.getState().commentDraft;
    expect(draft?.text).toBe('reply text');
    expect(draft?.openedNonce).not.toBe(nonceBefore);
  });

  it('a NEW-draft click does not replace an unsaved reply targeting a different spot', () => {
    useAppStore.getState().openReplyDraft('t1', 'a.go', 'right', 10);
    useAppStore.getState().setCommentDraftText('reply text');

    useAppStore.getState().openCommentDraft('a.go', 'right', 99);

    const draft = useAppStore.getState().commentDraft;
    expect(draft?.replyToThreadId).toBe('t1');
    expect(draft?.text).toBe('reply text');
  });
});

describe('file drafts (Issue #801)', () => {
  beforeEach(resetDraft);

  it('opens a NEW file draft without side / line / range', () => {
    useAppStore.getState().openFileCommentDraft('a.go');
    expect(useAppStore.getState().commentDraft).toMatchObject({
      subject: 'file',
      path: 'a.go',
      side: null,
      line: null,
      startLine: null,
      commentId: null,
      replyToThreadId: null,
      mode: 'comment',
    });
  });

  it('opens an edit and a reply of a file thread', () => {
    useAppStore.getState().openFileCommentDraft('a.go', { commentId: 'c1', editThreadId: 't1', text: 'old' });
    expect(useAppStore.getState().commentDraft).toMatchObject({ subject: 'file', commentId: 'c1', editThreadId: 't1', text: 'old' });
    resetDraft();
    useAppStore.getState().openFileReplyDraft('t1', 'a.go');
    expect(useAppStore.getState().commentDraft).toMatchObject({ subject: 'file', replyToThreadId: 't1', commentId: null });
  });

  it('keeps unsaved text instead of replacing the draft, line or file', () => {
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('typed');
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    expect(useAppStore.getState().commentDraft).toMatchObject({ subject: 'file', text: 'typed' });
    useAppStore.getState().openFileCommentDraft('b.go');
    expect(useAppStore.getState().commentDraft).toMatchObject({ subject: 'file', path: 'a.go', text: 'typed' });
  });

  it('replaces an empty line draft, and setCommentDraftRange leaves a file draft alone', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    useAppStore.getState().openFileCommentDraft('a.go');
    expect(useAppStore.getState().commentDraft?.subject).toBe('file');
    useAppStore.getState().setCommentDraftRange({ start: 1, end: 4 });
    expect(useAppStore.getState().commentDraft).toMatchObject({ subject: 'file', line: null, startLine: null });
  });

  it('a "+" on a line does not count a file draft of the same path as the same target', () => {
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    expect(useAppStore.getState().commentDraft).toMatchObject({ subject: 'line', line: 3 });
  });
});

describe('setCommentDraftRange', () => {
  beforeEach(resetDraft);

  it('sets line=end, startLine=start when start < end', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    useAppStore.getState().setCommentDraftRange({ start: 8, end: 10 });
    const draft = useAppStore.getState().commentDraft;
    expect(draft?.line).toBe(10);
    expect(draft?.startLine).toBe(8);
  });

  it('clears the range back to a single line when start === end (the anchor clicked again)', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    useAppStore.getState().setCommentDraftRange({ start: 8, end: 10 });
    useAppStore.getState().setCommentDraftRange({ start: 10, end: 10 });
    const draft = useAppStore.getState().commentDraft;
    expect(draft?.line).toBe(10);
    expect(draft?.startLine).toBeNull();
  });

  it('keeps the text when the range is changed', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    useAppStore.getState().setCommentDraftText('typed');
    useAppStore.getState().setCommentDraftRange({ start: 5, end: 7 });
    expect(useAppStore.getState().commentDraft).toMatchObject({ line: 7, startLine: 5, text: 'typed' });
  });

  it('refocuses the editor (bumps the nonce) only when the range actually changed', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10);
    const n0 = useAppStore.getState().commentDraft?.openedNonce;
    useAppStore.getState().setCommentDraftRange({ start: 8, end: 10 });
    const n1 = useAppStore.getState().commentDraft?.openedNonce;
    expect(n1).not.toBe(n0);
    useAppStore.getState().setCommentDraftRange({ start: 8, end: 10 });
    expect(useAppStore.getState().commentDraft?.openedNonce).toBe(n1);
  });

  it('is a no-op when no draft is open', () => {
    useAppStore.getState().setCommentDraftRange({ start: 1, end: 2 });
    expect(useAppStore.getState().commentDraft).toBeNull();
  });
});

describe('setCommentDraftRange — back to one line', () => {
  beforeEach(resetDraft);

  it('keeps the text when a range with text is set back to one line (and moves the line)', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { startLine: 8 });
    useAppStore.getState().setCommentDraftText('typed');
    useAppStore.getState().setCommentDraftRange({ start: 5, end: 5 });
    expect(useAppStore.getState().commentDraft).toMatchObject({ line: 5, startLine: null, text: 'typed' });
  });
});

describe('lineSelection (#374)', () => {
  beforeEach(() => useAppStore.setState({ lineSelection: null }));

  it('holds one selection, replaced by the next', () => {
    const { setLineSelection } = useAppStore.getState();
    setLineSelection({ path: 'a.go', side: 'right', anchorLine: 3, endLine: 5 });
    setLineSelection({ path: 'b.go', side: 'left', anchorLine: 9, endLine: 9 });
    expect(useAppStore.getState().lineSelection).toEqual({ path: 'b.go', side: 'left', anchorLine: 9, endLine: 9 });
  });

  it('clears, and clearing nothing leaves the state object alone', () => {
    useAppStore.getState().setLineSelection({ path: 'a.go', side: 'right', anchorLine: 3, endLine: 5 });
    useAppStore.getState().clearLineSelection();
    expect(useAppStore.getState().lineSelection).toBeNull();
    const before = useAppStore.getState();
    useAppStore.getState().clearLineSelection();
    expect(useAppStore.getState()).toBe(before);
  });

  it('is dropped by a session switch', () => {
    useAppStore.getState().setLineSelection({ path: 'a.go', side: 'right', anchorLine: 3, endLine: 5 });
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().lineSelection).toBeNull();
  });
});

describe('lfsFallback / lfsRetry (#148)', () => {
  beforeEach(() => useAppStore.setState({ lfsFallback: {}, lfsRetry: {} }));

  it('records the head_sha of the failure per path', () => {
    useAppStore.getState().setLfsFallback('a.png', 'h1');
    useAppStore.getState().setLfsFallback('b.png', 'h2');
    expect(useAppStore.getState().lfsFallback).toEqual({ 'a.png': 'h1', 'b.png': 'h2' });
  });

  it('Retry drops the fallback for that path only and bumps its counter', () => {
    const s = useAppStore.getState();
    s.setLfsFallback('a.png', 'h1');
    s.setLfsFallback('b.png', 'h2');
    s.retryLfs('a.png');
    expect(useAppStore.getState().lfsFallback).toEqual({ 'b.png': 'h2' });
    expect(useAppStore.getState().lfsRetry).toEqual({ 'a.png': 1 });
    useAppStore.getState().retryLfs('a.png');
    expect(useAppStore.getState().lfsRetry['a.png']).toBe(2);
  });

  it('survives an unmount/remount: it is store state, and an old head_sha counts as none', () => {
    useAppStore.getState().setLfsFallback('a.png', 'h1');
    useAppStore.getState().retryLfs('b.png');
    // A remounted FileDiffBody reads the same values back.
    const { lfsFallback, lfsRetry } = useAppStore.getState();
    expect(isLfsFallback(true, lfsFallback['a.png'], 'h1')).toBe(true);
    expect(lfsRetry['b.png']).toBe(1);
    // After a head change the stale value no longer applies.
    expect(isLfsFallback(true, lfsFallback['a.png'], 'h2')).toBe(false);
  });

  it("Changes' values are parked while Commits shows and restored on return (§28)", () => {
    const s = useAppStore.getState();
    s.setView('changes');
    s.setLfsFallback('a.png', 'h1');
    s.retryLfs('b.png');
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().lfsFallback).toEqual({});
    expect(useAppStore.getState().lfsRetry).toEqual({});
    useAppStore.getState().setLfsFallback('c.png', 'c1'); // Commits' own failure
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().lfsFallback).toEqual({ 'a.png': 'h1' });
    expect(useAppStore.getState().lfsRetry).toEqual({ 'b.png': 1 });
    // Commits starts clean again next time.
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().lfsFallback).toEqual({});
    useAppStore.getState().setView('changes');
  });

  it('is dropped when another commit is chosen', () => {
    useAppStore.getState().setView('commits');
    useAppStore.getState().selectCommit(1, 'c1');
    useAppStore.getState().setLfsFallback('a.png', 'h1');
    useAppStore.getState().retryLfs('b.png');
    useAppStore.getState().selectCommit(1, 'c2');
    expect(useAppStore.getState().lfsFallback).toEqual({});
    expect(useAppStore.getState().lfsRetry).toEqual({});
    useAppStore.getState().setView('changes');
  });

  it('is dropped by a session switch', () => {
    useAppStore.getState().setLfsFallback('a.png', 'h1');
    useAppStore.getState().retryLfs('b.png');
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().lfsFallback).toEqual({});
    expect(useAppStore.getState().lfsRetry).toEqual({});
  });
});

describe('forceShown (#52)', () => {
  beforeEach(() => useAppStore.setState({ forceShown: {} }));

  it('records the head_sha per path, and an old one counts as none (isForceShown)', () => {
    useAppStore.getState().setForceShown('a.bin', 'h1');
    useAppStore.getState().setForceShown('b.txt', 'h2');
    const { forceShown } = useAppStore.getState();
    expect(forceShown).toEqual({ 'a.bin': 'h1', 'b.txt': 'h2' });
    expect(isForceShown(forceShown['a.bin'], 'h1')).toBe(true);
    expect(isForceShown(forceShown['a.bin'], 'h2')).toBe(false);
    expect(isForceShown(forceShown['c.txt'], 'h1')).toBe(false);
  });

  it('gives the same state back for a record already there', () => {
    useAppStore.getState().setForceShown('a.bin', 'h1');
    const before = useAppStore.getState();
    useAppStore.getState().setForceShown('a.bin', 'h1');
    expect(useAppStore.getState()).toBe(before);
  });

  it("Changes' values are parked while Commits shows and restored on return (§28)", () => {
    useAppStore.getState().setView('changes');
    useAppStore.getState().setForceShown('a.bin', 'h1');
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().forceShown).toEqual({});
    useAppStore.getState().setForceShown('c.bin', 'c1');
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().forceShown).toEqual({ 'a.bin': 'h1' });
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().forceShown).toEqual({});
    useAppStore.getState().setView('changes');
  });

  it('is dropped when another commit is chosen, and by a session switch', () => {
    useAppStore.getState().setView('commits');
    useAppStore.getState().selectCommit(1, 'c1');
    useAppStore.getState().setForceShown('a.bin', 'c1');
    useAppStore.getState().selectCommit(1, 'c2');
    expect(useAppStore.getState().forceShown).toEqual({});
    useAppStore.getState().setView('changes');
    useAppStore.getState().setForceShown('a.bin', 'h1');
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().forceShown).toEqual({});
  });
});

// M4 "Markdown" k3b (#37): `declFolds` moved here from `SplitDiff.tsx`/
// `RenderedDiff.tsx`'s own local state so a section's manual fold state
// reads the same in both — see `store.ts`'s own doc on `declFolds`.
describe('declFolds', () => {
  beforeEach(() =>
    useAppStore.setState({
      declFolds: new Map(),
      pendingDeclExpand: new Set(),
      gapExpanded: new Map(),
      renderedExpandedRows: new Map(),
      selectedSessionId: null,
      view: 'changes',
      savedChanges: null,
      selectedCommits: {},
    }),
  );

  it('setDeclFolds scopes the updater to the given path, leaving other paths alone', () => {
    useAppStore.getState().setDeclFolds('a.go', (prev) => new Map(prev).set('decl1', { folded: true, against: false }));
    useAppStore.getState().setDeclFolds('b.go', (prev) => new Map(prev).set('decl2', { folded: true, against: false }));

    expect(useAppStore.getState().declFolds.get('a.go')?.get('decl1')).toEqual({ folded: true, against: false });
    expect(useAppStore.getState().declFolds.get('b.go')?.get('decl2')).toEqual({ folded: true, against: false });
    expect(useAppStore.getState().declFolds.get('a.go')?.has('decl2')).toBe(false);
  });

  it("hands the updater the path's own previous map, defaulting to empty rather than another path's", () => {
    useAppStore.getState().setDeclFolds('a.go', (prev) => new Map(prev).set('decl1', { folded: true, against: false }));

    const seen: { map: Map<string, unknown> | null } = { map: null };
    useAppStore.getState().setDeclFolds('b.go', (prev) => {
      seen.map = prev;
      return prev;
    });
    expect(seen.map?.size).toBe(0);
  });

  it('clearDeclFolds drops only the named path', () => {
    useAppStore.getState().setDeclFolds('a.go', (prev) => new Map(prev).set('decl1', { folded: true, against: false }));
    useAppStore.getState().setDeclFolds('b.go', (prev) => new Map(prev).set('decl2', { folded: true, against: false }));

    useAppStore.getState().clearDeclFolds('a.go');

    expect(useAppStore.getState().declFolds.has('a.go')).toBe(false);
    expect(useAppStore.getState().declFolds.get('b.go')?.has('decl2')).toBe(true);
  });

  it('clearDeclFolds on a path with no overrides is a no-op (same map reference)', () => {
    useAppStore.getState().setDeclFolds('a.go', (prev) => new Map(prev).set('decl1', { folded: true, against: false }));
    const before = useAppStore.getState().declFolds;

    useAppStore.getState().clearDeclFolds('b.go');

    expect(useAppStore.getState().declFolds).toBe(before);
  });

  it("setSelectedSessionId clears every file's overrides (a path can repeat across sessions)", () => {
    useAppStore.getState().setDeclFolds('a.go', (prev) => new Map(prev).set('decl1', { folded: true, against: false }));

    useAppStore.getState().setSelectedSessionId(2);

    expect(useAppStore.getState().declFolds.size).toBe(0);
  });

  it('collapseFileFolds replaces the path\'s folds and drops only its gapExpanded / renderedExpandedRows', () => {
    const fold = { folded: true, against: false };
    useAppStore.setState({
      declFolds: new Map([
        ['a.go', new Map([['old', { folded: false, against: false }]])],
        ['b.go', new Map([['k', fold]])],
      ]),
      gapExpanded: new Map([
        ['a.go', { version: 'v', ranges: [] }],
        ['b.go', { version: 'v', ranges: [] }],
      ]),
      renderedExpandedRows: new Map([
        ['a.go', { version: 'v', rows: new Set([1]) }],
        ['b.go', { version: 'v', rows: new Set([2]) }],
      ]),
    });

    useAppStore.getState().collapseFileFolds('a.go', new Map([['new', fold]]));

    const s = useAppStore.getState();
    expect([...(s.declFolds.get('a.go')?.keys() ?? [])]).toEqual(['new']);
    expect(s.declFolds.get('b.go')?.has('k')).toBe(true);
    expect(s.gapExpanded.has('a.go')).toBe(false);
    expect(s.gapExpanded.has('b.go')).toBe(true);
    expect(s.renderedExpandedRows.has('a.go')).toBe(false);
    expect(s.renderedExpandedRows.has('b.go')).toBe(true);
  });

  it('collapseFileFolds leaves threadFolds alone', () => {
    const threadFolds = useAppStore.getState().threadFolds;
    useAppStore.getState().collapseFileFolds('a.go', new Map());
    expect(useAppStore.getState().threadFolds).toBe(threadFolds);
  });

  it('resetFileFolds drops the path\'s declFolds / gapExpanded / renderedExpandedRows only, and leaves threadFolds', () => {
    const fold = { folded: true, against: false };
    useAppStore.setState({
      declFolds: new Map([
        ['a.go', new Map([['k', fold]])],
        ['b.go', new Map([['k', fold]])],
      ]),
      gapExpanded: new Map([
        ['a.go', { version: 'v', ranges: [] }],
        ['b.go', { version: 'v', ranges: [] }],
      ]),
      renderedExpandedRows: new Map([
        ['a.go', { version: 'v', rows: new Set([1]) }],
        ['b.go', { version: 'v', rows: new Set([2]) }],
      ]),
    });
    useAppStore.setState({ threadFolds: new Map([['t1', true]]) });
    const threadFolds = useAppStore.getState().threadFolds;

    useAppStore.getState().resetFileFolds('a.go');

    const s = useAppStore.getState();
    expect(s.declFolds.has('a.go')).toBe(false);
    expect(s.declFolds.has('b.go')).toBe(true);
    expect(s.gapExpanded.has('a.go')).toBe(false);
    expect(s.gapExpanded.has('b.go')).toBe(true);
    expect(s.renderedExpandedRows.has('a.go')).toBe(false);
    expect(s.renderedExpandedRows.has('b.go')).toBe(true);
    expect(s.threadFolds).toBe(threadFolds);
    expect(s.threadFolds.get('t1')).toBe(true);
  });

  it('resetFileFolds is a no-op (same maps) when the path has nothing', () => {
    const before = useAppStore.getState();
    before.resetFileFolds('zzz.go');
    const after = useAppStore.getState();
    expect(after.declFolds).toBe(before.declFolds);
    expect(after.gapExpanded).toBe(before.gapExpanded);
    expect(after.renderedExpandedRows).toBe(before.renderedExpandedRows);
  });

  it('pendingDeclExpand: consumeDeclExpand reports and spends the request, per path', () => {
    const st = useAppStore.getState();
    expect(st.consumeDeclExpand('a.go')).toBe(false);
    st.requestDeclExpand('a.go');
    st.requestDeclExpand('b.go');
    expect(useAppStore.getState().consumeDeclExpand('a.go')).toBe(true);
    expect(useAppStore.getState().consumeDeclExpand('a.go')).toBe(false);
    expect(useAppStore.getState().pendingDeclExpand.has('b.go')).toBe(true);
  });

  it('consumeDeclExpand without a request keeps the set identity', () => {
    const before = useAppStore.getState().pendingDeclExpand;
    useAppStore.getState().consumeDeclExpand('zzz');
    expect(useAppStore.getState().pendingDeclExpand).toBe(before);
  });

  it('cancelDeclExpand drops the mark, and keeps the set identity when absent', () => {
    useAppStore.getState().requestDeclExpand('a.go');
    useAppStore.getState().cancelDeclExpand('a.go');
    expect(useAppStore.getState().pendingDeclExpand.has('a.go')).toBe(false);
    const before = useAppStore.getState().pendingDeclExpand;
    useAppStore.getState().cancelDeclExpand('a.go');
    expect(useAppStore.getState().pendingDeclExpand).toBe(before);
  });

  it('setView and selectCommit drop pending expands', () => {
    useAppStore.getState().requestDeclExpand('a.go');
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    useAppStore.getState().setView('changes');
    useAppStore.getState().requestDeclExpand('a.go');
    useAppStore.getState().selectCommit(1, 'c1');
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    useAppStore.getState().setView('changes');
  });

  it('setSelectedSessionId clears pending expands', () => {
    useAppStore.getState().requestDeclExpand('a.go');
    useAppStore.getState().setSelectedSessionId(3);
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
  });
});

// Issue #42 (docs/design.md §16 "outdated の公開済みスレッド"): the "Outdated"
// block is closed unless a path says otherwise (opposite default to `tailFolds`).
describe('outdatedOpen', () => {
  it('has no entry (closed) by default and records open/closed per path', () => {
    expect(useAppStore.getState().outdatedOpen.get('a.go') ?? false).toBe(false);
    useAppStore.getState().setOutdatedOpen('a.go', true);
    expect(useAppStore.getState().outdatedOpen.get('a.go')).toBe(true);
    expect(useAppStore.getState().outdatedOpen.get('b.go') ?? false).toBe(false);
    useAppStore.getState().setOutdatedOpen('a.go', false);
    expect(useAppStore.getState().outdatedOpen.get('a.go')).toBe(false);
  });

  it('setSelectedSessionId clears it (a path can repeat across sessions)', () => {
    useAppStore.getState().setOutdatedOpen('a.go', true);
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().outdatedOpen.size).toBe(0);
  });
});

// Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "トグル"/"キー
// `s`"): the `from viewed`/`from base` toggle set, and the `s` shortcut's own
// bulk-switch rule.
describe('sinceViewedVsBase', () => {
  beforeEach(() => useAppStore.setState({ sinceViewedVsBase: new Set(), sinceViewedToggleSeq: 0, selectedSessionId: null }));

  it('setSinceViewedVsBase(true) adds the unit; setSinceViewedVsBase(false) removes it', () => {
    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
    expect(useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey('a.go', 'func:Foo'))).toBe(true);

    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', false);
    expect(useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey('a.go', 'func:Foo'))).toBe(false);
  });

  it('setSinceViewedVsBase leaves other units alone', () => {
    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Bar', true);

    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', false);

    expect(useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey('a.go', 'func:Bar'))).toBe(true);
  });

  it('setSinceViewedVsBase is a no-op (same Set reference) when the value already matches', () => {
    const before = useAppStore.getState().sinceViewedVsBase;
    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', false); // already absent
    expect(useAppStore.getState().sinceViewedVsBase).toBe(before);
  });

  it('setAllSinceViewedVsBase(units, true) sets every one of them, leaving units not named alone', () => {
    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Untouched', true);

    useAppStore.getState().setAllSinceViewedVsBase(
      [
        { path: 'a.go', key: 'func:Foo' },
        { path: 'b.go', key: 'func:Bar' },
      ],
      true,
    );

    const state = useAppStore.getState().sinceViewedVsBase;
    expect(state.has(sinceViewedUnitKey('a.go', 'func:Foo'))).toBe(true);
    expect(state.has(sinceViewedUnitKey('b.go', 'func:Bar'))).toBe(true);
    expect(state.has(sinceViewedUnitKey('a.go', 'func:Untouched'))).toBe(true);
  });

  it('setAllSinceViewedVsBase(units, false) clears every one of them', () => {
    useAppStore.getState().setAllSinceViewedVsBase(
      [
        { path: 'a.go', key: 'func:Foo' },
        { path: 'b.go', key: 'func:Bar' },
      ],
      true,
    );

    useAppStore.getState().setAllSinceViewedVsBase(
      [
        { path: 'a.go', key: 'func:Foo' },
        { path: 'b.go', key: 'func:Bar' },
      ],
      false,
    );

    const state = useAppStore.getState().sinceViewedVsBase;
    expect(state.size).toBe(0);
  });

  it('setSelectedSessionId clears every toggle (a path can repeat across sessions)', () => {
    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);

    useAppStore.getState().setSelectedSessionId(2);

    expect(useAppStore.getState().sinceViewedVsBase.size).toBe(0);
  });

  // Review p1 (docs/design.md §6 "トグル"): `DiffView.tsx`'s pane-wide scroll
  // anchor watches `sinceViewedToggleSeq`, not `sinceViewedVsBase` itself —
  // these confirm the seq only ever advances for an ACTUAL reader-initiated
  // toggle, never for `clearSinceViewedVsBase` (a plain Viewed PUT's own
  // cleanup) and never for a bulk switch that changes nothing.
  describe('sinceViewedToggleSeq', () => {
    it('setSinceViewedVsBase bumps the seq when it actually changes the set', () => {
      useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
      expect(useAppStore.getState().sinceViewedToggleSeq).toBe(1);
    });

    it('setSinceViewedVsBase does not bump the seq when the value already matches (no-op)', () => {
      useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', false); // already absent
      expect(useAppStore.getState().sinceViewedToggleSeq).toBe(0);
    });

    it('setAllSinceViewedVsBase bumps the seq once when it actually changes the set', () => {
      useAppStore.getState().setAllSinceViewedVsBase([{ path: 'a.go', key: 'func:Foo' }], true);
      expect(useAppStore.getState().sinceViewedToggleSeq).toBe(1);
    });

    it('setAllSinceViewedVsBase does not bump the seq, and keeps the same Set reference, when every unit already has the target value', () => {
      useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
      const seqAfterFirstToggle = useAppStore.getState().sinceViewedToggleSeq;
      const setBeforeNoOp = useAppStore.getState().sinceViewedVsBase;

      // Every named unit is already `from base` — nothing for this call to
      // change.
      useAppStore.getState().setAllSinceViewedVsBase([{ path: 'a.go', key: 'func:Foo' }], true);

      expect(useAppStore.getState().sinceViewedToggleSeq).toBe(seqAfterFirstToggle);
      expect(useAppStore.getState().sinceViewedVsBase).toBe(setBeforeNoOp);
    });

    it('clearSinceViewedVsBase(path) also drops the whole-file entry (key "", Issue #1510)', () => {
      useAppStore.getState().setSinceViewedVsBase('c.yaml', '', true);
      useAppStore.getState().setSinceViewedVsBase('c.yaml', 'k', true);
      useAppStore.getState().setSinceViewedVsBase('d.yaml', '', true);
      useAppStore.getState().clearSinceViewedVsBase('c.yaml');
      const set = useAppStore.getState().sinceViewedVsBase;
      expect(set.has(sinceViewedUnitKey('c.yaml', ''))).toBe(false);
      expect(set.has(sinceViewedUnitKey('c.yaml', 'k'))).toBe(false);
      expect(set.has(sinceViewedUnitKey('d.yaml', ''))).toBe(true);
    });

    it('clearSinceViewedVsBase (a plain Viewed PUT) does not bump the seq even though it changes the set', () => {
      useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
      const seqAfterToggle = useAppStore.getState().sinceViewedToggleSeq;

      useAppStore.getState().clearSinceViewedVsBase('a.go', 'func:Foo');

      expect(useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey('a.go', 'func:Foo'))).toBe(false);
      expect(useAppStore.getState().sinceViewedToggleSeq).toBe(seqAfterToggle);
    });
  });

  describe('pruneSinceViewedVsBase (Issue #1522)', () => {
    const decl = (key: string, since_viewed: boolean) => ({ key, since_viewed });
    const entry = (path: string, since_viewed: boolean, decls: { key: string; since_viewed: boolean }[] | null) =>
      ({ path, since_viewed, decls }) as unknown as FileEntry;
    const has = (path: string, key: string) => useAppStore.getState().sinceViewedVsBase.has(sinceViewedUnitKey(path, key));

    it('drops declaration keys that are no longer since_viewed and keeps those that still are', () => {
      useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
      useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Bar', true);
      useAppStore.getState().pruneSinceViewedVsBase([entry('a.go', false, [decl('func:Foo', false), decl('func:Bar', true)])]);
      expect(has('a.go', 'func:Foo')).toBe(false);
      expect(has('a.go', 'func:Bar')).toBe(true);
    });

    it('keeps key "" while the file is since_viewed with no decls, drops it otherwise', () => {
      useAppStore.getState().setSinceViewedVsBase('c.yaml', '', true);
      useAppStore.getState().setSinceViewedVsBase('d.yaml', '', true);
      useAppStore.getState().pruneSinceViewedVsBase([entry('c.yaml', true, null), entry('d.yaml', false, null)]);
      expect(has('c.yaml', '')).toBe(true);
      expect(has('d.yaml', '')).toBe(false);
    });

    it('does not keep key "" for a file with decls: [] even if since_viewed, and drops it for an old response without since_viewed', () => {
      useAppStore.getState().setSinceViewedVsBase('e.go', '', true);
      useAppStore.getState().setSinceViewedVsBase('f.yaml', '', true);
      useAppStore.getState().pruneSinceViewedVsBase([entry('e.go', true, []), { path: 'f.yaml', decls: null } as unknown as FileEntry]);
      expect(has('e.go', '')).toBe(false);
      expect(has('f.yaml', '')).toBe(false);
    });

    it('drops entries for paths missing from /files', () => {
      useAppStore.getState().setSinceViewedVsBase('gone.go', 'func:Foo', true);
      useAppStore.getState().pruneSinceViewedVsBase([entry('a.go', false, [decl('func:Foo', true)])]);
      expect(has('gone.go', 'func:Foo')).toBe(false);
    });

    it('keeps the Set reference and the seq when nothing is dropped, and does not bump the seq when it drops', () => {
      useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
      const before = useAppStore.getState().sinceViewedVsBase;
      const seq = useAppStore.getState().sinceViewedToggleSeq;
      useAppStore.getState().pruneSinceViewedVsBase([entry('a.go', false, [decl('func:Foo', true)])]);
      expect(useAppStore.getState().sinceViewedVsBase).toBe(before);
      expect(useAppStore.getState().sinceViewedToggleSeq).toBe(seq);
      useAppStore.getState().pruneSinceViewedVsBase([]);
      expect(useAppStore.getState().sinceViewedVsBase.size).toBe(0);
      expect(useAppStore.getState().sinceViewedToggleSeq).toBe(seq);
    });
  });

  describe('decideAllSinceViewedVsBase', () => {
    const units = [
      { path: 'a.go', key: 'func:Foo' },
      { path: 'b.go', key: 'func:Bar' },
    ];

    it('is true (switch everything to from base) when none of the units are currently from base', () => {
      expect(decideAllSinceViewedVsBase(units, new Set())).toBe(true);
    });

    it('is false (switch everything to from viewed) when even one unit is currently from base', () => {
      const vsBase = new Set([sinceViewedUnitKey('b.go', 'func:Bar')]);
      expect(decideAllSinceViewedVsBase(units, vsBase)).toBe(false);
    });

    it('is false when EVERY unit is already from base too — nothing left to switch except back', () => {
      const vsBase = new Set(units.map((u) => sinceViewedUnitKey(u.path, u.key)));
      expect(decideAllSinceViewedVsBase(units, vsBase)).toBe(false);
    });

    it('ignores a from-base entry for a unit not in the given list', () => {
      const vsBase = new Set([sinceViewedUnitKey('c.go', 'func:Elsewhere')]);
      expect(decideAllSinceViewedVsBase(units, vsBase)).toBe(true);
    });
  });
});

// docs/design.md §7 "テーマ": `themePreference` is a persisted,
// app-wide preference — same treatment as `hideViewed`.
describe('themePreference', () => {
  beforeEach(() => useAppStore.setState({ themePreference: 'system' }));

  it("defaults to 'system'", () => {
    expect(useAppStore.getInitialState().themePreference).toBe('system');
  });

  it('setThemePreference updates it to any of the three choices', () => {
    useAppStore.getState().setThemePreference('dark');
    expect(useAppStore.getState().themePreference).toBe('dark');

    useAppStore.getState().setThemePreference('system');
    expect(useAppStore.getState().themePreference).toBe('system');

    useAppStore.getState().setThemePreference('light');
    expect(useAppStore.getState().themePreference).toBe('light');
  });

  it('is included in the persisted (partialize) subset of state', () => {
    useAppStore.getState().setThemePreference('dark');
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted.themePreference).toBe('dark');
  });

  it("a returning reader with no stored themePreference at all merges back to the in-code default ('system')", () => {
    // `persisted` stands in for whatever an OLDER build's `partializeAppState`
    // saved to `localStorage`, before this field existed at all — it has
    // no `themePreference` key, so `mergeAppState`'s shallow spread must
    // fall back to `current`'s (this slice's in-code default) rather than
    // ending up `undefined`.
    const current = useAppStore.getState();
    const persistedWithoutField = { selectedSessionId: null };
    const merged = mergeAppState(persistedWithoutField, current);
    expect(merged.themePreference).toBe('system');
  });
});

// Issues #489 / #493 (docs/design.md §2 "色覚への配慮"): `diffPalette` is a
// persisted, per-device preference that defaults to 'default'.
describe('diffPalette', () => {
  beforeEach(() => useAppStore.setState({ diffPalette: 'default' }));

  it('defaults to default', () => {
    expect(useAppStore.getInitialState().diffPalette).toBe('default');
  });

  it('setDiffPalette sets it and it is persisted', () => {
    useAppStore.getState().setDiffPalette('tritan');
    expect(useAppStore.getState().diffPalette).toBe('tritan');
    expect(partializeAppState(useAppStore.getState()).diffPalette).toBe('tritan');
  });

  it('a stored invalid value falls back to default, known values are kept', () => {
    const current = useAppStore.getState();
    for (const bad of ['yes', 1, null, true]) {
      expect(mergeAppState({ diffPalette: bad } as never, current).diffPalette).toBe('default');
    }
    expect(mergeAppState({ diffPalette: 'pd' }, current).diffPalette).toBe('pd');
    expect(mergeAppState({ diffPalette: 'tritan' }, current).diffPalette).toBe('tritan');
  });

  it('a returning reader with no stored key merges back to default', () => {
    expect(mergeAppState({ selectedSessionId: null }, useAppStore.getState()).diffPalette).toBe('default');
  });

  it('migrate turns a stored pdDiffColors into diffPalette and drops the old key', () => {
    const on = migrateAppState({ pdDiffColors: true }, 5) as unknown as Record<string, unknown>;
    expect(on.diffPalette).toBe('pd');
    expect('pdDiffColors' in on).toBe(false);
    const off = migrateAppState({ pdDiffColors: false }, 5) as unknown as Record<string, unknown>;
    expect(off.diffPalette).toBeUndefined();
    expect('pdDiffColors' in off).toBe(false);
    expect(mergeAppState(off, useAppStore.getState()).diffPalette).toBe('default');
    const old = migrateAppState({ pdDiffColors: true, sidebarSplit: 0.5 }, 2);
    expect(old.diffPalette).toBe('pd');
    // The same chain then runs the Issue #988 step: nothing of the old sidebar layout is left.
    expect(old.sidebarPanel).toBe('files');
    expect(old).not.toHaveProperty('sidebarSplit');
  });

  it('migrate keeps an existing diffPalette over a stale pdDiffColors', () => {
    expect(migrateAppState({ pdDiffColors: true, diffPalette: 'tritan' } as never, 5).diffPalette).toBe('tritan');
  });
});

// Issue #489 (docs/design.md §2 "色覚への配慮" "記号"): `showDiffSigns` is a
// persisted, per-device preference that defaults on.
describe('showDiffSigns', () => {
  beforeEach(() => useAppStore.setState({ showDiffSigns: true }));

  it('defaults to on', () => {
    expect(useAppStore.getInitialState().showDiffSigns).toBe(true);
  });

  it('setShowDiffSigns toggles it and it is persisted', () => {
    useAppStore.getState().setShowDiffSigns(false);
    expect(useAppStore.getState().showDiffSigns).toBe(false);
    expect(partializeAppState(useAppStore.getState()).showDiffSigns).toBe(false);
  });

  it('a stored non-boolean value falls back to on, a stored false is kept', () => {
    const current = useAppStore.getState();
    expect(mergeAppState({ showDiffSigns: 'no' } as never, current).showDiffSigns).toBe(true);
    expect(mergeAppState({ showDiffSigns: false }, current).showDiffSigns).toBe(false);
  });

  it('a returning reader with no stored key merges back to on', () => {
    const merged = mergeAppState({ selectedSessionId: null }, useAppStore.getState());
    expect(merged.showDiffSigns).toBe(true);
  });
});

// Issue #201 (docs/design.md §2 "空白の記号"): `showWhitespace` is a persisted,
// per-device preference that defaults off.
describe('showWhitespace', () => {
  beforeEach(() => useAppStore.setState({ showWhitespace: false }));

  it('defaults to off', () => {
    expect(useAppStore.getInitialState().showWhitespace).toBe(false);
  });

  it('setShowWhitespace toggles it and it is persisted', () => {
    useAppStore.getState().setShowWhitespace(true);
    expect(useAppStore.getState().showWhitespace).toBe(true);
    expect(partializeAppState(useAppStore.getState()).showWhitespace).toBe(true);
  });

  it('a stored non-boolean value falls back to off, a stored true is kept', () => {
    const current = useAppStore.getState();
    expect(mergeAppState({ showWhitespace: 'yes' } as never, current).showWhitespace).toBe(false);
    expect(mergeAppState({ showWhitespace: true }, current).showWhitespace).toBe(true);
  });

  it('an older stored state with no key (migrated, then merged) keeps what current holds (off at startup)', () => {
    const current = { ...useAppStore.getState(), showWhitespace: true };
    const migrated = migrateAppState({ diffPalette: 'pd' }, 5);
    expect('showWhitespace' in migrated).toBe(false);
    // A missing key is spread from `current` (at startup the initial state, off), so
    // `current`'s value survives; the default comes from there, not from the merge.
    expect(mergeAppState(migrated, current).showWhitespace).toBe(true);
    expect(mergeAppState(migrated, { ...current, showWhitespace: false }).showWhitespace).toBe(false);
  });
});

// Issue #229 (docs/design.md §2 "Unified 表示"): the app-wide Split/Unified
// setting — persisted, validated on restore like `svgRendered`.
describe('diffLayout', () => {
  beforeEach(() => {
    useAppStore.setState({ diffLayout: 'split', columnDragCanDock: null, columnDragShownLayout: null });
  });

  it("defaults to 'split' and switches via setDiffLayout", () => {
    expect(useAppStore.getInitialState().diffLayout).toBe('split');
    useAppStore.getState().setDiffLayout('unified');
    expect(useAppStore.getState().diffLayout).toBe('unified');
    useAppStore.getState().setDiffLayout('split');
    expect(useAppStore.getState().diffLayout).toBe('split');
  });

  // docs/design.md §2 "Unified 表示" "切り替えたら表示の状態は初期状態に戻す".
  it('drops the per-file view state on an actual switch', () => {
    useAppStore.setState({
      gapExpanded: new Map([['a.go', { version: 'v', ranges: [{ start: 0, end: 4 }] }]]),
      declFolds: new Map([['a.go', new Map([['f', { folded: false, against: true }]])]]),
      peeksByPath: new Map([['a.go', { version: 'v', chains: new Map([[3, []]]) }]]),
      history: { entries: [{ path: 'a.go', decl: null }], index: 0 },
      renderedExpandedRows: new Map([['a.md', { version: 'v', rows: new Set([1]) }]]),
      renderedOpenPopover: new Map([['a.md', { version: 'v', key: 'k' }]]),
      pendingDeclExpand: new Set(['a.go']),
    });
    useAppStore.getState().setDiffLayout('unified');
    const state = useAppStore.getState();
    expect(state.diffLayout).toBe('unified');
    expect(state.gapExpanded.size).toBe(0);
    expect(state.declFolds.size).toBe(0);
    expect(state.peeksByPath.size).toBe(0);
    expect(state.history).toEqual({ entries: [], index: -1 });
    expect(state.renderedExpandedRows.size).toBe(0);
    expect(state.renderedOpenPopover.size).toBe(0);
    expect(state.pendingDeclExpand.size).toBe(0);
  });

  // docs/design.md §13「リサイザのドラッグ」(Issue #992).
  it('does nothing while a column resizer is dragged, and switches normally after', () => {
    useAppStore.setState({
      gapExpanded: new Map([['a.go', { version: 'v', ranges: [{ start: 0, end: 4 }] }]]),
      peeksByPath: new Map([['a.go', { version: 'v', chains: new Map([[3, []]]) }]]),
      history: { entries: [{ path: 'a.go', decl: null }], index: 0 },
    });
    useAppStore.getState().beginColumnDrag();
    useAppStore.getState().setDiffLayout('unified');
    let state = useAppStore.getState();
    expect(state.diffLayout).toBe('split');
    expect(state.gapExpanded.size).toBe(1);
    expect(state.peeksByPath.size).toBe(1);
    expect(state.history.entries).toHaveLength(1);
    useAppStore.getState().endColumnDrag();
    useAppStore.getState().setDiffLayout('unified');
    state = useAppStore.getState();
    expect(state.diffLayout).toBe('unified');
    expect(state.gapExpanded.size).toBe(0);
    expect(state.peeksByPath.size).toBe(0);
    expect(state.history).toEqual({ entries: [], index: -1 });
  });

  it('leaves the state the design does not name alone on a switch', () => {
    const selection = { path: 'a.go', decl: 'f', scroll: true, unfold: false, anchor: null, flash: true, nonce: 5 };
    const peekRequest = { anchor: { path: 'a.go', key: 'f', line: 3 }, chain: [], nonce: 1 };
    const tailFolds = new Map([['a.go', true]]);
    const outdatedOpen = new Map([['a.go', true]]);
    const threadFolds = new Map([['t1', true]]);
    const sinceViewedVsBase = new Set(['a.go\u0000f']);
    const searchCurrent = { path: 'a.go' } as never;
    useAppStore.setState({ selection, peekRequest, tailFolds, outdatedOpen, threadFolds, sinceViewedVsBase, searchCurrent, landedNonce: 5 });
    useAppStore.getState().setDiffLayout('unified');
    const state = useAppStore.getState();
    expect(state.selection).toBe(selection);
    expect(state.peekRequest).toBe(peekRequest);
    expect(state.tailFolds).toBe(tailFolds);
    expect(state.outdatedOpen).toBe(outdatedOpen);
    expect(state.threadFolds).toBe(threadFolds);
    expect(state.sinceViewedVsBase).toBe(sinceViewedVsBase);
    expect(state.searchCurrent).toBe(searchCurrent);
    expect(state.landedNonce).toBe(5);
  });

  it('returns the same state object when set to the layout it already has', () => {
    const before = useAppStore.getState();
    useAppStore.getState().setDiffLayout('split');
    expect(useAppStore.getState()).toBe(before);
  });

  it('keeps the view state when set to the layout it already has', () => {
    const gapExpanded = new Map([['a.go', { version: 'v', ranges: [{ start: 0, end: 4 }] }]]);
    const history = { entries: [{ path: 'a.go', decl: null }], index: 0 };
    useAppStore.setState({ gapExpanded, history });
    useAppStore.getState().setDiffLayout('split');
    expect(useAppStore.getState().gapExpanded).toBe(gapExpanded);
    expect(useAppStore.getState().history).toBe(history);
  });

  it('is included in the persisted (partialize) subset of state', () => {
    useAppStore.getState().setDiffLayout('unified');
    expect(partializeAppState(useAppStore.getState()).diffLayout).toBe('unified');
  });

  it('restores a stored value, and falls back to split when missing or invalid', () => {
    const current = useAppStore.getState();
    expect(mergeAppState({ diffLayout: 'unified' }, current).diffLayout).toBe('unified');
    expect(mergeAppState({ selectedSessionId: null }, current).diffLayout).toBe('split');
    expect(mergeAppState({ diffLayout: 'stacked' }, current).diffLayout).toBe('split');
    expect(mergeAppState({ diffLayout: 1 }, current).diffLayout).toBe('split');
  });
});

// Issue #988 (docs/design.md §13「レールと 1 区画ずつの表示」): persist version 10. The sidebar's
// `sidebarCollapsed` and the 9 `…PanelCollapsed` became `sidebarPanel` (the open panel, null when
// closed), `rightPanelOpen` became `rightPanelTab`, and `sidebarWeights` (and the scalar
// `sidebarSplit` before it) went. `migrateAppState` (the `persist` option's `migrate`, exported
// standalone for the same "no `useAppStore.persist` under vitest's node environment" reason
// `partializeAppState`'s own doc explains) turns an old store into the new keys on load, before
// `mergeAppState` ever runs.
describe('migrateAppState — the panel state of Issue #988', () => {
  const OLD = 9;
  const migrate = (persisted: Record<string, unknown>, version = OLD) => migrateAppState(persisted, version);

  it('a closed sidebar stays closed (null), whatever panels were open', () => {
    expect(migrate({ sidebarCollapsed: true, filesPanelCollapsed: false, callsPanelCollapsed: false }).sidebarPanel).toBeNull();
  });

  it('an open sidebar opens the topmost panel that was open', () => {
    expect(migrate({ sidebarCollapsed: false, filesPanelCollapsed: false, callsPanelCollapsed: false }).sidebarPanel).toBe('files');
    expect(migrate({ sidebarCollapsed: false, filesPanelCollapsed: true, callsPanelCollapsed: false }).sidebarPanel).toBe('calls');
    expect(migrate({ filesPanelCollapsed: true, callsPanelCollapsed: true, callersPanelCollapsed: false, checksPanelCollapsed: false }).sidebarPanel).toBe('callers');
  });

  it('judges "topmost" by the NEW order (Files, Calls, Usages, Reviewers, Conversations, Threads, Checks)', () => {
    // The old order had Checks above Suggestions and Reviewers/Threads in other places; only the new one counts.
    expect(
      migrate({ filesPanelCollapsed: true, threadsPanelCollapsed: false, conversationPanelCollapsed: false, reviewersPanelCollapsed: false }).sidebarPanel,
    ).toBe('reviewers');
    expect(migrate({ filesPanelCollapsed: true, checksPanelCollapsed: false, threadsPanelCollapsed: false }).sidebarPanel).toBe('threads');
  });

  it('Suggestions and Questions are not candidates (they move to the right panel): Files if nothing else was open', () => {
    expect(migrate({ filesPanelCollapsed: true, suggestionsPanelCollapsed: false, questionsPanelCollapsed: false }).sidebarPanel).toBe('files');
    expect(migrate({ filesPanelCollapsed: true, suggestionsPanelCollapsed: false, checksPanelCollapsed: false }).sidebarPanel).toBe('checks');
  });

  it('a missing flag is the old default: Files open, the others closed', () => {
    expect(migrate({}).sidebarPanel).toBe('files');
    expect(migrate({ callsPanelCollapsed: false }).sidebarPanel).toBe('files');
    expect(migrate({ filesPanelCollapsed: true }).sidebarPanel).toBe('files');
    expect(migrate({ filesPanelCollapsed: true, callsPanelCollapsed: false }).sidebarPanel).toBe('calls');
  });

  it('the right panel: open becomes Claude, closed (or missing) becomes null', () => {
    expect(migrate({ rightPanelOpen: true }).rightPanelTab).toBe('claude');
    expect(migrate({ rightPanelOpen: false }).rightPanelTab).toBeNull();
    expect(migrate({}).rightPanelTab).toBeNull();
  });

  it('the last sidebar panel is the migrated open panel (b twice returns to it), Files when the sidebar was closed', () => {
    expect(migrate({ filesPanelCollapsed: true, callsPanelCollapsed: false }).sidebarLastPanel).toBe('calls');
    expect(migrate({ filesPanelCollapsed: true, threadsPanelCollapsed: false }).sidebarLastPanel).toBe('threads');
    expect(migrate({ sidebarCollapsed: true, filesPanelCollapsed: true, callsPanelCollapsed: false }).sidebarLastPanel).toBe('files');
  });

  it('the last-opened values start at Files (closed sidebar) and Claude', () => {
    const migrated = migrate({ sidebarCollapsed: true, filesPanelCollapsed: true, callsPanelCollapsed: false, rightPanelOpen: true });
    expect(migrated.sidebarLastPanel).toBe('files'); // closed sidebar: Files
    expect(migrated.rightPanelLastTab).toBe('claude');
  });

  it('drops every old key: the flags, the weights, sidebarSplit, sidebarCollapsed, rightPanelOpen', () => {
    const migrated = migrate({
      sidebarCollapsed: false,
      filesPanelCollapsed: false,
      callsPanelCollapsed: true,
      callersPanelCollapsed: true,
      conversationPanelCollapsed: true,
      suggestionsPanelCollapsed: true,
      checksPanelCollapsed: true,
      questionsPanelCollapsed: true,
      threadsPanelCollapsed: true,
      reviewersPanelCollapsed: true,
      sidebarWeights: { files: 0.5, calls: 0.5 },
      sidebarSplit: 0.5,
      rightPanelOpen: true,
      sidebarWidth: 400,
    }) as unknown as Record<string, unknown>;
    for (const key of Object.keys(migrated)) {
      expect(key).not.toMatch(/PanelCollapsed$|^sidebarWeights$|^sidebarSplit$|^sidebarCollapsed$|^rightPanelOpen$/);
    }
    // Everything else passes through.
    expect(migrated.sidebarWidth).toBe(400);
  });

  it('chains through the older steps from a very old store (version 0: rendered promoted; version 5: pdDiffColors)', () => {
    const v0 = migrate({ sidebarSplit: 0.7, rendered: false, filesPanelCollapsed: true, callsPanelCollapsed: false }, 0);
    expect(v0.rendered).toBe(true);
    expect(v0.sidebarPanel).toBe('calls');
    const v5 = migrate({ pdDiffColors: true, sidebarCollapsed: true, rightPanelOpen: true }, 5);
    expect(v5.diffPalette).toBe('pd');
    expect(v5.sidebarPanel).toBeNull();
    expect(v5.rightPanelTab).toBe('claude');
  });

  it('does not throw on a persisted null or non-record sidebarWeights (Issue #55 review)', () => {
    expect(() => migrate({ sidebarWeights: null }, 2)).not.toThrow();
    expect(() => migrate({ sidebarWeights: 'x' }, 1)).not.toThrow();
    expect(migrate({ sidebarWeights: null }, 2).sidebarPanel).toBe('files');
  });

  it('leaves an up-to-date store (version 10) alone', () => {
    const migrated = migrate({ sidebarPanel: 'threads', sidebarLastPanel: 'calls', rightPanelTab: null, rightPanelLastTab: 'claude' }, 10);
    expect(migrated).toMatchObject({ sidebarPanel: 'threads', sidebarLastPanel: 'calls', rightPanelTab: null, rightPanelLastTab: 'claude' });
  });

  it('mergeAppState then keeps what migrate produced', () => {
    const merged = mergeAppState(migrate({ sidebarCollapsed: true, rightPanelOpen: true }), useAppStore.getState());
    expect(merged.sidebarPanel).toBeNull();
    expect(merged.rightPanelTab).toBe('claude');
  });
});

// #108 review fix u1: `imageMode` (and its own `isImageDiffMode`
// restore-time validator, n5/n11) used to live here — an APP-WIDE
// persisted setting meant every file opened in whatever mode was last
// picked anywhere, which the user asked to drop in favor of per-file local
// state (`ImageDiff.tsx`'s own `useState<ImageDiffMode>('twoUp')`, reset
// fresh on every file). There's nothing left in the STORE to test: no
// action, no persisted field, no validator — `ImageDiff.tsx`'s own mode
// switching is plain component state, out of this file's scope (this repo
// has no component-test setup at all — no `@testing-library/*` in
// `package.json`, and `vite.config.ts`'s own `test.include` only ever
// matches `src/**/*.test.ts`, never a `.tsx`).

// `Selection.flash` defaults to `true` everywhere EXCEPT when `selectDecl`'s
// caller explicitly opts out (`SearchBar.tsx`'s `landOn`) — see that
// field's own doc in `store.ts`.
describe('Selection.flash', () => {
  it('selectPath/focusUnit/jumpTo all default flash to true', () => {
    useAppStore.getState().selectPath('a.go');
    expect(useAppStore.getState().selection.flash).toBe(true);

    useAppStore.getState().focusUnit('a.go', 'decl-1');
    expect(useAppStore.getState().selection.flash).toBe(true);

    useAppStore.getState().jumpTo('a.go', 'decl-1');
    expect(useAppStore.getState().selection.flash).toBe(true);
  });

  it('selectDecl defaults flash to true when opts is omitted or opts.flash is omitted', () => {
    useAppStore.getState().selectDecl('a.go', 'decl-1');
    expect(useAppStore.getState().selection.flash).toBe(true);

    useAppStore.getState().selectDecl('a.go', 'decl-1', { unfold: true });
    expect(useAppStore.getState().selection.flash).toBe(true);
  });

  it('selectDecl honors an explicit flash: false independently of unfold/anchor', () => {
    // A real search landing (`SearchBar.tsx`'s `landOn`) actually passes
    // `unfold: false` too since a 2026-09-25 review (#131) — `unfold: true`
    // here is deliberately the OTHER combination, to confirm `flash` is its
    // own independent field rather than something `selectDecl` derives from
    // `unfold`/`anchor` (a real caller for THIS exact combination is
    // `lib/useJumpTo.ts`'s own `[`/`]` return-to-origin landing, which wants
    // `unfold: true` but never calls `selectDecl` with `flash: false`).
    useAppStore.getState().selectDecl('a.go', 'decl-1', {
      unfold: true,
      anchor: { kind: 'row', rowIndex: 5 },
      flash: false,
    });
    const selection = useAppStore.getState().selection;
    expect(selection.flash).toBe(false);
    expect(selection.unfold).toBe(true);
    expect(selection.anchor).toEqual({ kind: 'row', rowIndex: 5 });
  });
});

// docs/design.md §20 "検索": open/close, query editing clearing
// `searchCurrent`, the Aa/.* toggles being persisted while everything else
// in the slice isn't, and `setSelectedSessionId` resetting per-session
// search state without touching the persisted preferences. There is no
// stored "search origin" (removed 2026-09-25 review, #131) — whether the
// next Enter/Shift+Enter continues from `searchCurrent` or restarts is
// now a live on-screen check `SearchBar.tsx` makes at that moment, not
// something this store tracks.
describe('search state', () => {
  const RESET = {
    searchOpen: false,
    searchQuery: '',
    searchCaseSensitive: false,
    searchRegex: false,
    searchCurrent: null,
  } as const;

  beforeEach(() => useAppStore.setState(RESET));

  it('openSearch/closeSearch toggle searchOpen; neither touches searchCurrent', () => {
    const key = { kind: 'line', path: 'a.go', mode: 'raw', side: 'right', row: 1, line: 2, start: 0 } as const;
    useAppStore.getState().setSearchCurrent(key);

    useAppStore.getState().openSearch();
    expect(useAppStore.getState().searchOpen).toBe(true);
    expect(useAppStore.getState().searchCurrent).toEqual(key);

    useAppStore.getState().closeSearch();
    expect(useAppStore.getState().searchOpen).toBe(false);
    expect(useAppStore.getState().searchCurrent).toEqual(key);
  });

  it('closing the bar leaves the query and current match untouched', () => {
    const key = { kind: 'line', path: 'a.go', mode: 'raw', side: 'right', row: 1, line: 2, start: 0 } as const;
    useAppStore.getState().openSearch();
    useAppStore.getState().setSearchQuery('needle');
    useAppStore.getState().setSearchCurrent(key);

    useAppStore.getState().closeSearch();

    expect(useAppStore.getState().searchQuery).toBe('needle');
    expect(useAppStore.getState().searchCurrent).toEqual(key);
  });

  it('setSearchQuery clears searchCurrent', () => {
    const key = { kind: 'line', path: 'a.go', mode: 'raw', side: 'right', row: 1, line: 2, start: 0 } as const;
    useAppStore.getState().setSearchCurrent(key);

    useAppStore.getState().setSearchQuery('new query');

    expect(useAppStore.getState().searchQuery).toBe('new query');
    expect(useAppStore.getState().searchCurrent).toBeNull();
  });

  it('setSearchCaseSensitive/setSearchRegex flip independently', () => {
    useAppStore.getState().setSearchCaseSensitive(true);
    expect(useAppStore.getState().searchCaseSensitive).toBe(true);
    expect(useAppStore.getState().searchRegex).toBe(false);

    useAppStore.getState().setSearchRegex(true);
    expect(useAppStore.getState().searchRegex).toBe(true);
  });

  // Toggling Aa/.* is treated the same as editing the query text — it can
  // change what counts as a match, so the old "current" is just as
  // meaningless afterward.
  it('setSearchCaseSensitive/setSearchRegex each clear searchCurrent', () => {
    const key = { kind: 'line', path: 'a.go', mode: 'raw', side: 'right', row: 1, line: 2, start: 0 } as const;

    useAppStore.getState().setSearchCurrent(key);
    useAppStore.getState().setSearchCaseSensitive(true);
    expect(useAppStore.getState().searchCurrent).toBeNull();

    useAppStore.getState().setSearchCurrent(key);
    useAppStore.getState().setSearchRegex(true);
    expect(useAppStore.getState().searchCurrent).toBeNull();
  });

  it('only searchCaseSensitive/searchRegex are in the persisted (partialize) subset', () => {
    useAppStore.getState().openSearch();
    useAppStore.getState().setSearchQuery('needle');
    useAppStore.getState().setSearchCaseSensitive(true);
    useAppStore.getState().setSearchRegex(true);

    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted.searchCaseSensitive).toBe(true);
    expect(persisted.searchRegex).toBe(true);
    expect(persisted).not.toHaveProperty('searchOpen');
    expect(persisted).not.toHaveProperty('searchQuery');
    expect(persisted).not.toHaveProperty('searchCurrent');
  });

  it('setSelectedSessionId resets open/query/current but keeps Aa/.* preferences', () => {
    const key = { kind: 'line', path: 'a.go', mode: 'raw', side: 'right', row: 1, line: 2, start: 0 } as const;
    useAppStore.getState().openSearch();
    useAppStore.getState().setSearchQuery('needle');
    useAppStore.getState().setSearchCurrent(key);
    useAppStore.getState().setSearchCaseSensitive(true);
    useAppStore.getState().setSearchRegex(true);

    useAppStore.getState().setSelectedSessionId(2);

    const state = useAppStore.getState();
    expect(state.searchOpen).toBe(false);
    expect(state.searchQuery).toBe('');
    expect(state.searchCurrent).toBeNull();
    // App-wide preferences, not session-scoped — survive the reset.
    expect(state.searchCaseSensitive).toBe(true);
    expect(state.searchRegex).toBe(true);
  });
});

// docs/design.md §11/§20: a landing effect's "have I already scrolled for
// THIS selection" latch — see `landedNonce`'s own doc in `store.ts` for why
// it lives here (store-level) rather than a per-component `useRef`.
describe('landedNonce / markLanded', () => {
  it('starts null (nothing landed yet)', () => {
    useAppStore.setState({ landedNonce: null });
    expect(useAppStore.getState().landedNonce).toBeNull();
  });

  it('markLanded(nonce) records exactly the nonce it was given', () => {
    useAppStore.setState({ landedNonce: null });
    useAppStore.getState().markLanded(5);
    expect(useAppStore.getState().landedNonce).toBe(5);
  });

  it('a later markLanded call overwrites an earlier one', () => {
    useAppStore.setState({ landedNonce: 1 });
    useAppStore.getState().markLanded(2);
    expect(useAppStore.getState().landedNonce).toBe(2);
  });

  it('markLanded with the SAME nonce twice is idempotent', () => {
    useAppStore.setState({ landedNonce: null });
    useAppStore.getState().markLanded(3);
    useAppStore.getState().markLanded(3);
    expect(useAppStore.getState().landedNonce).toBe(3);
  });
});

// b3 REWORK (2026-09-26 review, #131): `gapExpanded`/`renderedExpandedRows`/
// `renderedOpenPopover` are no longer eagerly CLEARED when a file's rows
// move on (the earlier `clearRowIndexedUiStateForPaths`, itself a fix for an
// even earlier unconditional-clear version, still had its own races — see
// `store.ts`'s own doc on `gapExpanded`). Instead every entry is stamped
// with a `version` (the file's own `FileDiff.head_sha`) at write time, and
// every reader (`versionedRanges`/`versionedExpandedRows`/
// `versionedOpenPopoverKey`) treats an entry whose stamp doesn't match the
// CURRENT version as if it weren't there at all — no clearing, no race.
describe('gapExpanded / renderedExpandedRows / renderedOpenPopover — version tagging', () => {
  beforeEach(() => {
    useAppStore.setState({
      gapExpanded: new Map(),
      renderedExpandedRows: new Map(),
      renderedOpenPopover: new Map(),
    });
  });

  it('setGapExpanded stamps the write with the given version; versionedRanges resolves it only against a matching version', () => {
    useAppStore.getState().setGapExpanded('a.go', 'v1', () => [{ start: 1, end: 2 }]);
    const entry = useAppStore.getState().gapExpanded.get('a.go');
    expect(versionedRanges(entry, 'v1')).toEqual([{ start: 1, end: 2 }]);
    // A later read against a DIFFERENT version (a push moved `a.go`'s own
    // `FileDiff.head_sha` on) sees the stored entry as if it were absent —
    // no clearing ever had to run for this to be true.
    expect(versionedRanges(entry, 'v2')).toEqual([]);
    expect(versionedRanges(undefined, 'v1')).toEqual([]);
  });

  it('setGapExpanded lazily drops a stale-versioned entry on write: `prev` is empty, not the old ranges', () => {
    useAppStore.getState().setGapExpanded('a.go', 'v1', () => [{ start: 1, end: 2 }]);
    let seenPrev: { start: number; end: number }[] | null = null;
    useAppStore.getState().setGapExpanded('a.go', 'v2', (prev) => {
      seenPrev = prev;
      return [{ start: 5, end: 6 }];
    });
    expect(seenPrev).toEqual([]); // NOT [{ start: 1, end: 2 }] — v1's entry was stale by the time v2 wrote.
    expect(versionedRanges(useAppStore.getState().gapExpanded.get('a.go'), 'v2')).toEqual([{ start: 5, end: 6 }]);
  });

  it('setPeeksForPath stamps the write; versionedPeeks resolves it only against a matching version, and a stale write starts from empty (#149 e1)', () => {
    const chain = [] as never;
    useAppStore.setState({ peeksByPath: new Map() });
    useAppStore.getState().setPeeksForPath('a.go', 'v1', (prev) => new Map([...prev, [3, chain]]));
    const entry = useAppStore.getState().peeksByPath.get('a.go');
    expect(versionedPeeks(entry, 'v1').size).toBe(1);
    expect(versionedPeeks(entry, 'v2').size).toBe(0);
    expect(versionedPeeks(undefined, 'v1').size).toBe(0);
    let seenPrev: Map<number, unknown> | null = null;
    useAppStore.getState().setPeeksForPath('a.go', 'v2', (prev) => {
      seenPrev = prev;
      return prev;
    });
    expect(seenPrev!.size).toBe(0);
    useAppStore.setState({ peeksByPath: new Map() });
  });

  it('setRenderedExpandedRows — same version-tagging contract, one level down (Set<number>)', () => {
    useAppStore.getState().setRenderedExpandedRows('a.md', 'v1', (prev) => new Set([...prev, 1, 2]));
    const entry = useAppStore.getState().renderedExpandedRows.get('a.md');
    expect(versionedExpandedRows(entry, 'v1')).toEqual(new Set([1, 2]));
    expect(versionedExpandedRows(entry, 'v2')).toEqual(new Set());
    // A push (new version) lazily drops the old Set instead of replaying it.
    useAppStore.getState().setRenderedExpandedRows('a.md', 'v2', (prev) => new Set([...prev, 9]));
    expect(versionedExpandedRows(useAppStore.getState().renderedExpandedRows.get('a.md'), 'v2')).toEqual(new Set([9]));
  });

  it('setRenderedOpenPopover stamps a manual open with the version; a stale-versioned entry resolves to null, not the old key', () => {
    useAppStore.getState().setRenderedOpenPopover('a.md', 'v1', '1:right:0');
    const entry = useAppStore.getState().renderedOpenPopover.get('a.md');
    expect(versionedOpenPopoverKey(entry, 'v1')).toBe('1:right:0');
    expect(versionedOpenPopoverKey(entry, 'v2')).toBeNull();
    expect(versionedOpenPopoverKey(undefined, 'v1')).toBeNull();
  });

  it('setRenderedOpenPopover(path, version, null) closes (deletes the entry) regardless of version', () => {
    useAppStore.getState().setRenderedOpenPopover('a.md', 'v1', '1:right:0');
    useAppStore.getState().setRenderedOpenPopover('a.md', 'v2', null);
    expect(useAppStore.getState().renderedOpenPopover.has('a.md')).toBe(false);
  });

  it('a write to one path never touches another path’s entry', () => {
    useAppStore.getState().setGapExpanded('a.go', 'v1', () => [{ start: 1, end: 2 }]);
    useAppStore.getState().setGapExpanded('b.go', 'v1', () => [{ start: 3, end: 4 }]);
    useAppStore.getState().setGapExpanded('a.go', 'v2', () => [{ start: 9, end: 10 }]);
    expect(versionedRanges(useAppStore.getState().gapExpanded.get('b.go'), 'v1')).toEqual([{ start: 3, end: 4 }]);
  });
});

// Issue #161 (docs/design.md §21 "web"): the Storybook dock is a single
// shared panel, not a per-file inline replacement — `storybookPanelPath`
// holds at most one path (or `null`, closed), and `storybookPanelHeight`
// is clamped/persisted the same way `sidebarWidth` is.
describe('storybookPanelPath / storybookPanelHeight', () => {
  beforeEach(() =>
    useAppStore.setState({ storybookPanelPath: null, storybookPanelOpenedFromPath: null }),
  );

  it('setStorybookPanelPath opens the dock for a path, replacing whatever was open before', () => {
    useAppStore.getState().setStorybookPanelPath('a.stories.ts');
    expect(useAppStore.getState().storybookPanelPath).toBe('a.stories.ts');
    useAppStore.getState().setStorybookPanelPath('b.stories.ts');
    expect(useAppStore.getState().storybookPanelPath).toBe('b.stories.ts');
  });

  it('setStorybookPanelPath(null) closes the dock', () => {
    useAppStore.getState().setStorybookPanelPath('a.stories.ts');
    useAppStore.getState().setStorybookPanelPath(null);
    expect(useAppStore.getState().storybookPanelPath).toBeNull();
  });

  // Issue #161 stage 3 ("コンポーネントとペアの story"): `openedFromPath`
  // records which file's own toggle opened the dock, for `StorybookDock`'s
  // heading click to fall back to when the story itself isn't in the diff.
  it('setStorybookPanelPath records openedFromPath, and clears it when closing', () => {
    useAppStore.getState().setStorybookPanelPath('Button.stories.tsx', 'Button.tsx');
    expect(useAppStore.getState().storybookPanelPath).toBe('Button.stories.tsx');
    expect(useAppStore.getState().storybookPanelOpenedFromPath).toBe('Button.tsx');

    useAppStore.getState().setStorybookPanelPath(null);
    expect(useAppStore.getState().storybookPanelOpenedFromPath).toBeNull();
  });

  // Review fix a7: a stale `openedFromPath` from the PREVIOUS session would
  // be meaningless (a path can repeat across sessions) — must reset in
  // lockstep with `storybookPanelPath` itself.
  it('setSelectedSessionId resets storybookPanelOpenedFromPath along with storybookPanelPath', () => {
    useAppStore.getState().setStorybookPanelPath('Button.stories.tsx', 'Button.tsx');
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().storybookPanelPath).toBeNull();
    expect(useAppStore.getState().storybookPanelOpenedFromPath).toBeNull();
  });

  it('setStorybookPanelHeight clamps to the configured range', () => {
    useAppStore.getState().setStorybookPanelHeight(10);
    expect(useAppStore.getState().storybookPanelHeight).toBe(MIN_STORYBOOK_PANEL_HEIGHT);
    useAppStore.getState().setStorybookPanelHeight(999_999);
    expect(useAppStore.getState().storybookPanelHeight).toBe(MAX_STORYBOOK_PANEL_HEIGHT);
  });
});

// Issue #415 (docs/design.md §27 "画面"): the terminal panel's open flag is one
// value for every session and is persisted (persist version 16), like its height.
describe('terminalOpen / terminalHeight', () => {
  it('keeps the panel open across a session switch', () => {
    useAppStore.getState().setSelectedSessionId(1);
    useAppStore.getState().setTerminalOpen(true);
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().terminalOpen).toBe(true);
    useAppStore.getState().setTerminalOpen(false);
  });

  it('persists the open flag and the height', () => {
    useAppStore.getState().setTerminalOpen(true);
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted.terminalOpen).toBe(true);
    expect(persisted.terminalHeight).toBe(useAppStore.getState().terminalHeight);
    expect(mergeAppState(persisted, { ...useAppStore.getState(), terminalOpen: false }).terminalOpen).toBe(true);
    useAppStore.getState().setTerminalOpen(false);
  });

  it('a version-15 store (no open flags) loads closed; a non-boolean is closed', () => {
    const closed = { ...useAppStore.getState(), terminalOpen: false, developTerminalOpen: false };
    const merged = mergeAppState(migrateAppState({ terminalHeight: 250 }, 15), closed);
    expect(merged.terminalOpen).toBe(false);
    expect(merged.developTerminalOpen).toBe(false);
    const bad = mergeAppState({ terminalOpen: 'yes', developTerminalOpen: 1 }, { ...closed, terminalOpen: true, developTerminalOpen: true });
    expect(bad.terminalOpen).toBe(false);
    expect(bad.developTerminalOpen).toBe(false);
  });

  it('clamps the height when set and when restored', () => {
    useAppStore.getState().setTerminalHeight(1);
    expect(useAppStore.getState().terminalHeight).toBe(MIN_TERMINAL_HEIGHT);
    useAppStore.getState().setTerminalHeight(999_999);
    expect(useAppStore.getState().terminalHeight).toBe(MAX_TERMINAL_HEIGHT);
    const merged = mergeAppState({ terminalHeight: 5 }, useAppStore.getState());
    expect(merged.terminalHeight).toBe(MIN_TERMINAL_HEIGHT);
  });
});

// Issue #1110 (docs/design.md §59 「ターミナル」): the Develop mode's terminal keeps its own open flag
// and height, apart from the Review's. `developTerminalHeight` came with persist version 12.
describe('developTerminalOpen / developTerminalHeight', () => {
  afterEach(() => {
    useAppStore.setState({ terminalOpen: false, developTerminalOpen: false, terminalNewTabPending: null });
  });

  it('opens and closes apart from the Review terminal', () => {
    useAppStore.getState().setDevelopTerminalOpen(true);
    expect(useAppStore.getState().developTerminalOpen).toBe(true);
    expect(useAppStore.getState().terminalOpen).toBe(false);
    useAppStore.getState().setTerminalOpen(true);
    useAppStore.getState().setDevelopTerminalOpen(false);
    expect(useAppStore.getState().terminalOpen).toBe(true);
  });

  it('closing drops a pending new tab, like the Review one', () => {
    useAppStore.getState().setTerminalNewTabPending(4);
    useAppStore.getState().setDevelopTerminalOpen(false);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });

  it('a pending new tab does not outlive a change of mode', () => {
    useAppStore.setState({ appMode: 'review' });
    useAppStore.getState().setTerminalNewTabPending(4);
    useAppStore.getState().setAppMode('review');
    expect(useAppStore.getState().terminalNewTabPending).toBe(4);
    useAppStore.getState().setAppMode('develop');
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
    useAppStore.setState({ appMode: 'review' });
  });

  it.each([
    ['openSessionInDevelop', 'review', 'develop'],
    ['openSessionInReview', 'develop', 'review'],
  ] as const)('%s drops a pending new tab when it changes the mode', (open, from, to) => {
    useAppStore.setState({ appMode: from, terminalNewTabPending: 4 });
    useAppStore.getState()[open](9);
    expect(useAppStore.getState().appMode).toBe(to);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
    useAppStore.setState({ appMode: 'review' });
  });

  it('persists the open flag and the height', () => {
    useAppStore.getState().setDevelopTerminalOpen(true);
    useAppStore.getState().setDevelopTerminalHeight(420);
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted.developTerminalOpen).toBe(true);
    expect(persisted).not.toHaveProperty('developTerminalSession');
    expect(persisted).not.toHaveProperty('developDialogOpen');
    expect(persisted.developTerminalHeight).toBe(420);
    expect(persisted.terminalHeight).toBe(useAppStore.getState().terminalHeight);
  });

  it('clamps the height when set and when restored; the default is 300', () => {
    expect(useAppStore.getInitialState().developTerminalHeight).toBe(300);
    useAppStore.getState().setDevelopTerminalHeight(1);
    expect(useAppStore.getState().developTerminalHeight).toBe(MIN_TERMINAL_HEIGHT);
    useAppStore.getState().setDevelopTerminalHeight(999_999);
    expect(useAppStore.getState().developTerminalHeight).toBe(MAX_TERMINAL_HEIGHT);
    const current = useAppStore.getState();
    expect(mergeAppState({ developTerminalHeight: 5 }, current).developTerminalHeight).toBe(MIN_TERMINAL_HEIGHT);
    expect(mergeAppState({ developTerminalHeight: 'tall' }, current).developTerminalHeight).toBe(300);
  });

  it('migrates a version-11 store as it is: the height comes from the default', () => {
    const migrated = migrateAppState({ terminalHeight: 250 }, 11);
    expect(migrated.terminalHeight).toBe(250);
    const merged = mergeAppState(migrated, { ...useAppStore.getState(), developTerminalHeight: 300 });
    expect(merged.terminalHeight).toBe(250);
    expect(merged.developTerminalHeight).toBe(300);
  });
});

// Issue #55 (docs/design.md §12, §13): Callers is its own panel with its own pin, collapsed
// flag and weight.
describe('callersPin', () => {
  beforeEach(() => {
    useAppStore.setState({ callsPin: null, callersPin: null });
  });

  it('pins independently of callsPin, and neither is persisted', () => {
    const a = { path: 'a.go', key: 'func:A', commit: null };
    const b = { path: 'b.go', key: 'func:B', commit: null };
    useAppStore.getState().setCallsPin(a);
    expect(useAppStore.getState().callersPin).toBe(null);
    useAppStore.getState().setCallersPin(b);
    expect(useAppStore.getState().callsPin).toEqual(a);
    expect(useAppStore.getState().callersPin).toEqual(b);
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted).not.toHaveProperty('callersPin');
    expect(persisted).not.toHaveProperty('callsPin');
  });

  it('both reset on a session switch', () => {
    useAppStore.getState().setCallsPin({ path: 'a.go', key: 'func:A', commit: null });
    useAppStore.getState().setCallersPin({ path: 'b.go', key: 'func:B', commit: null });
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().callsPin).toBe(null);
    expect(useAppStore.getState().callersPin).toBe(null);
  });

  it('pinUsagesAt pins a position root and switches the sidebar to Usages; a session switch drops the pin (Issue #917, #988)', () => {
    useAppStore.setState({ sidebarPanel: null, sidebarLastPanel: 'files' });
    useAppStore.getState().pinUsagesAt({ path: 'a.go', line: 3, character: 5, text: 'Name', commit: null });
    expect(useAppStore.getState().callersPin).toEqual({ kind: 'position', path: 'a.go', line: 3, character: 5, text: 'Name', commit: null });
    expect(useAppStore.getState().sidebarPanel).toBe('callers');
    expect(useAppStore.getState().sidebarLastPanel).toBe('callers');
    expect(useAppStore.getState().callsPin).toBe(null);
    expect(partializeAppState(useAppStore.getState())).not.toHaveProperty('callersPin');
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().callersPin).toBe(null);
  });

  it('pinUsagesAt switches away from the panel that was open (it is hidden, not closed)', () => {
    useAppStore.setState({ sidebarPanel: 'threads' });
    useAppStore.getState().pinUsagesAt({ path: 'a.go', line: 1, character: 0, text: 'x', commit: null });
    expect(useAppStore.getState().sidebarPanel).toBe('callers');
    useAppStore.getState().toggleSidebarPanel('callers', 'callers'); // closing it leaves Usages as the last panel
    expect(useAppStore.getState().sidebarPanel).toBeNull();
    expect(useAppStore.getState().sidebarLastPanel).toBe('callers');
  });
});

// Issue #988 (docs/design.md §13「レールと 1 区画ずつの表示」): the open panel of the left sidebar
// and of the right panel, and the last one opened (where `b` and the header's button go back to).
describe('the sidebar panel state (Issue #988)', () => {
  const get = () => useAppStore.getState();

  it('a fresh install opens Files on the left and nothing on the right', () => {
    const s = useAppStore.getInitialState();
    expect(s.sidebarPanel).toBe('files');
    expect(s.sidebarLastPanel).toBe('files');
    expect(s.rightPanelTab).toBeNull();
    expect(s.rightPanelLastTab).toBe('claude');
  });

  it('openSidebarPanel opens or switches, and remembers the panel as the last one', () => {
    useAppStore.setState({ sidebarPanel: null, sidebarLastPanel: 'files' });
    get().openSidebarPanel('checks');
    expect(get().sidebarPanel).toBe('checks');
    expect(get().sidebarLastPanel).toBe('checks');
    get().openSidebarPanel('calls');
    expect(get().sidebarPanel).toBe('calls');
    expect(get().sidebarLastPanel).toBe('calls');
  });

  it('closeSidebar closes and keeps the last panel', () => {
    useAppStore.setState({ sidebarPanel: 'threads', sidebarLastPanel: 'threads' });
    get().closeSidebar();
    expect(get().sidebarPanel).toBeNull();
    expect(get().sidebarLastPanel).toBe('threads');
  });

  it('toggleSidebarPanel (a rail icon): opens, switches, and closes the open one', () => {
    useAppStore.setState({ sidebarPanel: null, sidebarLastPanel: 'files' });
    get().toggleSidebarPanel('calls', null);
    expect(get().sidebarPanel).toBe('calls');
    get().toggleSidebarPanel('threads', 'calls');
    expect(get().sidebarPanel).toBe('threads');
    expect(get().sidebarLastPanel).toBe('threads');
    get().toggleSidebarPanel('threads', 'threads');
    expect(get().sidebarPanel).toBeNull();
    expect(get().sidebarLastPanel).toBe('threads');
  });

  it('toggleSidebarPanel compares with the panel SHOWN, not the saved one (hidden-panel fallback)', () => {
    // Saved Reviewers, a local session shows Files: pressing Files closes, it does not rewrite the saved panel.
    useAppStore.setState({ sidebarPanel: 'reviewers', sidebarLastPanel: 'reviewers' });
    get().toggleSidebarPanel('files', 'files');
    expect(get().sidebarPanel).toBeNull();
    expect(get().sidebarLastPanel).toBe('reviewers');
    // Pressing another icon switches, whatever was saved.
    useAppStore.setState({ sidebarPanel: 'reviewers' });
    get().toggleSidebarPanel('calls', 'files');
    expect(get().sidebarPanel).toBe('calls');
    // The saved panel's own id, not being shown, opens it.
    useAppStore.setState({ sidebarPanel: 'reviewers' });
    get().toggleSidebarPanel('reviewers', 'files');
    expect(get().sidebarPanel).toBe('reviewers');
    useAppStore.setState({ rightPanelTab: 'suggestions' });
    get().toggleRightPanelTab('claude', 'claude');
    expect(get().rightPanelTab).toBeNull();
  });

  it('toggleSidebar (b): opens the last panel when closed, closes when open', () => {
    useAppStore.setState({ sidebarPanel: null, sidebarLastPanel: 'callers' });
    get().toggleSidebar();
    expect(get().sidebarPanel).toBe('callers');
    get().toggleSidebar();
    expect(get().sidebarPanel).toBeNull();
    expect(get().sidebarLastPanel).toBe('callers');
    get().toggleSidebar();
    expect(get().sidebarPanel).toBe('callers');
  });

  it('the right panel: toggleRightPanelTab opens, switches and closes, and writes the last tab on every open', () => {
    useAppStore.setState({ rightPanelTab: null, rightPanelLastTab: 'claude' });
    get().toggleRightPanelTab('questions', null);
    expect(get().rightPanelTab).toBe('questions');
    expect(get().rightPanelLastTab).toBe('questions');
    get().toggleRightPanelTab('suggestions', 'questions');
    expect(get().rightPanelTab).toBe('suggestions');
    expect(get().rightPanelLastTab).toBe('suggestions');
    get().toggleRightPanelTab('suggestions', 'suggestions');
    expect(get().rightPanelTab).toBeNull();
    expect(get().rightPanelLastTab).toBe('suggestions');
    useAppStore.setState({ rightPanelTab: 'questions' });
    get().closeRightPanel();
    expect(get().rightPanelTab).toBeNull();
    expect(get().rightPanelLastTab).toBe('suggestions');
  });

  it('is saved: the open panel, the last one, and the right panel\'s two; and the old keys are not written', () => {
    const saved = partializeAppState({
      ...get(),
      sidebarPanel: null,
      sidebarLastPanel: 'checks',
      rightPanelTab: 'claude',
      rightPanelLastTab: 'questions',
    }) as unknown as Record<string, unknown>;
    expect(saved).toMatchObject({ sidebarPanel: null, sidebarLastPanel: 'checks', rightPanelTab: 'claude', rightPanelLastTab: 'questions' });
    for (const key of Object.keys(saved)) {
      expect(key).not.toMatch(/PanelCollapsed$|^sidebarWeights$|^sidebarCollapsed$|^rightPanelOpen$/);
    }
  });

  it('restores saved values, including null (closed)', () => {
    const current = useAppStore.getInitialState();
    expect(mergeAppState({ sidebarPanel: null, sidebarLastPanel: 'calls', rightPanelTab: 'claude', rightPanelLastTab: 'claude' }, current)).toMatchObject({
      sidebarPanel: null,
      sidebarLastPanel: 'calls',
      rightPanelTab: 'claude',
    });
  });

  it('validates on restore: an unknown panel falls back to the default (Files; the right is closed / Claude)', () => {
    const current = useAppStore.getInitialState();
    const merged = mergeAppState(
      { sidebarPanel: 'nope', sidebarLastPanel: 7, rightPanelTab: 'nope', rightPanelLastTab: null } as never,
      current,
    );
    expect(merged.sidebarPanel).toBe('files');
    expect(merged.sidebarLastPanel).toBe('files');
    expect(merged.rightPanelTab).toBeNull();
    expect(merged.rightPanelLastTab).toBe('claude');
  });

  it('a stale saved Suggestions / Questions as the left panel (they are in the right panel now) falls back to Files', () => {
    const current = useAppStore.getInitialState();
    expect(mergeAppState({ sidebarPanel: 'suggestions', sidebarLastPanel: 'questions' } as never, current)).toMatchObject({
      sidebarPanel: 'files',
      sidebarLastPanel: 'files',
    });
  });

  it('a stored store without these keys keeps the defaults (Files open, right closed)', () => {
    const merged = mergeAppState({ selectedSessionId: null }, useAppStore.getInitialState());
    expect(merged.sidebarPanel).toBe('files');
    expect(merged.rightPanelTab).toBeNull();
  });
});

// Issue #807: the Threads panel's filter and the key's start belong to the session: not persisted,
// back to the default when the selected session changes.
describe('threadsFilter / lastThreadId', () => {
  it('start unset, are kept out of the persisted state, and reset on a session switch', () => {
    expect(useAppStore.getInitialState().threadsFilter).toBeNull();
    expect(useAppStore.getInitialState().lastThreadId).toBeNull();
    useAppStore.getState().setThreadsFilter('all');
    useAppStore.getState().setLastThreadId('PRRT_1');
    const persisted = partializeAppState(useAppStore.getState()) as unknown as Record<string, unknown>;
    expect('threadsFilter' in persisted).toBe(false);
    expect('lastThreadId' in persisted).toBe(false);
    useAppStore.getState().setSelectedSessionId(9);
    expect(useAppStore.getState().threadsFilter).toBeNull();
    expect(useAppStore.getState().lastThreadId).toBeNull();
  });

  // Issue #818: the open cards of the threads not in the diff belong to the session too.
  it('threadsPanelOpen is not persisted and clears on a session switch', () => {
    useAppStore.getState().setThreadPanelOpen('PRRT_1', true);
    expect(useAppStore.getState().threadsPanelOpen.has('PRRT_1')).toBe(true);
    const persisted = partializeAppState(useAppStore.getState()) as unknown as Record<string, unknown>;
    expect('threadsPanelOpen' in persisted).toBe(false);
    useAppStore.getState().setThreadPanelOpen('PRRT_1', false);
    expect(useAppStore.getState().threadsPanelOpen.size).toBe(0);
    useAppStore.getState().setThreadPanelOpen('PRRT_2', true);
    useAppStore.getState().setSelectedSessionId(10);
    expect(useAppStore.getState().threadsPanelOpen.size).toBe(0);
  });
});

describe('checksRerunAt (Issue #427 stage 5)', () => {
  it('starts null, is not persisted, and resets on a session switch', () => {
    expect(useAppStore.getInitialState().checksRerunAt).toBeNull();
    useAppStore.getState().setChecksRerunAt(123);
    expect('checksRerunAt' in partializeAppState(useAppStore.getState())).toBe(false);
    useAppStore.getState().setSelectedSessionId(41);
    expect(useAppStore.getState().checksRerunAt).toBeNull();
  });
});

describe('checkDialogRunId (Issue #427)', () => {
  beforeEach(() => {
    useAppStore.setState({ checkDialogRunId: null, conversationDialogOpen: false });
  });

  it('starts closed and is not persisted', () => {
    expect(useAppStore.getInitialState().checkDialogRunId).toBeNull();
    useAppStore.getState().setCheckDialogRunId(5);
    expect('checkDialogRunId' in partializeAppState(useAppStore.getState())).toBe(false);
  });

  it('opening one of the Conversation / check dialogs closes the other', () => {
    useAppStore.getState().setConversationDialogOpen(true);
    useAppStore.getState().setCheckDialogRunId(5);
    expect(useAppStore.getState().checkDialogRunId).toBe(5);
    expect(useAppStore.getState().conversationDialogOpen).toBe(false);
    useAppStore.getState().setConversationDialogOpen(true);
    expect(useAppStore.getState().conversationDialogOpen).toBe(true);
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });

  it('closing one leaves the other alone', () => {
    useAppStore.getState().setCheckDialogRunId(5);
    useAppStore.getState().setConversationDialogOpen(false);
    expect(useAppStore.getState().checkDialogRunId).toBe(5);
    useAppStore.getState().setCheckDialogRunId(null);
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });

  it('a session switch closes it', () => {
    useAppStore.getState().setCheckDialogRunId(5);
    useAppStore.getState().setSelectedSessionId(2);
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });

  it('selectDiffCovered is true while either dialog is open', () => {
    expect(selectDiffCovered(useAppStore.getState())).toBe(false);
    useAppStore.getState().setCheckDialogRunId(5);
    expect(selectDiffCovered(useAppStore.getState())).toBe(true);
    useAppStore.getState().setConversationDialogOpen(true);
    expect(selectDiffCovered(useAppStore.getState())).toBe(true);
    useAppStore.getState().setConversationDialogOpen(false);
    expect(selectDiffCovered(useAppStore.getState())).toBe(false);
  });
});

describe('refocusCommentDraft', () => {
  beforeEach(resetDraft);

  it('bumps the nonce of the open draft, keeping everything else', () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 10, { startLine: 8 });
    useAppStore.getState().setCommentDraftText('typed');
    const n = useAppStore.getState().commentDraft?.openedNonce;
    useAppStore.getState().refocusCommentDraft();
    const draft = useAppStore.getState().commentDraft;
    expect(draft?.openedNonce).not.toBe(n);
    expect(draft).toMatchObject({ line: 10, startLine: 8, text: 'typed' });
  });
  it('is a no-op without a draft', () => {
    const before = useAppStore.getState();
    useAppStore.getState().refocusCommentDraft();
    expect(useAppStore.getState()).toBe(before);
  });
});

describe('suggestionRunUnseen (Issue #380)', () => {
  const done = { runId: 1, status: 'done', comments: 2 } as const;
  beforeEach(() => useAppStore.setState({ suggestionRunUnseen: {}, selectedSessionId: null }));

  it('starts empty and is not persisted', () => {
    expect(useAppStore.getInitialState().suggestionRunUnseen).toEqual({});
    expect(partializeAppState(useAppStore.getState())).not.toHaveProperty('suggestionRunUnseen');
  });

  it('marks a session, replacing its earlier entry', () => {
    useAppStore.getState().markSuggestionRunUnseen(3, done);
    useAppStore.getState().markSuggestionRunUnseen(3, { runId: 2, status: 'failed', comments: 0 });
    expect(useAppStore.getState().suggestionRunUnseen).toEqual({ 3: { runId: 2, status: 'failed', comments: 0 } });
  });

  it('drops the session that gets opened, keeping the others', () => {
    useAppStore.getState().markSuggestionRunUnseen(3, done);
    useAppStore.getState().markSuggestionRunUnseen(4, done);
    useAppStore.getState().setSelectedSessionId(3);
    expect(Object.keys(useAppStore.getState().suggestionRunUnseen)).toEqual(['4']);
  });

  it('clears one session without opening it, leaving the state alone when absent', () => {
    useAppStore.getState().markSuggestionRunUnseen(3, done);
    useAppStore.getState().markSuggestionRunUnseen(4, done);
    useAppStore.getState().clearSuggestionRunUnseen(3);
    expect(Object.keys(useAppStore.getState().suggestionRunUnseen)).toEqual(['4']);
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    const before = useAppStore.getState();
    useAppStore.getState().clearSuggestionRunUnseen(3);
    expect(useAppStore.getState()).toBe(before);
  });

  it('drops sessions that are gone, and leaves the state alone when none is', () => {
    useAppStore.getState().markSuggestionRunUnseen(3, done);
    useAppStore.getState().markSuggestionRunUnseen(4, done);
    useAppStore.getState().pruneSuggestionRunUnseen(new Set([4, 5]));
    expect(Object.keys(useAppStore.getState().suggestionRunUnseen)).toEqual(['4']);
    const before = useAppStore.getState();
    useAppStore.getState().pruneSuggestionRunUnseen(new Set([4]));
    expect(useAppStore.getState()).toBe(before);
  });
});

describe('suggestionRunSeenRunning (Issue #380)', () => {
  beforeEach(() => useAppStore.setState({ suggestionRunSeenRunning: {} }));

  it('starts empty and is not persisted', () => {
    expect(useAppStore.getInitialState().suggestionRunSeenRunning).toEqual({});
    expect(partializeAppState(useAppStore.getState())).not.toHaveProperty('suggestionRunSeenRunning');
  });

  it('records a run id, leaving the state alone for the same id', () => {
    useAppStore.getState().markSuggestionRunSeenRunning(3, 7);
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 3: 7 });
    const before = useAppStore.getState();
    useAppStore.getState().markSuggestionRunSeenRunning(3, 7);
    expect(useAppStore.getState()).toBe(before);
  });

  it('drops entries whose run is over, newer-run or gone; keeps ones a stale list cannot show yet', () => {
    for (const [id, runId] of [[3, 7], [4, 8], [5, 9], [6, 10], [7, 11], [8, 12]]) {
      useAppStore.getState().markSuggestionRunSeenRunning(id, runId);
    }
    useAppStore.getState().pruneSuggestionRunSeenRunning(
      new Map([
        [3, { id: 7, status: 'running' }], // still running: kept
        [4, { id: 8, status: 'canceled' }], // over: dropped
        [5, { id: 90, status: 'running' }], // a newer run: dropped
        [6, null], // list read before the run existed: kept
        [7, { id: 3, status: 'done' }], // an older run (stale list): kept
        // 8: session gone: dropped
      ]),
    );
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 3: 7, 6: 10, 7: 11 });
  });
});

describe('Commits view (docs/design.md §28)', () => {
  const sel = (path: string | null) => ({ path, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 5 });
  beforeEach(() => {
    useAppStore.setState({
      view: 'changes',
      savedChanges: null,
      commentDraft: null,
      selectedCommits: {},
      selection: sel('a.ts'),
      declFolds: new Map([['a.ts', new Map()]]),
      history: { entries: [{ path: 'a.ts', decl: null } as never], index: 0 },
    });
  });

  it('starts on Changes', () => {
    expect(useAppStore.getState().view).toBe('changes');
  });

  it('entering Commits clears the selection and what is keyed by path, and returning puts the Changes selection back', () => {
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().view).toBe('commits');
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().declFolds.size).toBe(0);
    expect(useAppStore.getState().history.entries).toHaveLength(0);
    useAppStore.getState().selectPath('commit-file.ts');
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().view).toBe('changes');
    expect(useAppStore.getState().selection.path).toBe('a.ts');
    expect(useAppStore.getState().savedChanges).toBeNull();
  });

  it('keeps Changes\' draft, folds and peeks across a round trip (g twice) and drops Commits\'', () => {
    useAppStore.getState().openCommentDraft('a.ts', 'right', 3);
    useAppStore.getState().setCommentDraftText('half-written');
    const folds = new Map([['a.ts', new Map()]]);
    const peeks = new Map([['a.ts', { version: 'v', chains: new Map() }]]);
    useAppStore.setState({ declFolds: folds, peeksByPath: peeks, gapExpanded: new Map([['a.ts', { version: null, ranges: [] }]]) });
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(useAppStore.getState().peeksByPath.size).toBe(0);
    // Commits' own state is not carried back.
    useAppStore.getState().openCommentDraft('c.ts', 'right', 1);
    useAppStore.setState({ declFolds: new Map([['c.ts', new Map()]]) });
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'a.ts', text: 'half-written' });
    expect(useAppStore.getState().declFolds).toBe(folds);
    expect(useAppStore.getState().peeksByPath).toBe(peeks);
    expect(useAppStore.getState().gapExpanded.has('a.ts')).toBe(true);
    expect(useAppStore.getState().history.entries).toHaveLength(1);
    // Commits again starts clean, whatever the last visit left.
    useAppStore.getState().setView('commits');
    expect(useAppStore.getState().declFolds.size).toBe(0);
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().commentDraft?.text).toBe('half-written');
  });

  it('marks the draft parked for Changes as refreshed when head moves in Commits', () => {
    useAppStore.getState().openCommentDraft('a.ts', 'right', 3);
    useAppStore.getState().setCommentDraftText('half-written');
    useAppStore.getState().setView('commits');
    useAppStore.getState().markCommentDraftRefreshed();
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('does not mark an empty parked draft as refreshed', () => {
    useAppStore.getState().openCommentDraft('a.ts', 'right', 3);
    useAppStore.getState().setView('commits');
    useAppStore.getState().markCommentDraftRefreshed();
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().commentDraft?.refreshedSinceOpened).toBe(false);
  });

  it('scrolls to the restored Changes selection when coming back', () => {
    useAppStore.setState({ selection: { ...sel('a.ts'), scroll: false, flash: true } });
    useAppStore.getState().setView('commits');
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.ts', scroll: true, flash: false });
  });

  it('a nonce bump on every switch lets the landing effects run again', () => {
    const before = useAppStore.getState().selection.nonce;
    useAppStore.getState().setView('commits');
    useAppStore.getState().setView('changes');
    expect(useAppStore.getState().selection.nonce).toBeGreaterThan(before + 1);
  });

  it('remembers the chosen commit per session and clears the file selection only for a different commit', () => {
    const { selectCommit } = useAppStore.getState();
    selectCommit(1, 'aaa');
    selectCommit(2, 'bbb');
    expect(useAppStore.getState().selectedCommits).toEqual({ 1: 'aaa', 2: 'bbb' });
    useAppStore.getState().selectPath('x.ts');
    selectCommit(1, 'aaa');
    expect(useAppStore.getState().selection.path).toBe('x.ts');
    selectCommit(1, 'ccc');
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().selectedCommits[1]).toBe('ccc');
    expect(useAppStore.getState().selectedCommits[2]).toBe('bbb');
  });

  describe('the Calls / Callers pins are scoped (stage 4)', () => {
    const head = { path: 'a.ts', key: 'func:a', commit: null };
    beforeEach(() => {
      useAppStore.setState({ callsPin: head, callersPin: { ...head, key: 'func:b' } });
    });

    it('parks Changes\' pins on entering Commits and puts them back on return', () => {
      useAppStore.getState().setView('commits');
      expect(useAppStore.getState().callsPin).toBeNull();
      expect(useAppStore.getState().callersPin).toBeNull();
      // A pin made in the commit does not come back to Changes.
      useAppStore.getState().setCallsPin({ path: 'c.ts', key: 'func:c', commit: 'aaa' });
      useAppStore.getState().setView('changes');
      expect(useAppStore.getState().callsPin).toEqual(head);
      expect(useAppStore.getState().callersPin).toEqual({ ...head, key: 'func:b' });
    });

    it('drops a commit\'s pins when another commit is chosen', () => {
      useAppStore.getState().setView('commits');
      useAppStore.getState().selectCommit(1, 'aaa');
      useAppStore.getState().setCallsPin({ path: 'c.ts', key: 'func:c', commit: 'aaa' });
      useAppStore.getState().setCallersPin({ path: 'c.ts', key: 'func:c', commit: 'aaa' });
      useAppStore.getState().selectCommit(1, 'bbb');
      expect(useAppStore.getState().callsPin).toBeNull();
      expect(useAppStore.getState().callersPin).toBeNull();
      // Choosing the same commit again keeps what is pinned.
      useAppStore.getState().setCallsPin({ path: 'd.ts', key: 'func:d', commit: 'bbb' });
      useAppStore.getState().selectCommit(1, 'bbb');
      expect(useAppStore.getState().callsPin).toMatchObject({ commit: 'bbb' });
    });

    it('starts Commits without pins even when returning to Changes had none parked', () => {
      useAppStore.setState({ callsPin: null, callersPin: null });
      useAppStore.getState().setView('commits');
      useAppStore.getState().setView('changes');
      expect(useAppStore.getState().callsPin).toBeNull();
    });
  });

  it('opening another session goes back to Changes', () => {
    useAppStore.getState().setView('commits');
    useAppStore.getState().setSelectedSessionId(9);
    expect(useAppStore.getState().view).toBe('changes');
    expect(useAppStore.getState().savedChanges).toBeNull();
  });

  it('opens the full-file pane, pushes places, closes it, and closes it on a session switch', () => {
    const open = { path: 'a.go', line: 5, start: 5, end: 9, scope: null };
    useAppStore.getState().openFullFile(open);
    const first = useAppStore.getState().fullFile;
    useAppStore.getState().openFullFile(open);
    // The same place again is a fresh landing, not a second entry.
    const again = useAppStore.getState().fullFile;
    expect(again?.entries).toHaveLength(1);
    expect(again?.entries[0].nonce).not.toBe(first?.entries[0].nonce);
    useAppStore.getState().openFullFile({ ...open, path: 'b.go' });
    const fullFile = useAppStore.getState().fullFile;
    expect(fullFile?.entries).toHaveLength(2);
    expect(fullFile?.index).toBe(1);
    useAppStore.getState().closeFullFile();
    expect(useAppStore.getState().fullFile).toBeNull();
    useAppStore.getState().openFullFile(open);
    useAppStore.getState().setSelectedSessionId(42);
    expect(useAppStore.getState().fullFile).toBeNull();
  });

  it('walks the full-file pane history without touching the global one', () => {
    const at = (path: string) => ({ path, line: 1, start: 1, end: 1, scope: null });
    useAppStore.getState().openFullFile(at('a'));
    useAppStore.getState().openFullFile(at('b'));
    const globalHistory = useAppStore.getState().history;
    useAppStore.getState().fullFileBack();
    expect(useAppStore.getState().fullFile?.index).toBe(0);
    useAppStore.getState().fullFileBack();
    expect(useAppStore.getState().fullFile?.index).toBe(0);
    useAppStore.getState().fullFileForward();
    expect(useAppStore.getState().fullFile?.index).toBe(1);
    expect(useAppStore.getState().history).toBe(globalHistory);
    useAppStore.getState().closeFullFile();
  });

  it('saves the full-file pane width (clamped) but not whether it is open', () => {
    useAppStore.getState().openFullFile({ path: 'a.go', line: 1, start: 1, end: 1, scope: null });
    useAppStore.getState().setFullFileRatio(0.6);
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted.fullFileRatio).toBe(0.6);
    expect(persisted).not.toHaveProperty('fullFile');
    useAppStore.getState().setFullFileRatio(9);
    expect(useAppStore.getState().fullFileRatio).toBe(0.85);
    expect(mergeAppState({ fullFileRatio: -1 }, useAppStore.getState()).fullFileRatio).toBe(0.15);
    expect(mergeAppState({}, { ...useAppStore.getState(), fullFileRatio: 0.45 }).fullFileRatio).toBe(0.45);
    useAppStore.getState().closeFullFile();
  });

  it('keeps the chosen commit and the folds out of the persisted subset, but saves the graph width', () => {
    useAppStore.getState().selectCommit(1, 'aaa');
    useAppStore.getState().setCommitCollapsed('aaa', 'a.ts', true);
    useAppStore.getState().setCommitGraphWidth(450);
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted).not.toHaveProperty('selectedCommits');
    expect(persisted).not.toHaveProperty('view');
    expect(persisted).not.toHaveProperty('commitCollapsed');
    expect(persisted.commitGraphWidth).toBe(450);
  });

  it('clamps the graph width on set and on restore', () => {
    useAppStore.getState().setCommitGraphWidth(1);
    expect(useAppStore.getState().commitGraphWidth).toBe(240);
    const merged = mergeAppState({ commitGraphWidth: 99999 }, useAppStore.getState());
    expect(merged.commitGraphWidth).toBe(720);
    const absent = mergeAppState({}, { ...useAppStore.getState(), commitGraphWidth: 360 });
    expect(absent.commitGraphWidth).toBe(360);
  });

  it('keeps a commit file fold per sha and path', () => {
    useAppStore.getState().setCommitCollapsed('aaa', 'a.ts', true);
    useAppStore.getState().setCommitCollapsed('aaa', 'b.ts', false);
    useAppStore.getState().setCommitCollapsed('bbb', 'a.ts', false);
    expect(useAppStore.getState().commitCollapsed).toEqual({ aaa: { 'a.ts': true, 'b.ts': false }, bbb: { 'a.ts': false } });
  });
});

describe('closeSession', () => {
  it('deselects the open session and returns to the Changes view', () => {
    useAppStore.setState({ selectedSessionId: 7, view: 'commits' });
    closeSession();
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(useAppStore.getState().view).toBe('changes');
  });

  it('closes the merge dialog too', () => {
    useAppStore.setState({ selectedSessionId: 7, mergeSessionId: 7 });
    closeSession();
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });

  it('leaves the merge dialog of another session (the Develop screen\'s) open', () => {
    useAppStore.setState({ selectedSessionId: 7, mergeSessionId: 9 });
    closeSession();
    expect(useAppStore.getState().mergeSessionId).toBe(9);
    useAppStore.setState({ mergeSessionId: null });
  });

  it('closes a header button\'s confirmation of the closed session, and leaves another session\'s', () => {
    useAppStore.setState({ selectedSessionId: 7, prActionRequest: { sessionId: 7, action: 'close' } });
    closeSession();
    expect(useAppStore.getState().prActionRequest).toBeNull();
    useAppStore.setState({ selectedSessionId: 7, prActionRequest: { sessionId: 9, action: 'draft' } });
    closeSession();
    expect(useAppStore.getState().prActionRequest).toEqual({ sessionId: 9, action: 'draft' });
    useAppStore.setState({ prActionRequest: null });
  });

  it('closes the review dialog too', () => {
    useAppStore.setState({ selectedSessionId: 7, reviewOpen: true });
    closeSession();
    expect(useAppStore.getState().reviewOpen).toBe(false);
  });

  it('is harmless with nothing open', () => {
    useAppStore.setState({ selectedSessionId: null });
    closeSession();
    expect(useAppStore.getState().selectedSessionId).toBeNull();
  });
});

describe('conversationEdits', () => {
  beforeEach(() => useAppStore.setState({ conversationEdits: {} }));

  it('opens an edit box with the original body', () => {
    useAppStore.getState().openConversationEdit(7, 'comment', 'c1', 'hello');
    expect(useAppStore.getState().conversationEdits[7]).toMatchObject({
      itemType: 'comment',
      itemId: 'c1',
      text: 'hello',
      original: 'hello',
    });
  });

  it('keeps the text and bumps the nonce when the same item is opened again', () => {
    const s = useAppStore.getState();
    s.openConversationEdit(7, 'comment', 'c1', 'hello');
    s.setConversationEditText(7, 'hello world');
    const before = useAppStore.getState().conversationEdits[7]!.openedNonce;
    s.openConversationEdit(7, 'comment', 'c1', 'hello');
    const after = useAppStore.getState().conversationEdits[7]!;
    expect(after.text).toBe('hello world');
    expect(after.openedNonce).not.toBe(before);
  });

  it('replaces an unchanged box when another item is opened', () => {
    const s = useAppStore.getState();
    s.openConversationEdit(7, 'comment', 'c1', 'hello');
    s.openConversationEdit(7, 'review', 'r1', 'looks good');
    expect(useAppStore.getState().conversationEdits[7]).toMatchObject({
      itemType: 'review',
      itemId: 'r1',
      text: 'looks good',
      original: 'looks good',
    });
  });

  it('keeps a changed box (and refocuses it) when another item is opened', () => {
    const s = useAppStore.getState();
    s.openConversationEdit(7, 'comment', 'c1', 'hello');
    s.setConversationEditText(7, 'hello!');
    const before = useAppStore.getState().conversationEdits[7]!.openedNonce;
    s.openConversationEdit(7, 'review', 'r1', 'looks good');
    const after = useAppStore.getState().conversationEdits[7]!;
    expect(after).toMatchObject({ itemType: 'comment', itemId: 'c1', text: 'hello!' });
    expect(after.openedNonce).not.toBe(before);
  });

  it('closes, per session', () => {
    const s = useAppStore.getState();
    s.openConversationEdit(7, 'comment', 'c1', 'a');
    s.openConversationEdit(8, 'comment', 'c2', 'b');
    s.closeConversationEdit(7);
    expect(useAppStore.getState().conversationEdits[7]).toBeUndefined();
    expect(useAppStore.getState().conversationEdits[8]).toBeDefined();
  });
});

// docs/design.md §13「並べる・重ねる」: the one saved open/closed (`sidebarPanel` null or not) across the
// shapes, and the shape held while a column is dragged. Both 40px rails count in the dock rule
// (§13「レールと 1 区画ずつの表示」).
describe('sidebar shapes', () => {
  const WIDE = 1600; // docks with the default 320px sidebar (changes: >= 1200 with the two rails)
  const NARROW = 900;
  function setup(over: Partial<ReturnType<typeof useAppStore.getState>>) {
    useAppStore.setState({
      view: 'changes',
      sidebarWidth: 320,
      commitGraphWidth: 360,
      sidebarPanel: 'files',
      sidebarLastPanel: 'files',
      rightPanelTab: null,
      columnDragCanDock: null,
      windowWidth: WIDE,
      ...over,
    });
  }
  const get = () => useAppStore.getState();

  it('toggles the saved state in any width', () => {
    for (const windowWidth of [WIDE, NARROW]) {
      setup({ windowWidth });
      get().toggleSidebar();
      expect(get().sidebarPanel).toBeNull();
      expect(selectSidebarForm(get())).toBe('closed');
      get().toggleSidebar();
      expect(get().sidebarPanel).toBe('files');
    }
  });

  it('keeps an open sidebar open as the window narrows (a card) and widens (docked)', () => {
    setup({});
    expect(selectSidebarForm(get())).toBe('docked');
    get().setWindowWidth(NARROW);
    expect(selectSidebarForm(get())).toBe('card');
    expect(get().sidebarPanel).not.toBeNull();
    get().setWindowWidth(WIDE);
    expect(selectSidebarForm(get())).toBe('docked');
  });

  it('keeps a closed sidebar closed in every width', () => {
    setup({ sidebarPanel: null });
    get().setWindowWidth(NARROW);
    expect(selectSidebarForm(get())).toBe('closed');
    get().setWindowWidth(WIDE);
    expect(selectSidebarForm(get())).toBe('closed');
  });

  it('opens as a card when the saved state is open and the window starts narrow', () => {
    setup({ windowWidth: NARROW, sidebarPanel: 'files' });
    expect(selectSidebarForm(get())).toBe('card');
  });

  it('counts both rails: 1200 docks with the defaults, 1199 does not (Split)', () => {
    setup({ windowWidth: 1200 });
    expect(selectSidebarForm(get())).toBe('docked');
    get().setWindowWidth(1199);
    expect(selectSidebarForm(get())).toBe('card');
  });

  it('counts the right panel (320px) on top of the right rail', () => {
    setup({ windowWidth: 1200 + 320, rightPanelTab: 'claude' });
    expect(selectSidebarForm(get())).toBe('docked');
    get().setWindowWidth(1200 + 319);
    expect(selectSidebarForm(get())).toBe('card');
    get().closeRightPanel();
    expect(selectSidebarForm(get())).toBe('docked');
  });

  it('counts the graph column on the Commits screen (1560 with the defaults)', () => {
    setup({ windowWidth: 1480 });
    expect(selectSidebarForm(get())).toBe('docked');
    get().setView('commits');
    expect(selectSidebarForm(get())).toBe('card');
    get().setWindowWidth(1560);
    expect(selectSidebarForm(get())).toBe('docked');
  });

  it('holds the shape while a column is dragged, and judges afresh when the drag ends', () => {
    // Commits, open, in a window 1480 wide: 1480 - 80 - 320 - 360 < 800, a card.
    setup({ windowWidth: 1480, view: 'commits' });
    expect(selectSidebarForm(get())).toBe('card');
    get().beginColumnDrag();
    get().setCommitGraphWidth(240); // 1480 - 80 - 320 - 240 = 840: it could dock now
    expect(selectSidebarForm(get())).toBe('card');
    get().endColumnDrag();
    expect(selectSidebarForm(get())).toBe('docked');
  });

  it('holds a docked sidebar too, and never persists the hold, the window width or a card', () => {
    setup({});
    get().beginColumnDrag();
    get().setWindowWidth(NARROW);
    expect(selectSidebarForm(get())).toBe('docked');
    const saved = partializeAppState(get());
    expect(saved).not.toHaveProperty('columnDragCanDock');
    expect(saved).not.toHaveProperty('windowWidth');
    get().endColumnDrag();
    expect(selectSidebarForm(get())).toBe('card');
  });

  // docs/design.md §13「幅が足りない Split は一時的に Unified にする」 (Issue #988)
  describe('the shown diff layout', () => {
    it('is Unified while a Split would overlay the sidebar, and the saved value stays Split', () => {
      setup({ windowWidth: 1199, selectedSessionId: 1 });
      expect(selectShownDiffLayout(get())).toBe('unified');
      expect(get().diffLayout).toBe('split');
      expect(selectSidebarForm(get())).toBe('docked'); // Unified's 400px fits
      get().setWindowWidth(1200);
      expect(selectShownDiffLayout(get())).toBe('split');
    });

    it('is Split with the panel closed or no session open', () => {
      setup({ windowWidth: 900, selectedSessionId: 1 });
      get().closeSidebar();
      expect(selectShownDiffLayout(get())).toBe('split');
      get().openSidebarPanel('files');
      expect(selectShownDiffLayout(get())).toBe('unified');
      get().setSelectedSessionId(null);
      expect(selectShownDiffLayout(get())).toBe('split');
    });

    it('is held during a column drag and judged afresh at the end', () => {
      setup({ windowWidth: 1400, view: 'commits', selectedSessionId: 1 });
      expect(selectShownDiffLayout(get())).toBe('unified');
      get().beginColumnDrag();
      get().setWindowWidth(2000); // Split would fit now, but the drag holds both answers
      expect(selectShownDiffLayout(get())).toBe('unified');
      expect(selectSidebarForm(get())).toBe('docked');
      get().endColumnDrag();
      expect(selectShownDiffLayout(get())).toBe('split');
    });

    it('does not reset the view state when the shown layout changes by itself, and saving Unified in that state resets nothing', () => {
      const gap = new Map([['a.ts', { version: null, ranges: [] }]]) as unknown as ReturnType<typeof get>['gapExpanded'];
      setup({ windowWidth: 1000, selectedSessionId: 1 });
      useAppStore.setState({ gapExpanded: gap });
      expect(selectShownDiffLayout(get())).toBe('unified');
      get().setWindowWidth(2000);
      expect(get().gapExpanded).toBe(gap);
      get().setWindowWidth(1000);
      get().setDiffLayout('unified'); // the toggle in the temporary state
      expect(get().diffLayout).toBe('unified');
      expect(get().gapExpanded).toBe(gap);
      get().setWindowWidth(2000);
      expect(selectShownDiffLayout(get())).toBe('unified'); // the temporary state ended
      get().setDiffLayout('split'); // a real switch resets
      expect(get().gapExpanded).not.toBe(gap);
    });
  });
});

describe('selectFrontDialogOpen', () => {
  const none = { cliErrors: [], approveCloseOpenFor: null };
  it('is false with no front dialog open', () => {
    expect(selectFrontDialogOpen(none)).toBe(false);
  });
  it('is true while the serp errors dialog is up', () => {
    expect(selectFrontDialogOpen({ ...none, cliErrors: [{ target: '/a', message: 'boom' }] })).toBe(true);
  });
});

describe('the chat send key (docs/design.md §47)', () => {
  const current = useAppStore.getState();

  it('is off by default, saved, and restored (an older storage without it keeps the default)', () => {
    expect(current.chatCmdEnterToSend).toBe(false);
    expect(partializeAppState({ ...current, chatCmdEnterToSend: true }).chatCmdEnterToSend).toBe(true);
    expect(mergeAppState({ chatCmdEnterToSend: true }, current).chatCmdEnterToSend).toBe(true);
    expect(mergeAppState({}, current).chatCmdEnterToSend).toBe(false);
    expect(mergeAppState({ chatCmdEnterToSend: 'x' as never }, current).chatCmdEnterToSend).toBe(false);
  });
});

describe('the right panel state (docs/design.md §47)', () => {
  const current = useAppStore.getState();

  it('is saved: the open tab, the last one and the width', () => {
    const saved = partializeAppState({ ...current, rightPanelTab: 'claude', rightPanelWidth: 500 });
    expect(saved.rightPanelTab).toBe('claude');
    expect(saved.rightPanelWidth).toBe(500);
  });

  it('an older storage with neither key keeps the defaults (closed, 420px)', () => {
    const merged = mergeAppState(migrateAppState({ diffPalette: 'pd' }, 9), current);
    expect(merged.rightPanelTab).toBeNull();
    expect(merged.rightPanelWidth).toBe(420);
  });

  it('restores a saved open tab and clamps a bad width', () => {
    expect(mergeAppState({ rightPanelTab: 'claude', rightPanelWidth: 500 }, current)).toMatchObject({ rightPanelTab: 'claude', rightPanelWidth: 500 });
    expect(mergeAppState({ rightPanelWidth: 10 }, current).rightPanelWidth).toBe(320);
    expect(mergeAppState({ rightPanelWidth: 99999 }, current).rightPanelWidth).toBe(960);
    expect(mergeAppState({ rightPanelWidth: 'x' as never }, current).rightPanelWidth).toBe(420);
  });

  it('anything but a tab name or null restores closed', () => {
    expect(mergeAppState({ rightPanelTab: 'yes' as never }, current).rightPanelTab).toBeNull();
    expect(mergeAppState({ rightPanelTab: true as never }, current).rightPanelTab).toBeNull();
  });

  it('setRightPanelWidth clamps', () => {
    useAppStore.getState().setRightPanelWidth(1);
    expect(useAppStore.getState().rightPanelWidth).toBe(320);
    useAppStore.getState().setRightPanelWidth(420);
  });

});

describe('the pending mark (docs/design.md §10 "待っている間の印")', () => {
  const mark = (seq: number) => ({ seq, surface: 'diff' as const, path: 'a.ts', line: 1, side: 'right' as const, start: 0, end: 3, commit: null });

  afterEach(() => {
    vi.useRealTimers();
    useAppStore.setState({ pendingMark: null });
  });

  it('shows after PENDING_MARK_DELAY_MS and only for the same click', () => {
    vi.useFakeTimers();
    useAppStore.getState().beginPendingMark(mark(1));
    expect(useAppStore.getState().pendingMark?.visible).toBe(false);
    vi.advanceTimersByTime(PENDING_MARK_DELAY_MS);
    expect(useAppStore.getState().pendingMark?.visible).toBe(true);
    useAppStore.getState().beginPendingMark(mark(2));
    useAppStore.getState().clearPendingMark(1);
    expect(useAppStore.getState().pendingMark?.seq).toBe(2);
    useAppStore.getState().clearPendingMark(2);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('gives up waiting for a Usages root after PENDING_PREPARING_TIMEOUT_MS', () => {
    vi.useFakeTimers();
    useAppStore.getState().beginPendingMark(mark(3));
    useAppStore.getState().awaitUsagesRoot(3);
    vi.advanceTimersByTime(PENDING_PREPARING_TIMEOUT_MS - 1);
    expect(useAppStore.getState().pendingMark?.waitingUsages).toBe(true);
    vi.advanceTimersByTime(1);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('an Option+click still shows its mark when it starts waiting for the Usages root early', () => {
    vi.useFakeTimers();
    useAppStore.getState().beginPendingMark(mark(7));
    useAppStore.getState().awaitUsagesRoot(7);
    vi.advanceTimersByTime(PENDING_MARK_DELAY_MS);
    expect(useAppStore.getState().pendingMark?.visible).toBe(true);
    expect(useAppStore.getState().pendingMark?.waitingUsages).toBe(true);
  });

  it('a newer click is not given up by an older click\'s Usages timer', () => {
    vi.useFakeTimers();
    useAppStore.getState().beginPendingMark(mark(4));
    useAppStore.getState().awaitUsagesRoot(4);
    useAppStore.getState().beginPendingMark(mark(5));
    vi.advanceTimersByTime(PENDING_PREPARING_TIMEOUT_MS * 2);
    expect(useAppStore.getState().pendingMark?.seq).toBe(5);
  });

  it('clearPendingMarkIn only touches its own place', () => {
    useAppStore.getState().beginPendingMark(mark(6));
    useAppStore.getState().clearPendingMarkIn({ surface: 'peek' });
    useAppStore.getState().clearPendingMarkIn({ surface: 'diff', path: 'b.ts' });
    expect(useAppStore.getState().pendingMark?.seq).toBe(6);
    useAppStore.getState().clearPendingMarkIn({ surface: 'diff', path: 'a.ts' });
    expect(useAppStore.getState().pendingMark).toBeNull();
  });
});

// Issue #1167 (docs/design.md §68 「画面」): the Develop screen's right panel is saved apart from the Review sidebar's
// (`sidebarPanel`), closed on a fresh install; persist version 14.
describe('the Develop right panel state (docs/design.md §68)', () => {
  const reset = () =>
    useAppStore.setState({
      developPanel: null,
      developLastPanel: 'reviewers',
      developPanelWidth: 360,
      sidebarPanel: 'files',
      sidebarLastPanel: 'files',
    });
  beforeEach(reset);
  afterEach(reset);

  it('starts closed, with Details as the panel b opens and a 360px width', () => {
    const initial = useAppStore.getInitialState();
    expect(initial.developPanel).toBeNull();
    expect(initial.developLastPanel).toBe('reviewers');
    expect(initial.developPanelWidth).toBe(360);
    expect(initial.developPanelAvailable).toBe(false);
    expect(initial.developDeleteRequest).toBeNull();
  });

  it('a rail icon opens, switches and closes, remembering the last panel, and leaves the Review sidebar alone', () => {
    const s = () => useAppStore.getState();
    s().toggleDevelopPanel('checks', s().developPanel);
    expect(s()).toMatchObject({ developPanel: 'checks', developLastPanel: 'checks' });
    s().toggleDevelopPanel('conversation', 'checks');
    expect(s()).toMatchObject({ developPanel: 'conversation', developLastPanel: 'conversation' });
    s().toggleDevelopPanel('conversation', 'conversation');
    expect(s()).toMatchObject({ developPanel: null, developLastPanel: 'conversation' });
    expect(s()).toMatchObject({ sidebarPanel: 'files', sidebarLastPanel: 'files' });
  });

  // docs/design.md §69
  it('b with the saved panel drawn closed (Files while the chat shows) opens one that is drawn, not just clears the saved value', () => {
    const s = () => useAppStore.getState();
    useAppStore.setState({ developPanel: 'files', developLastPanel: 'files', developPanelsShown: ['reviewers', 'conversation', 'checks'] });
    s().toggleDevelopPanelOpen();
    expect(s().developPanel).toBe('reviewers');
    s().toggleDevelopPanelOpen();
    expect(s().developPanel).toBeNull();
    // The last panel when it is drawn.
    useAppStore.setState({ developLastPanel: 'checks' });
    s().toggleDevelopPanelOpen();
    expect(s().developPanel).toBe('checks');
    // A saved panel hidden while the changes show is drawn as Files: `b` closes it.
    useAppStore.setState({ developPanel: 'checks', developPanelsShown: ['files', 'calls', 'callers'] });
    s().toggleDevelopPanelOpen();
    expect(s().developPanel).toBeNull();
    useAppStore.setState({ developPanelsShown: [...DEVELOP_PANEL_ORDER] });
  });

  it('b opens the last panel and closes the open one; the card\'s Esc only closes', () => {
    const s = () => useAppStore.getState();
    useAppStore.setState({ developLastPanel: 'checks' });
    s().toggleDevelopPanelOpen();
    expect(s().developPanel).toBe('checks');
    s().toggleDevelopPanelOpen();
    expect(s().developPanel).toBeNull();
    s().toggleDevelopPanel('conversation', null);
    s().closeDevelopPanel();
    expect(s()).toMatchObject({ developPanel: null, developLastPanel: 'conversation' });
  });

  it('clamps the width to 200 to 600 when set (and to the limit the resizer passes)', () => {
    const s = () => useAppStore.getState();
    s().setDevelopPanelWidth(50);
    expect(s().developPanelWidth).toBe(200);
    s().setDevelopPanelWidth(9999);
    expect(s().developPanelWidth).toBe(600);
    s().setDevelopPanelWidth(550, 420);
    expect(s().developPanelWidth).toBe(420);
  });

  it('persists the panel, the last panel and the width', () => {
    useAppStore.getState().toggleDevelopPanel('checks', null);
    useAppStore.getState().setDevelopPanelWidth(300);
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted).toMatchObject({ developPanel: 'checks', developLastPanel: 'checks', developPanelWidth: 300 });
    expect(persisted).not.toHaveProperty('developPanelAvailable');
    expect(persisted).not.toHaveProperty('developDeleteRequest');
    expect(persisted).not.toHaveProperty('mergeSessionId');
    expect(persisted).not.toHaveProperty('prActionRequest');
  });

  it('validates what it restores; a store without them is closed with the defaults (version 13 migrates as it is)', () => {
    const current = useAppStore.getState();
    const restored = mergeAppState({ developPanel: 'conversation', developLastPanel: 'checks', developPanelWidth: 420 }, current);
    expect(restored).toMatchObject({ developPanel: 'conversation', developLastPanel: 'checks', developPanelWidth: 420 });
    // Threads is not Develop's; Files, Calls and Usages are (§69), whichever of them was open.
    const bad = mergeAppState({ developPanel: 'threads', developLastPanel: 'sidebar', developPanelWidth: 9999 }, current);
    expect(bad).toMatchObject({ developPanel: null, developLastPanel: 'reviewers', developPanelWidth: 600 });
    expect(mergeAppState({ developPanel: 'files', developLastPanel: 'callers' }, current)).toMatchObject({ developPanel: 'files', developLastPanel: 'callers' });
    const worse = mergeAppState({ developPanel: 3, developPanelWidth: 'wide' }, current);
    expect(worse).toMatchObject({ developPanel: null, developPanelWidth: 360 });
    const migrated = migrateAppState({ selectedSessionId: 3 }, 13);
    const merged = mergeAppState(migrated, current);
    expect(merged).toMatchObject({ selectedSessionId: 3, developPanel: null, developLastPanel: 'reviewers', developPanelWidth: 360 });
  });
});

// Issue #1093 (docs/design.md §59): the Develop mode's saved state. `appMode`, `developSessionId` and
// `developListWidth` came with persist version 11.
describe('the Develop mode state (docs/design.md §59)', () => {
  beforeEach(() => {
    useAppStore.setState({ appMode: 'review', developSessionId: null, selectedSessionId: null, developListWidth: 260 });
  });

  it('starts in the Review mode with no Develop worktree and a 260px list', () => {
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.developSessionId).toBeNull();
    expect(s.developListWidth).toBe(260);
  });

  it('persists the mode, the last Develop worktree and the list width', () => {
    useAppStore.getState().setAppMode('develop');
    useAppStore.getState().setDevelopSessionId(7);
    useAppStore.getState().setDevelopListWidth(300);
    const persisted = partializeAppState(useAppStore.getState());
    expect(persisted.appMode).toBe('develop');
    expect(persisted.developSessionId).toBe(7);
    expect(persisted.developListWidth).toBe(300);
  });

  it('migrates a version-10 store as it is: the new keys come from the defaults', () => {
    const migrated = migrateAppState({ selectedSessionId: 3, sidebarWidth: 300 }, 10);
    expect(migrated.selectedSessionId).toBe(3);
    const merged = mergeAppState(migrated, useAppStore.getState());
    expect(merged.selectedSessionId).toBe(3);
    expect(merged.appMode).toBe('review');
    expect(merged.developSessionId).toBeNull();
    expect(merged.developListWidth).toBe(260);
  });

  it('restores a saved Develop state, and validates what it restores', () => {
    const current = useAppStore.getState();
    const restored = mergeAppState({ appMode: 'develop', developSessionId: 12, developListWidth: 320 }, current);
    expect(restored.appMode).toBe('develop');
    expect(restored.developSessionId).toBe(12);
    expect(restored.developListWidth).toBe(320);
    const bad = mergeAppState({ appMode: 'nope', developSessionId: -1, developListWidth: 9999 }, current);
    expect(bad.appMode).toBe('review');
    expect(bad.developSessionId).toBeNull();
    expect(bad.developListWidth).toBe(480);
    const worse = mergeAppState({ developSessionId: 'x', developListWidth: 'wide' }, current);
    expect(worse.developSessionId).toBeNull();
    expect(worse.developListWidth).toBe(260);
  });

  it('keeps the last chat with the worktree (version 13), validates it, and a pick without a chat clears it', () => {
    const s = useAppStore.getState();
    s.setDevelopChat(7, 71);
    expect(partializeAppState(useAppStore.getState()).developChatId).toBe(71);
    expect(useAppStore.getState().developSessionId).toBe(7);
    useAppStore.getState().setDevelopSessionId(8);
    expect(useAppStore.getState().developChatId).toBeNull();
    useAppStore.getState().setDevelopChat(7, 71);
    useAppStore.getState().openSessionInDevelop(9);
    expect(useAppStore.getState().developChatId).toBeNull();
    const current = useAppStore.getState();
    // A version-12 store has none: the default; a bad value is dropped.
    expect(mergeAppState(migrateAppState({ developSessionId: 3 }, 12), current).developChatId).toBeNull();
    expect(mergeAppState({ developSessionId: 3, developChatId: 31 }, current).developChatId).toBe(31);
    expect(mergeAppState({ developChatId: -1 }, current).developChatId).toBeNull();
    expect(mergeAppState({ developChatId: 'x' }, current).developChatId).toBeNull();
  });

  it('each mode comes back to the session it had: the two selections are apart', () => {
    const s = useAppStore.getState();
    s.setSelectedSessionId(5);
    s.setAppMode('develop');
    s.setDevelopSessionId(9);
    s.setAppMode('review');
    expect(useAppStore.getState().selectedSessionId).toBe(5);
    s.setAppMode('develop');
    expect(useAppStore.getState().developSessionId).toBe(9);
    expect(useAppStore.getState().selectedSessionId).toBe(5);
  });

  it('openSessionInDevelop sets the Develop session and mode and leaves the Review selection alone', () => {
    useAppStore.setState({ appMode: 'review', selectedSessionId: 5, selectedSessionAt: 123, developSessionId: null, developOpenNonce: 0 });
    useAppStore.getState().openSessionInDevelop(21);
    const after = useAppStore.getState();
    expect(after.appMode).toBe('develop');
    expect(after.developSessionId).toBe(21);
    expect(after.developOpenNonce).toBe(1);
    expect(after.selectedSessionId).toBe(5);
    expect(after.selectedSessionAt).toBe(123);
    // The screen's own picks do not count as an open from outside.
    after.setDevelopSessionId(22);
    expect(useAppStore.getState().developOpenNonce).toBe(1);
  });

  it('openChatInDevelop opens that chat of the session in Develop (Issue #1331) and moves the open count', () => {
    useAppStore.setState({ appMode: 'review', selectedSessionId: 5, developSessionId: null, developChatId: null, developOpenNonce: 0 });
    useAppStore.getState().openChatInDevelop(21, 77);
    const after = useAppStore.getState();
    expect([after.appMode, after.developSessionId, after.developChatId, after.developOpenNonce, after.selectedSessionId]).toEqual(['develop', 21, 77, 1, 5]);
  });

  it('opening a session from outside (`?session=`, a CLI / Orca open) goes to the Review mode', () => {
    const s = useAppStore.getState();
    s.setAppMode('develop');
    s.setDevelopSessionId(9);
    s.openSessionInReview(21);
    const after = useAppStore.getState();
    expect(after.appMode).toBe('review');
    expect(after.selectedSessionId).toBe(21);
    // The Develop side is left as it was.
    expect(after.developSessionId).toBe(9);
  });
});

describe('Develop changes view (docs/design.md §69)', () => {
  const sel = (path: string | null) => ({ path, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 5 });
  beforeEach(() => {
    useAppStore.setState({
      selectedSessionId: 10,
      view: 'changes',
      savedChanges: null,
      developDiffOpen: false,
      developDiffSaved: null,
      developRanges: {},
      commitCollapsed: {},
      commentDraft: null,
      searchOpen: false,
      searchQuery: '',
      selection: sel('a.ts'),
      declFolds: new Map([['a.ts', new Map()]]),
      history: { entries: [{ path: 'a.ts', decl: null } as never], index: 0 },
    });
  });

  it('starts closed, not persisted', () => {
    expect(useAppStore.getState().developDiffOpen).toBe(false);
    const persisted = partializeAppState(useAppStore.getState()) as Record<string, unknown>;
    expect('developDiffOpen' in persisted).toBe(false);
    expect('developDiffSaved' in persisted).toBe(false);
    expect('developRanges' in persisted).toBe(false);
  });

  it('entering parks Review\'s selection, folds and history and starts empty; leaving puts them back', () => {
    const folds = useAppStore.getState().declFolds;
    useAppStore.getState().setDevelopDiffOpen(true);
    expect(useAppStore.getState().developDiffOpen).toBe(true);
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().declFolds.size).toBe(0);
    expect(useAppStore.getState().history.entries).toHaveLength(0);
    // The changes' own state.
    useAppStore.getState().selectPath('changed.ts');
    useAppStore.setState({ declFolds: new Map([['changed.ts', new Map()]]) });
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState().developDiffOpen).toBe(false);
    expect(useAppStore.getState().selection.path).toBe('a.ts');
    expect(useAppStore.getState().declFolds).toBe(folds);
    expect(useAppStore.getState().history.entries).toHaveLength(1);
    expect(useAppStore.getState().developDiffSaved).toBeNull();
  });

  it('does not write the changes\' state anywhere that survives (each visit starts clean)', () => {
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().selectPath('changed.ts');
    useAppStore.getState().setDevelopDiffOpen(false);
    useAppStore.getState().setDevelopDiffOpen(true);
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().history.entries).toHaveLength(0);
  });

  it('is a no-op when already in the state asked for', () => {
    const before = useAppStore.getState();
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState()).toBe(before);
    useAppStore.getState().setDevelopDiffOpen(true);
    const saved = useAppStore.getState().developDiffSaved;
    useAppStore.getState().setDevelopDiffOpen(true);
    expect(useAppStore.getState().developDiffSaved).toBe(saved);
  });

  it('parks what Review\'s Commits view held, whichever view it was on', () => {
    useAppStore.getState().setView('commits');
    useAppStore.getState().selectPath('commit-file.ts');
    useAppStore.getState().setDevelopDiffOpen(true);
    expect(useAppStore.getState().selection.path).toBeNull();
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState().selection.path).toBe('commit-file.ts');
    expect(useAppStore.getState().view).toBe('commits');
    // Commits' own parked Changes view is untouched by this.
    expect(useAppStore.getState().savedChanges?.selection.path).toBe('a.ts');
  });

  it('does not put Review\'s state back over another session that was opened meanwhile', () => {
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().setSelectedSessionId(11);
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().developDiffSaved).toBeNull();
  });

  it('throws the changes\' own state away when another worktree is shown, and keeps the parked Review state', () => {
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().selectPath('changed.ts');
    useAppStore.setState({ declFolds: new Map([['changed.ts', new Map()]]) });
    useAppStore.getState().setCommitCollapsed('snapshot:base', 'changed.ts', true);
    useAppStore.getState().setCommitCollapsed('abc', 'x.ts', true);
    useAppStore.getState().resetDevelopDiffView();
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().declFolds.size).toBe(0);
    expect(useAppStore.getState().commitCollapsed['snapshot:base']).toBeUndefined();
    expect(useAppStore.getState().commitCollapsed['abc']).toEqual({ 'x.ts': true });
    expect(useAppStore.getState().developDiffSaved?.view.selection.path).toBe('a.ts');
  });

  it('throwing the changes\' state away on another worktree closes its full-file pane and search too', () => {
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.setState({ fullFile: { entries: [{ path: 'c.ts' }], index: 0 } as never, searchOpen: true, searchQuery: 'x' });
    useAppStore.getState().resetDevelopDiffView();
    expect(useAppStore.getState()).toMatchObject({ fullFile: null, searchOpen: false, searchQuery: '' });
    // Review's parked ones are still there for the way out.
    expect(useAppStore.getState().developDiffSaved).not.toBeNull();
  });

  it('closes a search on the way in, and the changes\' own search is closed on the way out (Review\'s comes back)', () => {
    useAppStore.setState({ searchOpen: true, searchQuery: 'foo' });
    useAppStore.getState().setDevelopDiffOpen(true);
    expect(useAppStore.getState().searchOpen).toBe(false);
    expect(useAppStore.getState().searchQuery).toBe('');
    useAppStore.setState({ searchOpen: true, searchQuery: 'bar' });
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState()).toMatchObject({ searchOpen: true, searchQuery: 'foo' });
  });

  it('remembers the picked range per worktree', () => {
    useAppStore.getState().setDevelopRange(1, 'branch');
    useAppStore.getState().setDevelopRange(2, 'unpushed');
    expect(useAppStore.getState().developRanges).toEqual({ 1: 'branch', 2: 'unpushed' });
    const before = useAppStore.getState().developRanges;
    useAppStore.getState().setDevelopRange(1, 'branch');
    expect(useAppStore.getState().developRanges).toBe(before);
  });

  it('parks Review\'s full-file pane and search too, and puts them back', () => {
    const pane = { entries: [{ path: 'a.ts' }], index: 0 } as never;
    useAppStore.setState({ fullFile: pane, searchOpen: true, searchQuery: 'foo' });
    useAppStore.getState().setDevelopDiffOpen(true);
    expect(useAppStore.getState().fullFile).toBeNull();
    expect(useAppStore.getState().searchOpen).toBe(false);
    // The changes' own pane is not carried back.
    useAppStore.setState({ fullFile: { entries: [{ path: 'c.ts' }], index: 0 } as never });
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState().fullFile).toBe(pane);
    expect(useAppStore.getState().searchOpen).toBe(true);
    expect(useAppStore.getState().searchQuery).toBe('foo');
  });

  it('puts Review\'s selection back with a landing (a remembered position, if any, is what stops it, §70)', () => {
    useAppStore.getState().setDevelopDiffOpen(true);
    const nonce = useAppStore.getState().selection.nonce;
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.ts', scroll: true, flash: false });
    expect(useAppStore.getState().selection.nonce).toBeGreaterThan(nonce);
  });

  it('a Review left on Commits lands on its selection when it comes back through the Develop changes', () => {
    useAppStore.getState().setView('commits');
    useAppStore.getState().selectPath('commit-file.ts');
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState().view).toBe('commits');
    expect(useAppStore.getState().selection).toMatchObject({ path: 'commit-file.ts', scroll: true });
  });

  it('leaving the Develop mode puts Review\'s state back in the same update', () => {
    const folds = useAppStore.getState().declFolds;
    useAppStore.setState({ appMode: 'develop' });
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().selectPath('changed.ts');
    const seen: string[] = [];
    const unsubscribe = useAppStore.subscribe((s) => seen.push(`${s.appMode}:${s.developDiffOpen}:${s.selection.path}`));
    useAppStore.getState().setAppMode('review');
    unsubscribe();
    // One update: never Review with the changes' selection.
    expect(seen).toEqual(['review:false:a.ts']);
    expect(useAppStore.getState().declFolds).toBe(folds);
    expect(useAppStore.getState().developDiffSaved).toBeNull();
  });

  it('Open in Review of the same session puts it back too, of another leaves a clean state', () => {
    useAppStore.setState({ appMode: 'develop' });
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().openSessionInReview(10);
    expect(useAppStore.getState()).toMatchObject({ appMode: 'review', developDiffOpen: false });
    useAppStore.setState({ appMode: 'develop', selection: sel('a.ts') });
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().selectPath('changed.ts');
    useAppStore.getState().openSessionInReview(11);
    expect(useAppStore.getState().selectedSessionId).toBe(11);
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().developDiffOpen).toBe(false);
  });

  it('drops the changes\' own state when Review\'s session has changed (nothing of it stays)', () => {
    useAppStore.getState().setDevelopDiffOpen(true);
    useAppStore.getState().selectPath('changed.ts');
    useAppStore.setState({ declFolds: new Map([['changed.ts', new Map()]]), selectedSessionId: 12 });
    useAppStore.getState().setDevelopDiffOpen(false);
    expect(useAppStore.getState().selection.path).toBeNull();
    expect(useAppStore.getState().declFolds.size).toBe(0);
    expect(useAppStore.getState().history.entries).toHaveLength(0);
  });
});

// Issue #1347 (docs/design.md §76): a bot is chosen in the Develop list instead of a worktree row, and never together with one.
describe('developBotId (docs/design.md §76)', () => {
  beforeEach(() => {
    useAppStore.setState({ appMode: 'review', developSessionId: null, developChatId: null, developBotId: null, developCreating: null, developOpenNonce: 0 });
  });

  it('is chosen instead of the worktree row and chat, and the placeholder', () => {
    useAppStore.getState().setDevelopChat(7, 71);
    useAppStore.getState().setDevelopBotId(3);
    let s = useAppStore.getState();
    expect([s.developBotId, s.developSessionId, s.developChatId, s.developCreating]).toEqual([3, null, null, null]);
    useAppStore.getState().selectDevelopCreating('k', 'n', 1);
    useAppStore.getState().setDevelopBotId(3);
    s = useAppStore.getState();
    expect([s.developBotId, s.developCreating]).toEqual([3, null]);
  });

  it('is let go of by every way a worktree is chosen', () => {
    const s = () => useAppStore.getState();
    s().setDevelopBotId(3);
    s().setDevelopSessionId(8);
    expect([s().developBotId, s().developSessionId]).toEqual([null, 8]);
    s().setDevelopBotId(3);
    s().setDevelopChat(7, 71);
    expect([s().developBotId, s().developSessionId, s().developChatId]).toEqual([null, 7, 71]);
    s().setDevelopBotId(3);
    s().selectDevelopCreating('k', 'n', 1);
    expect(s().developBotId).toBeNull();
    s().setDevelopBotId(3);
    s().openSessionInDevelop(9);
    expect([s().developBotId, s().developSessionId, s().appMode, s().developOpenNonce]).toEqual([null, 9, 'develop', 1]);
    s().setDevelopBotId(3);
    s().openChatInDevelop(9, 91);
    expect([s().developBotId, s().developChatId, s().developOpenNonce]).toEqual([null, 91, 2]);
    // A creation that was left and ended: its session is opened, the bot goes.
    s().selectDevelopCreating('k2', 'n', 1);
    s().leaveDevelopCreating();
    s().endDevelopCreating('k2', 12);
    s().setDevelopBotId(null);
    s().returnDevelopCreating();
    expect([s().developBotId, s().developSessionId]).toEqual([null, 12]);
  });

  it('is not let go of by "nothing chosen" (setDevelopSessionId(null)), and letting it go leaves the rest', () => {
    useAppStore.getState().setDevelopBotId(3);
    useAppStore.getState().setDevelopSessionId(null);
    expect(useAppStore.getState().developBotId).toBe(3);
    useAppStore.getState().setDevelopBotId(null);
    expect(useAppStore.getState().developBotId).toBeNull();
    useAppStore.getState().setDevelopSessionId(4);
    useAppStore.getState().setDevelopBotId(null);
    expect(useAppStore.getState().developSessionId).toBe(4);
  });

  it('openBotInDevelop switches to Develop, moves the open count and leaves the Review selection', () => {
    useAppStore.setState({ selectedSessionId: 5, developSessionId: 7, developChatId: 71 });
    useAppStore.getState().openBotInDevelop(3);
    const s = useAppStore.getState();
    expect([s.appMode, s.developBotId, s.developSessionId, s.developChatId, s.selectedSessionId, s.developOpenNonce]).toEqual(['develop', 3, null, null, 5, 1]);
  });

  it('is saved (version 15), validated on restore, and never restored next to a worktree', () => {
    useAppStore.getState().setDevelopBotId(3);
    expect(partializeAppState(useAppStore.getState()).developBotId).toBe(3);
    const current = useAppStore.getState();
    // An older store has none; a bad value is dropped.
    expect(mergeAppState(migrateAppState({ developSessionId: 3 }, 14), current).developBotId).toBeNull();
    expect(mergeAppState({ developBotId: 4 }, current).developBotId).toBe(4);
    expect(mergeAppState({ developBotId: -1 }, current).developBotId).toBeNull();
    expect(mergeAppState({ developBotId: 'x' }, current).developBotId).toBeNull();
    expect(mergeAppState({ developBotId: 2.5 }, current).developBotId).toBeNull();
    expect(mergeAppState({ developBotId: 4, developSessionId: 9 }, current).developBotId).toBeNull();
  });
});

// Issue #1546 (docs/design.md §104): a standalone chat is chosen like a bot: instead of a worktree row or a bot, never with one.
describe('developStandaloneId (docs/design.md §104)', () => {
  beforeEach(() => {
    useAppStore.setState({ appMode: 'review', developSessionId: null, developChatId: null, developBotId: null, developStandaloneId: null, developCreating: null, developOpenNonce: 0 });
  });

  it('is chosen instead of the worktree row, the bot and the placeholder', () => {
    const s = () => useAppStore.getState();
    s().setDevelopChat(7, 71);
    s().setDevelopStandaloneId(3);
    expect([s().developStandaloneId, s().developSessionId, s().developChatId, s().developCreating]).toEqual([3, null, null, null]);
    s().setDevelopBotId(4);
    expect([s().developStandaloneId, s().developBotId]).toEqual([null, 4]);
    s().setDevelopStandaloneId(3);
    expect([s().developStandaloneId, s().developBotId]).toEqual([3, null]);
    s().selectDevelopCreating('k', 'n', 1);
    s().setDevelopStandaloneId(3);
    expect([s().developStandaloneId, s().developCreating]).toEqual([3, null]);
  });

  it('is let go of by every way a worktree or a bot is chosen', () => {
    const s = () => useAppStore.getState();
    s().setDevelopStandaloneId(3);
    s().setDevelopSessionId(8);
    expect([s().developStandaloneId, s().developSessionId]).toEqual([null, 8]);
    s().setDevelopStandaloneId(3);
    s().setDevelopChat(7, 71);
    expect([s().developStandaloneId, s().developSessionId, s().developChatId]).toEqual([null, 7, 71]);
    s().setDevelopStandaloneId(3);
    s().selectDevelopCreating('k', 'n', 1);
    expect(s().developStandaloneId).toBeNull();
    s().setDevelopStandaloneId(3);
    s().openSessionInDevelop(9);
    expect([s().developStandaloneId, s().developSessionId, s().appMode, s().developOpenNonce]).toEqual([null, 9, 'develop', 1]);
    s().setDevelopStandaloneId(3);
    s().openChatInDevelop(9, 91);
    expect([s().developStandaloneId, s().developChatId, s().developOpenNonce]).toEqual([null, 91, 2]);
    s().setDevelopStandaloneId(3);
    s().openBotInDevelop(6);
    expect([s().developStandaloneId, s().developBotId, s().developOpenNonce]).toEqual([null, 6, 3]);
    // A creation that was left and ended: its session is opened, the chat goes.
    s().selectDevelopCreating('k2', 'n', 1);
    s().leaveDevelopCreating();
    s().endDevelopCreating('k2', 12);
    s().setDevelopStandaloneId(null);
    s().returnDevelopCreating();
    expect([s().developStandaloneId, s().developSessionId]).toEqual([null, 12]);
  });

  it('is not let go of by "nothing chosen" (setDevelopSessionId(null)), and letting it go leaves the rest', () => {
    useAppStore.getState().setDevelopStandaloneId(3);
    useAppStore.getState().setDevelopSessionId(null);
    expect(useAppStore.getState().developStandaloneId).toBe(3);
    useAppStore.getState().setDevelopStandaloneId(null);
    expect(useAppStore.getState().developStandaloneId).toBeNull();
    useAppStore.getState().setDevelopSessionId(4);
    useAppStore.getState().setDevelopStandaloneId(null);
    expect(useAppStore.getState().developSessionId).toBe(4);
  });

  it('openStandaloneInDevelop switches to Develop, moves the open count and leaves the Review selection', () => {
    useAppStore.setState({ selectedSessionId: 5, developSessionId: 7, developChatId: 71 });
    useAppStore.getState().openStandaloneInDevelop(3);
    const s = useAppStore.getState();
    expect([s.appMode, s.developStandaloneId, s.developSessionId, s.developChatId, s.selectedSessionId, s.developOpenNonce]).toEqual(['develop', 3, null, null, 5, 1]);
  });

  it('is saved (version 17), validated on restore, and never restored next to a worktree or a bot', () => {
    useAppStore.getState().setDevelopStandaloneId(3);
    expect(partializeAppState(useAppStore.getState()).developStandaloneId).toBe(3);
    const current = useAppStore.getState();
    // An older store has none; a bad value is dropped.
    expect(mergeAppState(migrateAppState({ developSessionId: 3 }, 16), current).developStandaloneId).toBeNull();
    expect(mergeAppState(migrateAppState({ developStandaloneId: 6 }, 16), current).developStandaloneId).toBe(6);
    expect(mergeAppState({ developStandaloneId: 4 }, current).developStandaloneId).toBe(4);
    expect(mergeAppState({ developStandaloneId: -1 }, current).developStandaloneId).toBeNull();
    expect(mergeAppState({ developStandaloneId: 'x' }, current).developStandaloneId).toBeNull();
    expect(mergeAppState({ developStandaloneId: 2.5 }, current).developStandaloneId).toBeNull();
    expect(mergeAppState({ developStandaloneId: 4, developSessionId: 9 }, current).developStandaloneId).toBeNull();
    expect(mergeAppState({ developStandaloneId: 4, developBotId: 9 }, current).developStandaloneId).toBeNull();
  });
});

describe('Develop Files view (docs/design.md §103)', () => {
  beforeEach(() => useAppStore.setState({ developFiles: {} }));

  it('keeps the open file and its scroll offset per worktree, not persisted', () => {
    useAppStore.getState().setDevelopFilesPath(1, 'a.ts');
    useAppStore.getState().setDevelopFilesScroll(1, 'a.ts', 120);
    useAppStore.getState().setDevelopFilesPath(2, 'b.ts');
    expect(useAppStore.getState().developFiles).toEqual({ 1: { path: 'a.ts', scrollTop: 120 }, 2: { path: 'b.ts', scrollTop: 0 } });
    expect('developFiles' in (partializeAppState(useAppStore.getState()) as Record<string, unknown>)).toBe(false);
  });

  it('opening another file starts at the top; opening the same one again changes nothing', () => {
    useAppStore.getState().setDevelopFilesPath(1, 'a.ts');
    useAppStore.getState().setDevelopFilesScroll(1, 'a.ts', 120);
    const before = useAppStore.getState().developFiles;
    useAppStore.getState().setDevelopFilesPath(1, 'a.ts');
    expect(useAppStore.getState().developFiles).toBe(before);
    useAppStore.getState().setDevelopFilesPath(1, 'b.ts');
    expect(useAppStore.getState().developFiles[1]).toEqual({ path: 'b.ts', scrollTop: 0 });
  });

  it('drops the scroll of a file that is no longer the open one', () => {
    useAppStore.getState().setDevelopFilesPath(1, 'b.ts');
    useAppStore.getState().setDevelopFilesScroll(1, 'a.ts', 300);
    expect(useAppStore.getState().developFiles[1]).toEqual({ path: 'b.ts', scrollTop: 0 });
  });
});

describe('Develop Files view: the place and the jump of a note (docs/design.md §103)', () => {
  beforeEach(() => useAppStore.setState({ developFiles: {} }));

  it('keeps the line at the top and the offset into it with the scroll offset', () => {
    useAppStore.getState().setDevelopFilesPath(1, 'a.ts');
    useAppStore.getState().setDevelopFilesScroll(1, 'a.ts', 500, { line: 21, offset: 7 });
    expect(useAppStore.getState().developFiles[1]).toEqual({ path: 'a.ts', scrollTop: 500, top: { line: 21, offset: 7 } });
    const before = useAppStore.getState().developFiles;
    useAppStore.getState().setDevelopFilesScroll(1, 'a.ts', 500, { line: 21, offset: 7 });
    expect(useAppStore.getState().developFiles).toBe(before);
  });

  it('a jump to a range of lines keeps its first line, so all of it is lit; once left, it is not made again', () => {
    useAppStore.getState().setDevelopFilesPath(1, 'a.ts', 14, 12);
    expect(useAppStore.getState().developFiles[1]?.jump).toMatchObject({ line: 14, start: 12 });
    useAppStore.getState().setDevelopFilesPath(1, 'a.ts', 9);
    expect(useAppStore.getState().developFiles[1]?.jump).toMatchObject({ line: 9, start: 9 });
    useAppStore.getState().setDevelopFilesScroll(1, 'a.ts', 10);
    expect(useAppStore.getState().developFiles[1]?.jump).toBeUndefined();
  });
});
