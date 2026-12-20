// Shared "briefly highlight, then fade" behavior, used by FileHeader (via
// FileDiffSection), FileTree's file rows and CallsTree's Usages root row: all want the same "user just
// navigated here" tint for the same duration, with the same cleanup-must-
// reset-the-flag fix, so the logic lives once instead of being copied.

import { useEffect, useRef, useState } from 'react';

/** How long a flash stays on, in ms. Matched by the CSS transition timings
 * on the elements that use it (FileHeader.module.css, FileTree.module.css)
 * — a quick fade in, a brief hold, then fade back out. */
export const FLASH_DURATION_MS = 1000;

/** Per-`scope` record of the last `key` that already flashed — see
 * `useFlash`'s `scope`. Module-level on purpose: the whole point is to
 * survive the flashing component unmounting. */
const consumed = new Map<string, unknown>();

/**
 * Returns `true` for {@link FLASH_DURATION_MS} after `active` becomes true,
 * then `false` again — a one-shot highlight, not a durable "is this the
 * selected one" flag.
 *
 * `key` (typically a monotonically bumped nonce alongside the thing being
 * selected) lets the caller force a fresh flash even when `active` was
 * already `true` and stays `true` — e.g. re-clicking the same already-
 * selected file. Passing a different `key` is what makes the effect below
 * re-run (and so restart the timer) in that case; `active` alone wouldn't
 * change value and so wouldn't re-trigger anything on its own.
 *
 * The cleanup always resets `flash` to `false` (not just clearing the
 * timer): if `active`/`key` change again before the timeout fires — e.g.
 * selection moves to a different item — the *next* run's `if (!active)
 * return` skips starting a new flash, but starting one was never what ends
 * an old one. Without the reset here, that would leave this call's `flash`
 * stuck `true` forever once the caller becomes inactive early.
 */
export function useFlash(active: boolean, key: unknown, scope?: string): boolean {
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    if (!active) return;
    // With a `scope`, a given `key` flashes at most once per scope across
    // ALL callers — so a row that unmounts and remounts doesn't re-flash
    // for a key it already flashed for. Today only CallsTree's Usages root
    // row passes one (`'usages-root'`, keyed on `usagesPinNonce`: a fresh
    // Option+click flashes even when the row mounts because of it, a mere
    // remount doesn't). Without a scope, the old behavior: every mount with
    // `active` true flashes.
    if (scope !== undefined) {
      if (consumed.get(scope) === key) return;
      consumed.set(scope, key);
    }
    setFlash(true);
    const timer = setTimeout(() => setFlash(false), FLASH_DURATION_MS);
    return () => {
      clearTimeout(timer);
      setFlash(false);
    };
  }, [active, key, scope]);

  return flash;
}

/**
 * {@link useFlash}'s hold split into the two phases a film that fades out needs
 * (`SplitDiff.module.css`'s `.rowFlash` / `.rowFlashOut` explains why two classes): `'on'` for
 * the hold, then `'out'` for a further 400ms (a transition applies here), then `null`.
 * Used by `SplitDiff.tsx` (the landing flash of a jump) and the full-file pane (docs/design.md
 * §36); `PeekPanel` receives the phase as its `flash` prop.
 */
export function useFlashPhase(active: boolean, key: unknown): 'on' | 'out' | null {
  const hold = useFlash(active, key);
  const [phase, setPhase] = useState<'on' | 'out' | null>(null);
  const prevRef = useRef(false);
  useEffect(() => {
    if (hold) {
      prevRef.current = true;
      // eslint-disable-next-line react/set-state-in-effect
      setPhase('on');
      return;
    }
    if (!prevRef.current) return;
    prevRef.current = false;
    // eslint-disable-next-line react/set-state-in-effect
    setPhase('out');
    const timer = setTimeout(() => setPhase(null), 400);
    return () => clearTimeout(timer);
  }, [hold]);
  return phase;
}
