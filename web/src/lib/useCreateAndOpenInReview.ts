// Makes the Review session of a pull request that has none and opens it (docs/design.md §59 「Develop のワークツリーを Review で
// 開く」, §74 「移る（Review）」): `Open in Review` of the Develop header and the stack popover's `Create` row share it. No
// confirmation; the creation is the one of the whole app (`isCreatingSession`), so a second press while one is in flight does nothing.

import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../api/client';
import { isCreatingSession, keys, useCreateReviewSession } from '../api/queries';
import { useT } from '../i18n';
import { useAppStore } from '../store';

/** What a caller can add to the creation. */
export interface CreateAndOpenOptions {
  beforeOpen?: (sessionId: number) => void;
}

/**
 * Returns the function that creates the PR session and opens it in Review. `from` is the mode it was pressed in: when the
 * answer comes and the mode is another one (the reader went elsewhere meanwhile), the session is only left in the Review list
 * and nothing is opened. Pressed in Review (§74), it also stays put when another session has been selected since the press
 * (an existing one a 409 names too); Develop's `Open in Review` has no such check. A 409 (the list was behind: the PR has a session already) reads the list again and opens that
 * session; any other failure is a toast. `beforeOpen` (the stack popover's, §74 「選んだあと」) is called with
 * the id of the session just before it is opened, and not at all when nothing is opened.
 */
export function useCreateAndOpenInReview() {
  const qc = useQueryClient();
  const t = useT();
  const createReviewSession = useCreateReviewSession();
  return async function createAndOpenInReview(target: { repoId: number; number: number }, from: 'develop' | 'review', options: CreateAndOpenOptions = {}): Promise<void> {
    if (isCreatingSession(qc)) return;
    const { pushToast } = useAppStore.getState();
    const selectedAtPress = useAppStore.getState().selectedSessionId;
    const open = (id: number) => {
      options.beforeOpen?.(id);
      useAppStore.getState().openSessionInReview(id);
    };
    // Pressed in Review (§74): having gone to another session or mode even once while waiting is enough not to move, also
    // if the reader came back (a store subscription for the wait only). Develop's R looks at the mode at the end only.
    let left = false;
    const unsubscribe =
      from === 'review'
        ? useAppStore.subscribe((state) => {
            if (state.appMode !== from || state.selectedSessionId !== selectedAtPress) left = true;
          })
        : undefined;
    const stillHere = () => {
      const state = useAppStore.getState();
      return state.appMode === from && (from === 'develop' || (!left && state.selectedSessionId === selectedAtPress));
    };
    try {
      const created = await createReviewSession.mutateAsync({ repo_id: target.repoId, kind: { type: 'pull_request', number: target.number } });
      if (stillHere()) open(created.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.existingSessionId !== undefined) {
        void qc.invalidateQueries({ queryKey: keys.sessions() });
        if (stillHere()) open(err.existingSessionId);
      } else {
        pushToast(t('develop.header.openInReviewFailed', { message: err instanceof Error ? err.message : '' }), 'danger');
      }
    } finally {
      unsubscribe?.();
    }
  };
}
