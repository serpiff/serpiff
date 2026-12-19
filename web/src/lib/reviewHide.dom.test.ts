// @vitest-environment happy-dom
//
// `window.__serpiffReview.prepareHide` (docs/design.md §107 「ページとのやり取り」): the answer, the order of the checks, what counts as a draft, and the
// position saved before `ok`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureTokenFromUrl } from '../api/token';
import { clearDiffPositions, rememberDiffPosition } from './diffPosition';
import { hasUnsentDraft, holdsUnsentWork, installReviewHide, pageStatus, prepareHide } from './reviewHide';
import { CHAT_DRAFTS_KEY, resetDrafts, writeDraft } from './chatDrafts';
import { clearRegisteredWork } from './unsentWork';
import type { PrepareHideDeps } from './reviewHide';
import { resetReviewOnlyForTest } from './reviewOnly';
import { REVIEW_POSITIONS_KEY, takeSavedReviewPosition } from './reviewPositions';
import { useAppStore } from '../store';

const POSITION = { path: 'src/a.ts', key: 'uline:50:left', offset: -15, print: null };

const deps = (over: Partial<PrepareHideDeps> = {}): PrepareHideDeps => ({
  now: () => Date.now(),
  hasFocus: () => true,
  lostFocusAt: () => null,
  connected: () => true,
  live: () => true,
  ...over,
});
const emptyDrafts = { commentDraft: null, savedChanges: null, followUpDrafts: {}, conversationDrafts: {}, conversationEdits: {}, reviewDrafts: {} };
const commentDraft = (text: string) =>
  ({ subject: 'line', path: 'a.ts', side: 'right', line: 1, text, commentId: null, editThreadId: null, replyToThreadId: null, refreshedSinceOpened: false, mode: 'comment', openedNonce: 1 }) as never;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/?only=review&token=tok');
  captureTokenFromUrl();
  resetReviewOnlyForTest(true);
  clearDiffPositions();
  useAppStore.setState({ ...emptyDrafts, selectedSessionId: 7, toasts: [] });
  clearRegisteredWork();
  resetDrafts();
});
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  resetReviewOnlyForTest();
  delete window.__serpiffReview;
});

describe('hasUnsentDraft', () => {
  it('is false for nothing, for blank boxes and for an edit left as it was opened', () => {
    expect(hasUnsentDraft(emptyDrafts)).toBe(false);
    expect(hasUnsentDraft({ ...emptyDrafts, commentDraft: commentDraft('  \n') })).toBe(false);
    expect(hasUnsentDraft({ ...emptyDrafts, followUpDrafts: { 1: '' }, conversationDrafts: { 7: ' ' }, reviewDrafts: { 7: '' } })).toBe(false);
    expect(hasUnsentDraft({ ...emptyDrafts, conversationEdits: { 7: { itemType: 'comment', itemId: 'c', text: 'same', original: 'same', openedNonce: 1 } } })).toBe(false);
  });

  it.each([
    ['a comment / reply / edit draft', { commentDraft: commentDraft('hello') }],
    ['a follow-up box', { followUpDrafts: { 3: 'why?' } }],
    ['the Conversation composer', { conversationDrafts: { 7: 'hi' } }],
    ['the review body', { reviewDrafts: { 7: 'summary' } }],
    ['a changed edit of a Conversation item', { conversationEdits: { 7: { itemType: 'comment' as const, itemId: 'c', text: 'new', original: 'old', openedNonce: 1 } } }],
  ])('is true for %s', (_name, over) => {
    expect(hasUnsentDraft({ ...emptyDrafts, ...over })).toBe(true);
  });
});

describe('status', () => {
  it('answers connected / draft / disconnected, changing nothing and showing nothing', () => {
    rememberDiffPosition(7, POSITION);
    expect(pageStatus({ connected: () => true, live: () => true })).toBe('connected');
    // No session on screen: the token may be an old one, and a reload loses nothing.
    expect(pageStatus({ connected: () => true, live: () => false })).toBe('disconnected');
    useAppStore.setState({ conversationDrafts: { 7: 'hi' } });
    expect(pageStatus({ connected: () => true, live: () => false })).toBe('draft');
    expect(pageStatus({ connected: () => false, live: () => false })).toBe('disconnected');
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).toBeNull();
  });
});

describe('what else counts', () => {
  it('the draft parked in savedChanges while Commits shows counts', () => {
    expect(hasUnsentDraft({ ...emptyDrafts, savedChanges: { commentDraft: commentDraft('parked') } as never })).toBe(true);
    expect(hasUnsentDraft({ ...emptyDrafts, savedChanges: { commentDraft: commentDraft(' ') } as never })).toBe(false);
  });

  it('chat attachments (memory only) count; chat text alone does not', () => {
    expect(holdsUnsentWork(emptyDrafts)).toBe(false);
    writeDraft('7:1', 'text only', []);
    expect(holdsUnsentWork(emptyDrafts)).toBe(false);
    writeDraft('7:1', 'text', [{ name: 'a.png' } as never]);
    expect(holdsUnsentWork(emptyDrafts)).toBe(true);
  });

  it('an open modal dialog counts', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    expect(holdsUnsentWork(emptyDrafts)).toBe(true);
    dialog.remove();
    expect(holdsUnsentWork(emptyDrafts)).toBe(false);
  });
});

describe('prepareHide', () => {
  it('saves every Review session read in this tab, and the open one survives the limit', () => {
    rememberDiffPosition(3, { ...POSITION, offset: -3 });
    rememberDiffPosition(4, { ...POSITION, offset: -4 });
    rememberDiffPosition(7, POSITION);
    prepareHide({ focusedSince: null }, deps());
    expect(takeSavedReviewPosition(3)).toMatchObject({ offset: -3 });
    expect(takeSavedReviewPosition(4)).toMatchObject({ offset: -4 });
    expect(takeSavedReviewPosition(7)).toEqual(POSITION);
    for (let id = 100; id < 130; id++) rememberDiffPosition(id, POSITION);
    rememberDiffPosition(7, POSITION);
    rememberDiffPosition(129, POSITION);
    prepareHide({ focusedSince: null }, deps());
    expect(takeSavedReviewPosition(7)).toEqual(POSITION);
    expect(takeSavedReviewPosition(100)).toBeNull();
  });

  it('a save the tab did not close for is dropped when the reader moves on, not when the same place is read again; the next hide writes it again', () => {
    rememberDiffPosition(7, POSITION);
    prepareHide({ focusedSince: null }, deps());
    rememberDiffPosition(7, { ...POSITION });
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).not.toBeNull();
    // A glide or a resize while the tab is closing is not reading on.
    rememberDiffPosition(7, { ...POSITION, offset: -20 });
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).not.toBeNull();
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    rememberDiffPosition(7, { ...POSITION, offset: -99 });
    later.mockRestore();
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).toBeNull();
    prepareHide({ focusedSince: null }, deps());
    expect(takeSavedReviewPosition(7)).toMatchObject({ offset: -99 });
  });

  it('writes the chat drafts out before ok (not after the 500ms delay), and not for draft', () => {
    writeDraft('7:1', 'unsent chat text', []);
    expect(localStorage.getItem(CHAT_DRAFTS_KEY)).toBeNull();
    useAppStore.setState({ conversationDrafts: { 7: 'x' } });
    prepareHide({ focusedSince: null }, deps());
    expect(localStorage.getItem(CHAT_DRAFTS_KEY)).toBeNull();
    useAppStore.setState({ conversationDrafts: {} });
    prepareHide({ focusedSince: null }, deps());
    expect(localStorage.getItem(CHAT_DRAFTS_KEY)).toContain('unsent chat text');
  });

  it('ok: saves the current session\'s position first', () => {
    rememberDiffPosition(7, POSITION);
    expect(prepareHide({ focusedSince: null }, deps())).toBe('ok');
    expect(takeSavedReviewPosition(7)).toEqual(POSITION);
  });

  it('ok with nothing remembered writes nothing', () => {
    expect(prepareHide({ focusedSince: null }, deps())).toBe('ok');
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).toBeNull();
  });

  it('checks disconnected, then unfocused, then draft', () => {
    useAppStore.setState({ conversationDrafts: { 7: 'hi' } });
    const lost = deps({ connected: () => false, hasFocus: () => false });
    expect(prepareHide({ focusedSince: 1000 }, lost)).toBe('disconnected');
    expect(prepareHide({ focusedSince: 1000 }, deps({ hasFocus: () => false }))).toBe('unfocused');
    expect(prepareHide({ focusedSince: 1000 }, deps())).toBe('draft');
  });

  it('focusedSince: null does not look at the focus; a number passes while focused or if the focus was lost at or after it', () => {
    expect(prepareHide({ focusedSince: null }, deps({ hasFocus: () => false }))).toBe('ok');
    expect(prepareHide(undefined, deps({ hasFocus: () => false }))).toBe('ok');
    expect(prepareHide({ focusedSince: 1000 }, deps())).toBe('ok');
    expect(prepareHide({ focusedSince: 1000 }, deps({ hasFocus: () => false, lostFocusAt: () => 1000 }))).toBe('ok');
    expect(prepareHide({ focusedSince: 1000 }, deps({ hasFocus: () => false, lostFocusAt: () => 999 }))).toBe('unfocused');
  });

  it('draft shows the toast (once) and saves nothing; the other answers show none', () => {
    rememberDiffPosition(7, POSITION);
    useAppStore.setState({ commentDraft: commentDraft('typing') });
    expect(prepareHide({ focusedSince: null }, deps())).toBe('draft');
    expect(prepareHide({ focusedSince: null }, deps())).toBe('draft');
    expect(useAppStore.getState().toasts.map((t) => t.textKey)).toEqual(['reviewOnly.keptOpenForDraft']);
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).toBeNull();
    useAppStore.setState({ toasts: [] });
    expect(prepareHide({ focusedSince: null }, deps({ connected: () => false }))).toBe('disconnected');
    expect(useAppStore.getState().toasts).toEqual([]);
  });
});

describe('installReviewHide', () => {
  it('puts the function only in a Review-only tab, and it answers a word synchronously', () => {
    resetReviewOnlyForTest(false);
    installReviewHide();
    expect(window.__serpiffReview).toBeUndefined();
    resetReviewOnlyForTest(true);
    installReviewHide();
    const answer = window.__serpiffReview!.prepareHide({ focusedSince: null });
    expect(['ok', 'draft', 'unfocused', 'disconnected']).toContain(answer);
    expect(['connected', 'draft', 'disconnected']).toContain(window.__serpiffReview!.status());
  });

  it('notes when the window loses the focus', () => {
    resetReviewOnlyForTest(true);
    installReviewHide();
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const since = Date.now();
    expect(window.__serpiffReview!.prepareHide({ focusedSince: since })).toBe('unfocused');
    window.dispatchEvent(new Event('blur'));
    expect(window.__serpiffReview!.prepareHide({ focusedSince: since })).toBe('ok');
    expect(window.__serpiffReview!.prepareHide({ focusedSince: Date.now() + 60_000 })).toBe('unfocused');
    hasFocus.mockRestore();
  });
});
