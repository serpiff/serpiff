// Which message box holds the microphone (docs/design.md §82 「実装で決めたこと」): only one box records (or waits for its text) at a
// time, so a second microphone button cannot start another one and an Esc discards only the recording that is there. Also tells
// the page that a recording is going, so the other Esc handlers (the sidebar card's, `useSidebarCardEscape`) leave the key to it.

import { useSyncExternalStore } from 'react';

const holders = new Set<symbol>();
const recording = new Set<symbol>();
const listeners = new Set<() => void>();
let version = 0;

function changed(): void {
  version++;
  for (const l of [...listeners]) l();
}
function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Takes the microphone for `id`; false when another box has it (the same box may take it again). */
export function claimVoice(id: symbol): boolean {
  if (holders.size > 0 && !holders.has(id)) return false;
  if (!holders.has(id)) {
    holders.add(id);
    changed();
  }
  return true;
}

/** Lets it go (and clears the recording mark). */
export function releaseVoice(id: symbol): void {
  const had = holders.delete(id);
  const rec = recording.delete(id);
  if (had || rec) changed();
}

/** Marks whether `id` is recording now. */
export function markRecording(id: symbol, on: boolean): void {
  if (on === recording.has(id)) return;
  if (on) recording.add(id);
  else recording.delete(id);
  changed();
}

/** Whether a recording is going in any box (read at event time by the handlers that would take Esc). */
export function isVoiceRecording(): boolean {
  return recording.size > 0;
}

/** Whether a box other than `id` holds the microphone. */
export function useVoiceHeldElsewhere(id: symbol): boolean {
  useSyncExternalStore(subscribe, () => version);
  return holders.size > 0 && !holders.has(id);
}
