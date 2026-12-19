// Which thread cards the Threads panel is drawing right now (Issue #1580): a thread whose file the diff does not have is drawn only
// there, so while its card is on screen the card holds the reply / edit editor, and the end of the diff must not draw a second one
// (`endOfDiffDraft`). Read off the cards' own mount, not off the store: the panel is mounted even while another panel (or none) is shown.

import { useSyncExternalStore } from 'react';

const counts = new Map<string, number>();
let drawn: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

/** A card of `threadId` is on screen; the returned function says it is gone. */
export function registerThreadsPanelCard(threadId: string): () => void {
  counts.set(threadId, (counts.get(threadId) ?? 0) + 1);
  publish();
  return () => {
    const left = (counts.get(threadId) ?? 1) - 1;
    if (left > 0) counts.set(threadId, left);
    else counts.delete(threadId);
    publish();
  };
}

function publish() {
  drawn = new Set(counts.keys());
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The ids of the thread cards the Threads panel draws. */
export function useThreadsPanelCards(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => drawn);
}
