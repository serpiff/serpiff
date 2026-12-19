// What happened to an identifier click after it was made, tracked from `beginIdentifierClick` on
// whether or not a note is visible (docs/design.md §8 「出ない理由を見せる」 ピーク): a scroller
// holding the clicked word scrolled, or the pointer moved more than {@link CLICK_NOTE_MOVE_PX} from the
// click point. Either way the point no longer sits on the word, so the click's later texts go to a toast.
// Kept in a module (the clicked element is a DOM node), not in the store.

/** How far the pointer may drift from the click point. */
export const CLICK_NOTE_MOVE_PX = 32;

/** How long listening goes on after a click (past the 15 s a pending click waits for the server). */
const TRACK_MS = 30_000;

interface Track {
  seq: number;
  point: { x: number; y: number };
  cell: HTMLElement | null;
  moved: boolean;
  scrolled: boolean;
  stop: () => void;
}

let track: Track | null = null;

/** Whether a scroll / wheel on `target` moves the clicked word: the document, or an element holding
 * the clicked cell. An unrelated scroller (a chat panel following its output) does not count. */
export function scrollMovesClick(target: EventTarget | null): boolean {
  if (target === null) return false;
  if (typeof Document !== 'undefined' && target instanceof Document) return true;
  const cell = track?.cell ?? null;
  return cell !== null && target instanceof Node && target.contains(cell);
}

/** Click `seq` has begun at `point` on `cell`: forgets the previous click's track and starts this one's. */
export function startClickTrack(seq: number, point: { x: number; y: number }, cell: HTMLElement | null): void {
  track?.stop();
  const t: Track = { seq, point, cell, moved: false, scrolled: false, stop: () => undefined };
  const onMove = (e: MouseEvent) => {
    if (Math.hypot(e.clientX - point.x, e.clientY - point.y) > CLICK_NOTE_MOVE_PX) t.moved = true;
  };
  const onScroll = (e: Event) => {
    if (scrollMovesClick(e.target)) t.scrolled = true;
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('wheel', onScroll, { capture: true, passive: true });
  const timer = setTimeout(() => t.stop(), TRACK_MS);
  t.stop = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('wheel', onScroll, true);
    clearTimeout(timer);
  };
  track = t;
}

/** Whether click `seq`'s point is no longer on its word (scrolled or the pointer wandered off). */
export function clickMovedAway(seq: number): boolean {
  return track !== null && track.seq === seq && (track.moved || track.scrolled);
}
