// Tracks "has the pointer held still over the SAME identifier for 400ms" —
// docs/design.md §9: "ポインタが同じ識別子の上に HOVER_DWELL_MS 留まった
// ら問い合わせ。離れたら無効化". A hook (not a pure
// lib module like identifier.ts) since it owns React state/timers, but
// deliberately framework-adjacent otherwise: no query/network concerns at
// all, just pointer-to-identifier dwell timing, same separation of
// concerns as `lib/useFlash.ts`.

import { useCallback, useEffect, useRef, useState } from 'react';

import { charIndexFromPoint, identifierAt } from './identifier';
import type { IdentAt } from './identifier';

/** Minimum time between two `onMove` calls actually doing any work — a
 * 100ms throttle on `SplitDiff`'s own `onMouseMove` (a raw
 * `mousemove` can fire far more often than that). */
export const HOVER_MOVE_THROTTLE_MS = 100;

/** How long the pointer must stay over the SAME identifier before
 * `target` is set (docs/design.md §9, `HOVER_DWELL_MS`). */
export const HOVER_DWELL_MS = 400;

/** One identifier the pointer is over (or has settled on) — `side`/`line`
 * identify which of a `DiffRow`'s two lines (or, inside a `PeekPanel`,
 * which synthetic source line) this is on, `ident` the identifier's range
 * within it (`start`/`end` UTF-16, `charStart`/`charEnd` Unicode scalars).
 * Two targets are the "same identifier" (see `sameTarget` below) when
 * all three agree — NOT by object identity, since a fresh object is built
 * on every `onMove` call regardless of whether the pointer actually moved
 * to a different character.
 *
 * `side` is carried through mostly for `HoverTooltip`/call-site bookkeeping
 * — in practice it is always `'right'`: `SplitDiff.tsx`/`PeekPanel.tsx`
 * only ever wire `onMove` up to the RIGHT-side cell of a row (see their
 * own comments on why — a language server answers for the head worktree,
 * and the left side is base/old content it has no notion of at all). */
export interface IdentifierTarget {
  side: 'left' | 'right';
  line: number;
  ident: IdentAt;
}

function sameTarget(a: IdentifierTarget | null, b: IdentifierTarget | null): boolean {
  if (a === null || b === null) return a === b;
  return a.side === b.side && a.line === b.line && a.ident.start === b.ident.start && a.ident.end === b.ident.end;
}

export interface HoverPointer {
  /** The identifier the pointer has dwelled on for `HOVER_DWELL_MS`, or
   * `null` while nothing has settled (including the window right after
   * moving to a new one, before its own timer fires). */
  target: IdentifierTarget | null;
  /** Latest pointer position (viewport coordinates), updated on every
   * throttled move regardless of dwell — a tooltip already showing keeps
   * following the pointer without waiting out a fresh dwell timer. `null`
   * exactly when `target` is `null` (both are cleared together). */
  point: { x: number; y: number } | null;
  /** Called from a diff cell's own `onMouseMove` with everything needed to
   * resolve a char position back to an identifier: which side/line, that
   * line's full text, the cell element itself (for `charIndexFromPoint`),
   * and the raw client coordinates. */
  onMove: (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => void;
  /** Called on `onMouseLeave`, and internally on unmount/scroll — see the
   * hook's own effects below. Call sites attach this to EACH hoverable
   * text cell (`SplitDiff.tsx`'s `Row`, `PeekPanel.tsx`'s `PeekLine`), not
   * only to a container (the grid / a peek's own body) — moving between
   * two ordinary rows re-fires `onMove` for the new cell, which alone is
   * enough to update or clear the target, but a peek card renders INSIDE
   * its parent container (the grid, or — nested — the parent peek's own
   * body), so moving the pointer from a row straight into the card below
   * it never crosses that container's own edge at all. Without a
   * per-cell `onLeave`, a dwell or trailing-edge throttle replay left
   * over from the row just abandoned can complete after the pointer has
   * already moved into the card, popping up a tooltip for an identifier
   * that isn't even on screen there anymore. The container-level
   * `onMouseLeave` stays in place alongside this — harmless, and still
   * the only thing that catches the pointer leaving the pane entirely
   * without crossing any cell. Also clears `dismissedRef` (see
   * `dismiss`'s own doc) — intended: leaving a dismissed identifier and
   * coming back to it later is a fresh hover, not a continuation of the
   * click that dismissed it, so it re-arms normally. */
  onLeave: () => void;
  /** Called when a Ctrl/Cmd+click acts on the identifier under the
   * pointer — the reader has just opened (or closed) a peek for it, so
   * the hover tooltip's job is done and it hides immediately, same as
   * `onLeave`. Unlike `onLeave`, it also forgets that specific identifier
   * so a stray `onMove` right after the click can't bring the tooltip
   * back over it: the caller passes `clicked`, the exact
   * side/line/ident the click resolved to (match it to whatever the same
   * cell would report to `onMove`, so `sameTarget` compares like with
   * like) — NOT left to fall back on whatever the dwell timer had most
   * recently resolved, since that can be `null` or, on a fast
   * sweep-and-click, a neighbouring identifier the leading-edge throttle
   * call happened to land on rather than the one actually clicked.
   *
   * Also cancels the pending TRAILING-EDGE throttle replay (`onMove`'s
   * own comment on it) and drops its saved args: Chrome coalesces
   * `mousemove` events, so the last one dispatched after a quick
   * sweep-and-click often trails the press point by a few pixels: left
   * alone, that replay would fire ~100ms later over a NEIGHBOURING
   * identifier (not the dismissed one, so the guard below wouldn't catch
   * it) and start a fresh dwell there — a tooltip popping up next to the
   * card the click just opened. Cancelling the replay outright removes
   * that path entirely, rather than trying to also cover it in
   * `dismissedRef`.
   *
   * Until the pointer moves onto a genuinely different identifier (or
   * `onLeave` fires), `onMove`s that resolve back to `clicked` are
   * ignored — no `setTarget`, no new dwell timer — after which hovering
   * behaves normally again. */
  dismiss: (clicked?: IdentifierTarget | null) => void;
}

type MoveArgs = Parameters<HoverPointer['onMove']>;

/**
 * `SplitDiff` (the main diff grid) and `PeekPanel` (a peek's own body)
 * each instantiate this independently — hovering inside a peek is
 * unrelated to hovering the row it's anchored to, so there's nothing
 * shared to lift into a store.
 */
export function useHoverIdentifier(): HoverPointer {
  const [target, setTarget] = useState<IdentifierTarget | null>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  // The identifier currently being timed (may differ from `target`, which
  // only updates once the dwell actually completes) — a ref, not state,
  // since updating it must never itself trigger a render.
  const pendingRef = useRef<IdentifierTarget | null>(null);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The pending TRAILING-EDGE throttle timer (see `onMove` below) — distinct
  // from `dwellTimerRef`, which times the 400ms hover dwell on an already-
  // resolved identifier; this one just re-runs `resolve` once with the
  // latest pointer position after a throttled burst of `mousemove`s.
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMoveRef = useRef(0);
  // The most recent raw args passed to `onMove`, regardless of whether
  // that particular call was throttled away — read back by the trailing
  // timer below so it resolves against where the pointer ACTUALLY ended
  // up, not wherever it was on the leading-edge call that opened the
  // throttle window.
  const latestMoveArgsRef = useRef<MoveArgs | null>(null);
  // Set by `dismiss` to the identifier that was hovered/dwelled at the
  // moment of a Ctrl/Cmd+click — see `HoverPointer.dismiss`'s own doc.
  // Cleared (by `onLeave` or by `resolve` below) as soon as the pointer
  // is confirmed to be over a DIFFERENT identifier, so it only ever
  // suppresses the one click just acted on, never hover in general.
  const dismissedRef = useRef<IdentifierTarget | null>(null);

  const onLeave = useCallback(() => {
    if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
    dwellTimerRef.current = null;
    if (throttleTimerRef.current !== null) clearTimeout(throttleTimerRef.current);
    throttleTimerRef.current = null;
    pendingRef.current = null;
    dismissedRef.current = null;
    latestMoveArgsRef.current = null;
    setTarget(null);
    setPoint(null);
  }, []);

  const dismiss = useCallback((clicked: IdentifierTarget | null = null) => {
    if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
    dwellTimerRef.current = null;
    // Cancel any pending trailing-edge throttle replay too — see
    // `HoverPointer.dismiss`'s own doc on why a coalesced `mousemove`
    // dispatched after the click must not get to `resolve` at all.
    if (throttleTimerRef.current !== null) clearTimeout(throttleTimerRef.current);
    throttleTimerRef.current = null;
    latestMoveArgsRef.current = null;
    dismissedRef.current = clicked ?? pendingRef.current;
    pendingRef.current = null;
    setTarget(null);
    setPoint(null);
  }, []);

  // The actual "resolve this point to an identifier, (re)start the dwell
  // timer if it's a new one" work — pulled out of `onMove` so the
  // trailing-edge timer can re-run exactly this against the LATEST args
  // once the throttle window closes, without duplicating the logic.
  const resolve = useCallback(
    (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => {
      const charIndex = charIndexFromPoint(cellEl, clientX, clientY);
      const ident = charIndex === null ? null : identifierAt(lineText, charIndex);
      if (!ident) {
        onLeave();
        return;
      }

      setPoint({ x: clientX, y: clientY });
      const next: IdentifierTarget = { side, line, ident };
      if (sameTarget(dismissedRef.current, next)) return; // Just dismissed by a click — a twitch on the same one doesn't re-arm.
      dismissedRef.current = null; // Confirmed a different identifier (or the same one mid-dwell below) — dismissal no longer applies.
      if (sameTarget(pendingRef.current, next)) return; // Still dwelling on the same one — nothing to restart.

      if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
      pendingRef.current = next;
      setTarget(null); // Hide any tooltip for the PREVIOUS identifier right away, not just once the new one's dwell finishes.
      dwellTimerRef.current = setTimeout(() => {
        setTarget(next);
      }, HOVER_DWELL_MS);
    },
    [onLeave],
  );

  const onMove = useCallback(
    (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => {
      latestMoveArgsRef.current = [side, line, lineText, cellEl, clientX, clientY];
      const now = performance.now();
      const elapsed = now - lastMoveRef.current;
      if (elapsed >= HOVER_MOVE_THROTTLE_MS) {
        lastMoveRef.current = now;
        resolve(side, line, lineText, cellEl, clientX, clientY);
        return;
      }
      // Trailing edge: a leading-edge call already ran within this
      // window, but THIS call — possibly the last `mousemove` before the
      // pointer comes to rest — would otherwise be dropped on the floor.
      // That's exactly the bug a plain leading-edge-only throttle has:
      // sweep across `a.Foo(bar)` and stop on `bar`, and the leading edge
      // that "won" the throttle window was still over `Foo`, so the
      // tooltip resolves the wrong identifier. Schedule exactly one
      // re-run — reading `latestMoveArgsRef` when it FIRES, not these
      // args — for whenever the window closes; a second/third move
      // arriving before then just updates that ref without scheduling a
      // second timer.
      if (throttleTimerRef.current === null) {
        const remaining = HOVER_MOVE_THROTTLE_MS - elapsed;
        throttleTimerRef.current = setTimeout(() => {
          throttleTimerRef.current = null;
          lastMoveRef.current = performance.now();
          const args = latestMoveArgsRef.current;
          if (args) resolve(...args);
        }, remaining);
      }
    },
    [resolve],
  );

  // Timers must not outlive this hook's own component instance —
  // SplitDiff/PeekPanel mount and unmount with their file's section
  // (collapsed, scrolled out of the virtualizer's overscan window, a
  // peek closed, …), and a dwell/throttle timer firing after that would
  // call `setState` on an unmounted hook instance.
  useEffect(() => {
    return () => {
      if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
      if (throttleTimerRef.current !== null) clearTimeout(throttleTimerRef.current);
    };
  }, []);

  // Scrolling — the diff pane, a peek's own body, or any other scrollable
  // ancestor — moves whatever was under the pointer without moving the
  // pointer itself, so a tooltip/dwell pinned to the last resolved
  // position would otherwise sit over content it no longer describes
  // (wheel-scrolling with the pointer parked). `scroll` doesn't bubble,
  // so this listens during the CAPTURE phase on `window` instead, which
  // still observes every descendant's own scroll — the standard trick for
  // exactly this; `passive: true` since this never calls
  // `preventDefault`.
  useEffect(() => {
    const opts = { capture: true, passive: true } as const;
    window.addEventListener('scroll', onLeave, opts);
    return () => window.removeEventListener('scroll', onLeave, opts);
  }, [onLeave]);

  return { target, point, onMove, onLeave, dismiss };
}

/** Resolves the identifier at a click/hover point in one call — shared by
 * `useHoverIdentifier.onMove` above and the Ctrl/Cmd+click peek handlers
 * in `SplitDiff.tsx`/`PeekPanel.tsx`, which need the exact same
 * point-to-identifier resolution but on a discrete click rather than a
 * dwelling hover. */
export function identifierUnderPoint(cellEl: HTMLElement, lineText: string, clientX: number, clientY: number): IdentAt | null {
  const charIndex = charIndexFromPoint(cellEl, clientX, clientY);
  return charIndex === null ? null : identifierAt(lineText, charIndex);
}
