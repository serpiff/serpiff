// A small timer hook — holds React state/an interval, no query/network of
// its own, so it lives here rather than in `lib/storybook.ts`'s pure
// functions (docs/design.md §1 "共通ルール（web）": "React の state や timer
// を持つものは use*.ts のフックにし、query / network は持ち込まない").

import { useEffect, useState } from 'react';

/**
 * Seconds elapsed since `active` most recently became `true` — `0` while
 * `active` is `false`. Used by `StorybookSideStatus` for the "queued"/
 * "building" rows' own elapsed-time display (docs/design.md §21 "web":
 * "ビルド中は側ごとの状態と経過秒") — the server reports no start
 * timestamp at all (a build can already be `Queued`/`Building` from BEFORE
 * this component ever mounted, e.g. another session/tab kicked it off, or
 * the server itself restarted mid-build), so this only ever measures "how
 * long THIS component has observed it running", not the build's true total
 * duration. Good enough for the reader's own "is this still going" sense,
 * and simplest to implement without server support.
 *
 * Restarts from `0` every time `active` transitions `false` → `true` (a
 * `Retry` after a `failed` state, in particular) — never accumulates across
 * a gap where the side wasn't in progress.
 *
 * Two review rounds shaped this implementation:
 *
 * - No `Date.now()`/ref read during RENDER: an earlier version returned
 *   `Math.floor((Date.now() - ref.current) / 1000)` directly from the hook
 *   body — exactly the "impure call during render" + "ref read during
 *   render" shape oxlint's `react/purity`/`react/refs` rules flag (a render
 *   can run more than once for the same commit under concurrent React, and
 *   the two calls could disagree). This version never calls `Date.now()` at
 *   all — `elapsed` is a plain tick COUNT (`setElapsed((n) => n + 1)` once
 *   per second while active), not a wall-clock delta, so there's nothing
 *   impure to read during render.
 * - No synchronous `setState` inside the effect body itself: a still-earlier
 *   version called `setElapsed(0)` directly in the effect whenever `!active`,
 *   which is exactly what `react/set-state-in-effect` flags (that `setState`
 *   runs synchronously right after the effect's own commit, forcing an
 *   immediate extra render). The `!active` case now needs no state update at
 *   all — the hook simply returns the literal `0` during render instead of
 *   `elapsed` (see the final `return`) — and the one still-legitimate
 *   "restart the count back to 0 the instant `active` flips true" reset
 *   happens during RENDER, not in an effect, via React's own "adjusting
 *   state when a prop changes" pattern (`prevActive` below — same idiom as
 *   `DiffView.tsx`'s `prevConnectionStatus`/`SplitDiff.tsx`'s `prevRows`).
 *   The effect's OWN `setState` call (`setElapsed((n) => n + 1)`) is never
 *   flagged either way — it runs from inside `setInterval`'s callback,
 *   asynchronously, long after the effect itself has returned, not
 *   synchronously as part of running the effect.
 */
export function useElapsedSeconds(active: boolean): number {
  const [elapsed, setElapsed] = useState(0);
  const [prevActive, setPrevActive] = useState(active);
  if (active !== prevActive) {
    setPrevActive(active);
    if (active) setElapsed(0);
  }

  useEffect(() => {
    if (!active) return;
    const interval = setInterval(() => setElapsed((n) => n + 1), 1_000);
    return () => clearInterval(interval);
    // Only re-runs when `active` itself flips — restarting mid-run (e.g. on
    // some unrelated re-render) would be wrong.
  }, [active]);

  return active ? elapsed : 0;
}
