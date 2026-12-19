import { useEffect } from 'react';

import { isModalDialogOpen } from '../../lib/searchBar';
import { isTypingTarget } from '../../lib/typingTarget';
import { anyModalOpen, useAppStore } from '../../store';
import type { PartySnakeEvent } from '../../api/types';
import { PartySnake } from './PartySnake';

/**
 * The one place `<PartySnake>` ever actually mounts — `App.tsx` renders
 * `<PartySnakeHost />` unconditionally, same as `<ReviewDialog />`/
 * `<HelpOverlay />`, so a play survives whatever TRIGGERED it going away
 * (closing `ReviewDialog`, or the Conversation composer clearing itself
 * after a post — see `store.ts`'s `partySnake`/`playPartySnake` doc).
 *
 * This used to be `ReviewDialog`'s own local state (M4 段階 2, docs/design.md
 * §16 "Party Snake") — pulled up into the store (M4 段階 5 追補, #41) once a
 * SECOND trigger (a posted Conversation comment, docs/design.md §16
 * "投稿欄") needed the same reaction: `ReviewDialog` and
 * `ConversationComposer` now both just call `playPartySnake(event)`, and
 * this is the only thing that reads the result and renders it.
 */
export function PartySnakeHost() {
  const partySnake = useAppStore((s) => s.partySnake);
  const setPartySnakePlaying = useAppStore((s) => s.setPartySnakePlaying);

  // Mirrored into `partySnakePlaying` so `DiffView` can fade its own
  // all-viewed mark out for the duration — see that field's own doc for
  // why this is a separate boolean rather than `DiffView` reading
  // `partySnake !== null` itself (mirroring predates this host; kept
  // as-is rather than churning `DiffView` in the same change that moved
  // this).
  const playing = partySnake !== null;
  useEffect(() => {
    if (!playing) return;
    setPartySnakePlaying(true);
    return () => setPartySnakePlaying(false);
  }, [playing, setPartySnakePlaying]);

  if (!partySnake) return null;

  return <PartySnake key={partySnake.playId} event={partySnake.event} onDone={() => finishPlay(partySnake.event)} />;
}

/**
 * The end of a play (the 3.2s timeout, or the scrim's click / Esc that closes it early).
 * Docs/design.md §16 「Approve の後のセッションの片付け」: an Approve's play ends by opening
 * `ApproveCloseDialog` for the candidate `ReviewDialog` left, unless that session is no longer the
 * open one, the app is no longer in Review (a CLI open request etc. moved it to Develop during the
 * play or while the Approve was being sent, Issue #1620), a modal is up or a text field has focus; then the candidate is dropped. It is dropped
 * by any other play's end too (a Comment posted while the Approve played replaces the play — the
 * Approve's own `onDone` never fires — and a Merge's play is not followed by the question).
 *
 * Decided right here, as the play ends. The click that closes a play is taken by the scrim: it
 * reaches neither a button below, nor any bubble-phase listener, nor the dialog's backdrop (a
 * double-click's second half is dropped by `guardPointerAfterClose`), and Esc is not passed down
 * either, so closing changes no state itself; what a single-key shortcut opened or moved focus to
 * during the play is simply the state at the end.
 */
function finishPlay(event: PartySnakeEvent) {
  const candidate = useAppStore.getState().approveCloseCandidate;
  useAppStore.getState().clearPartySnake();
  useAppStore.getState().setApproveCloseCandidate(null);
  if (event !== 'approve' || candidate === null) return;
  const s = useAppStore.getState(); // after the clears above, not the snapshot from before them
  if (candidate !== s.selectedSessionId || s.appMode !== 'review' || anyModalOpen(s) || isTypingTarget(document.activeElement)) return;
  // Modals whose open state lives in a component are only visible in the DOM (`isModalDialogOpen`).
  if (isModalDialogOpen()) return;
  s.setApproveCloseOpenFor(candidate);
}
