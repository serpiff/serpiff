// A screen on top of the page that the system's "back" closes (docs/design.md §93 「PR の検索」): the narrow screen's PR search
// page. The web has no router and no other `pushState`, so a layer is one history entry pushed while it is `active`; Android's
// back and iOS's edge swipe pop it (a `popstate`), and `onPop` closes the layer. When the layer is closed by the screen
// itself (✕, a choice, Enter) or unmounted, its entry is taken back with `history.back()`, so the next back does not look as if
// it did nothing (or close what is below).
//
// Two races are handled here. StrictMode runs an effect, its cleanup and the effect again at once: the cleanup only
// schedules the `back()` (a macrotask later) and the second run takes the layer over, so one entry is pushed, not two.
// And `history.back()` is asynchronous: a layer opened before the `popstate` of an earlier `back()` has arrived waits for
// it, otherwise that `back()` would pop the new entry. The wait ends when that `popstate` lands where `back()` should land, when one
// lands elsewhere (the user went back too), or after `BACK_WAIT_MS`: nothing is left waiting for good.

import { useEffect, useRef } from 'react';

const STATE_KEY = '__serpiffLayer';

/** How long a push waits for the `popstate` of an earlier `back()` of ours before it gives up waiting: one that never comes, or
 * comes very late (a blocked main thread, a tab throttled in the background). */
const BACK_WAIT_MS = 1500;

// Ids are unique per page load: after a reload (iOS drops a tab and opens it again) the history still holds the entries of the
// old load, and their ids must not be taken for a layer of this one.
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
let seq = 0;

/** `back()` calls of ours whose `popstate` has not arrived yet, oldest first. `below` is the layer id (or `undefined`) of the entry
 * that `back()` lands on: a `popstate` that lands elsewhere is not ours (the user went back too), and the wait is given up. */
interface PendingBack {
  below: unknown;
  timer: ReturnType<typeof setTimeout>;
}
const pendingBacks: PendingBack[] = [];
/** Pushes waiting for the pending `back()`s. */
const afterBacks: (() => void)[] = [];
const popHandlers = new Set<() => void>();
let listening = false;

function flushWaiting() {
  if (pendingBacks.length === 0) afterBacks.splice(0).forEach((f) => f());
}

function giveUpWaiting() {
  pendingBacks.splice(0).forEach((b) => clearTimeout(b.timer));
  flushWaiting();
}

function ensureListener() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('popstate', () => {
    const head = pendingBacks[0];
    if (head !== undefined) {
      if (stateId() === head.below) {
        // Our own `back()` arriving: not the user's, so no layer closes for it.
        clearTimeout(head.timer);
        pendingBacks.shift();
        flushWaiting();
        return;
      }
      // It landed somewhere else: the user went back as well, and ours may never come. Stop waiting.
      giveUpWaiting();
    }
    [...popHandlers].forEach((h) => h());
  });
}

function backOne(below: unknown) {
  const entry: PendingBack = {
    below,
    timer: setTimeout(() => {
      // Given up: a `popstate` that comes later is taken for the user's (it cannot be told apart by where it lands).
      const at = pendingBacks.indexOf(entry);
      if (at >= 0) pendingBacks.splice(at, 1);
      flushWaiting();
    }, BACK_WAIT_MS),
  };
  pendingBacks.push(entry);
  history.back();
}

function stateId(): unknown {
  const s: unknown = history.state;
  return typeof s === 'object' && s !== null ? (s as Record<string, unknown>)[STATE_KEY] : undefined;
}

interface Layer {
  id: string;
  /** The layer id of the entry under this one (`undefined`: not a layer's). */
  below?: unknown;
  /** `waiting`: the push waits for a pending `back()`. */
  phase: 'waiting' | 'pushed' | 'popped' | 'closed';
  teardown?: ReturnType<typeof setTimeout>;
}

/** While `active`, a history entry is pushed for the layer. `onPop` is called when the system's back removes it (the caller then
 * sets `active` false); any other way of becoming inactive, and an unmount, takes the entry back itself. */
export function useHistoryLayer(active: boolean, onPop: () => void): void {
  const onPopRef = useRef(onPop);
  useEffect(() => {
    onPopRef.current = onPop;
  });
  const layerRef = useRef<Layer | null>(null);

  useEffect(() => {
    if (!active) return;
    ensureListener();
    let layer = layerRef.current;
    if (layer !== null && layer.teardown !== undefined) {
      // StrictMode's second run (a false then true within one macrotask): the layer is still ours.
      clearTimeout(layer.teardown);
      layer.teardown = undefined;
    } else {
      const fresh: Layer = { id: `${RUN}-${++seq}`, phase: 'waiting' };
      layer = layerRef.current = fresh;
      const push = () => {
        if (fresh.phase !== 'waiting') return;
        fresh.below = stateId();
        history.pushState({ [STATE_KEY]: fresh.id }, '');
        fresh.phase = 'pushed';
      };
      if (pendingBacks.length > 0) afterBacks.push(push);
      else push();
    }
    const mine = layer;
    const handler = () => {
      if (mine.phase !== 'pushed' || stateId() === mine.id) return;
      mine.phase = 'popped';
      if (layerRef.current === mine) layerRef.current = null;
      onPopRef.current();
    };
    popHandlers.add(handler);
    return () => {
      popHandlers.delete(handler);
      mine.teardown = setTimeout(() => {
        mine.teardown = undefined;
        if (layerRef.current === mine) layerRef.current = null;
        const ours = mine.phase === 'pushed' && stateId() === mine.id;
        mine.phase = 'closed';
        if (ours) {
          backOne(mine.below);
        }
      }, 0);
    };
  }, [active]);
}
