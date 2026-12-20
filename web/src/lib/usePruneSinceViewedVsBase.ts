// Issue #1522 (docs/design.md §6 "前回 Viewed 時点との差分" "トグル"): the store's `from base` overrides
// (`sinceViewedVsBase`) are dropped as soon as the selected session's `/files` stops reporting their unit as
// `since_viewed`: the way for Viewed set without this window's PUT (GitHub's import §16; another window's — both
// only once this window reads `/files` again in Review's Changes, not while Commits is shown or in Develop). A pattern mark (§40) clears its `marked` paths itself, as this does not
// run while Commits is shown or Develop has no `KeyboardNav`. `useSetFileState`'s `onMutate` clears optimistically.

import { useEffect } from 'react';

import type { FileEntry } from '../api/types';
import { useAppStore } from '../store';

/** `files` is the `/files` data of `sessionId`. Does nothing for a read-only source (a commit's or a
 * snapshot's list never has `since_viewed`, and its overrides belong to the session's own diff) or when
 * `sessionId` is not the selected session (the Set is the selected session's, cleared on switching). */
export function usePruneSinceViewedVsBase(sessionId: number, files: FileEntry[] | undefined, readOnly: boolean): void {
  const selected = useAppStore((s) => s.selectedSessionId);
  const prune = useAppStore((s) => s.pruneSinceViewedVsBase);
  useEffect(() => {
    if (readOnly || files === undefined || selected !== sessionId) return;
    prune(files);
  }, [files, readOnly, selected, sessionId, prune]);
}
