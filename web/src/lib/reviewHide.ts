// What the Orca plugin asks of the Review-only page before it closes the tab (docs/design.md §107 「もう一度実行すると閉じる」「ページとのやり取り」):
// `window.__serpiffReview.prepareHide({ focusedSince })` answers with one word, synchronously (`orca eval` may not await). Only a Review-only tab
// has it; a normal browser tab and the app are never asked.

import { sessionEventsStatus } from '../api/events';
import { useAppStore } from '../store';
import type { ConversationEdit } from '../store';
import { flushDrafts, hasUnsavedAttachments } from './chatDrafts';
import { recallDiffPosition, reviewPositionsInMemory } from './diffPosition';
import { isReviewOnly } from './reviewOnly';
import { saveReviewPositions } from './reviewPositions';
import { isModalDialogOpen } from './searchBar';
import { hasRegisteredWork } from './unsentWork';

export type PrepareHideAnswer = 'ok' | 'draft' | 'unfocused' | 'disconnected';

export interface PrepareHideOptions {
  /** epoch ms, or `null` to not look at the focus. */
  focusedSince?: number | null;
}

type StoreState = ReturnType<typeof useAppStore.getState>;

/** The window's focus: now, and when it was last lost. */
const focus = { lostAt: null as number | null };

/**
 * Whether the page holds text typed and not sent, which closing the tab would lose: a comment / reply / edit / question draft on the diff, a follow-up
 * box, the Conversation composer, an open edit of a Conversation item that was changed, the review summary's body. All of them live only in the store's
 * memory (none is saved), so each is lost with the page. An empty (or blank) box does not count, nor an edit box left as it was opened.
 */
export function hasUnsentDraft(state: Pick<StoreState, 'commentDraft' | 'savedChanges' | 'followUpDrafts' | 'conversationDrafts' | 'conversationEdits' | 'reviewDrafts'>): boolean {
  const filled = (text: string | undefined) => text !== undefined && text.trim() !== '';
  // Changes' draft is parked in `savedChanges` while Commits shows.
  if (filled(state.commentDraft?.text) || filled(state.savedChanges?.commentDraft?.text)) return true;
  if (Object.values<string>(state.followUpDrafts).some(filled)) return true;
  if (Object.values<string>(state.conversationDrafts).some(filled)) return true;
  if (Object.values<string>(state.reviewDrafts).some(filled)) return true;
  return Object.values<ConversationEdit | undefined>(state.conversationEdits).some((edit) => edit !== undefined && filled(edit.text) && edit.text !== edit.original);
}

/** `hasUnsentDraft` and the input kept in components' own state or in memory (the list in `unsentWork.ts`, chat attachments), and any modal dialog (merge, Viewed patterns, ...: open means something is being filled in). */
export function holdsUnsentWork(state: Pick<StoreState, 'commentDraft' | 'savedChanges' | 'followUpDrafts' | 'conversationDrafts' | 'conversationEdits' | 'reviewDrafts'>): boolean {
  return hasUnsentDraft(state) || hasRegisteredWork() || hasUnsavedAttachments() || isModalDialogOpen();
}

export interface PrepareHideDeps {
  now: () => number;
  /** Whether the window has the focus right now. */
  hasFocus: () => boolean;
  /** When the window last lost the focus (epoch ms), or `null` if it has not since this page began. */
  lostFocusAt: () => number | null;
  connected: () => boolean;
  /** Whether a session is on screen with its events open: the only state that proves the page's token still works. */
  live: () => boolean;
}

function realDeps(): PrepareHideDeps {
  return {
    now: () => Date.now(),
    hasFocus: () => typeof document !== 'undefined' && document.hasFocus(),
    lostFocusAt: () => focus.lostAt,
    // No subscription (`idle`: no session on screen) says nothing about the server, so it is not a reason to keep the tab.
    connected: () => {
      const status = sessionEventsStatus();
      return status === 'open' || status === 'idle';
    },
    live: () => sessionEventsStatus() === 'open',
  };
}

/** The answer, in the order the plugin relies on: `disconnected`, `unfocused`, `draft`. `ok` saves the session's position first. */
export function prepareHide(options: PrepareHideOptions | undefined, deps: PrepareHideDeps = realDeps()): PrepareHideAnswer {
  if (!deps.connected()) return 'disconnected';
  const since = options?.focusedSince;
  if (typeof since === 'number' && Number.isFinite(since)) {
    const lost = deps.lostFocusAt();
    if (!deps.hasFocus() && !(lost !== null && lost >= since)) return 'unfocused';
  }
  const state = useAppStore.getState();
  if (holdsUnsentWork(state)) {
    state.noteReviewKeptOpen();
    return 'draft';
  }
  // The chat boxes' text is written 500ms after a key; the page may go before that.
  flushDrafts();
  // Every Review session read in this tab, the one on screen last (so it is the newest when the limit cuts).
  const sessionId = state.selectedSessionId;
  if (sessionId !== null) recallDiffPosition(sessionId); // takes a saved one into memory when this tab has none
  const items = reviewPositionsInMemory();
  items.sort((a, b) => Number(a.id === sessionId) - Number(b.id === sessionId));
  saveReviewPositions(items, deps.now());
  return 'ok';
}

export type StatusAnswer = 'connected' | 'draft' | 'disconnected';

/** What the plugin asks before reloading the tab (§107): changes nothing, shows nothing. With no session on screen the token may be an old one, and a
 * reload loses nothing, so that is `disconnected` unless something is unsent. */
export function pageStatus(deps: Pick<PrepareHideDeps, 'connected' | 'live'> = realDeps()): StatusAnswer {
  if (!deps.connected()) return 'disconnected';
  if (holdsUnsentWork(useAppStore.getState())) return 'draft';
  return deps.live() ? 'connected' : 'disconnected';
}

declare global {
  interface Window {
    __serpiffReview?: { prepareHide: (options?: PrepareHideOptions) => PrepareHideAnswer; status: () => StatusAnswer };
  }
}

/** Puts `window.__serpiffReview` up and starts noting when the window loses the focus. Only in a Review-only tab. */
export function installReviewHide(): void {
  if (typeof window === 'undefined' || !isReviewOnly()) return;
  window.addEventListener('blur', () => {
    focus.lostAt = Date.now();
  });
  window.__serpiffReview = {
    prepareHide: (options) => {
      try {
        return prepareHide(options);
      } catch {
        // Not knowing is not "ok": the plugin goes on as before (it switches to the tab).
        return 'disconnected';
      }
    },
    status: () => {
      try {
        return pageStatus();
      } catch {
        return 'disconnected';
      }
    },
  };
}
