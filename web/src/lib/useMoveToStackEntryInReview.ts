// What pressing a stack row does in the Review header (docs/design.md §74 「移る（Review）」「選んだあと」): open the PR's session,
// or make it and open it. The popover stays open while that goes on, with a spinner on the pressed row (`AppState.stackMove`),
// and the move closes it (the session changes). Both paths seed the stack cache of the session they open (`seedStackForMove`),
// so its chip does not vanish until its first read is back.

import { useQueryClient } from '@tanstack/react-query';

import { keys, readSessionForOpen } from '../api/queries';
import type { PrStackEntry } from '../api/types';
import { useAppStore } from '../store';
import { OPEN_MODE_READ_MS } from './sessionMode';
import { seedStackForMove } from './stackRows';
import { useCreateAndOpenInReview } from './useCreateAndOpenInReview';

interface MoveArgs {
  /** The session the popover is of, and its repository. */
  sessionId: number;
  repoId: number;
  entry: PrStackEntry;
  /** The PR's session in the list, if there is one (else one is made). */
  existingId: number | undefined;
  /** Called with the id of the session just before it is opened (and not when nothing is opened). */
  beforeOpen: (id: number) => void;
}

export function useMoveToStackEntryInReview() {
  const qc = useQueryClient();
  const createAndOpenInReview = useCreateAndOpenInReview();
  return async function moveToStackEntry({ sessionId, repoId, entry, existingId, beforeOpen }: MoveArgs): Promise<void> {
    const store = useAppStore.getState();
    // One move at a time (the rows are inert meanwhile; this is the same for a press handled before the render).
    if (store.stackMove?.sessionId === sessionId) return;
    const open = (id: number) => {
      seedStackForMove(qc, sessionId, id, entry);
      beforeOpen(id);
      useAppStore.getState().openSessionInReview(id);
    };
    if (existingId !== undefined && qc.getQueryData(keys.session(existingId)) !== undefined) {
      open(existingId);
      return;
    }
    const move = { sessionId, number: entry.number, kind: existingId === undefined ? ('create' as const) : ('switch' as const) };
    store.beginStackMove(move);
    try {
      if (existingId === undefined) {
        await createAndOpenInReview({ repoId, number: entry.number }, 'review', {
          beforeOpen: (id) => {
            seedStackForMove(qc, sessionId, id, entry);
            beforeOpen(id);
          },
        });
        return;
      }
      // The session's info is not in the cache: read it first, with the popover open (a failure or the time limit moves on
      // all the same; the session's own read then shows it).
      let left = false;
      const unsubscribe = useAppStore.subscribe((state) => {
        if (state.appMode !== 'review' || state.selectedSessionId !== sessionId) left = true;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          readSessionForOpen(qc, existingId).catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, OPEN_MODE_READ_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        unsubscribe();
      }
      // Gone to another session or mode even once while waiting: not moved (also when the reader came back).
      if (!left) open(existingId);
    } finally {
      useAppStore.getState().endStackMove(move);
    }
  };
}
