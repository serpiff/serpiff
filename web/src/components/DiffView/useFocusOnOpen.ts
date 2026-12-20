import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * The `openedNonce` this editor last actually moved focus to — module-
 * level (not a `useRef`/`useState`) because the editor's own DOM node can
 * unmount and remount as the virtualizer scrolls its row in and out of the
 * overscan window; a per-instance ref would forget it ever focused at all
 * on every remount and refocus (stealing focus back, e.g. mid-scroll)
 * every single render. `store.ts`'s `openCommentDraft`/`openReplyDraft`
 * bump `commentDraft.openedNonce` exactly when the reader asked to focus
 * this editor (a fresh "+"/Edit/Reply, or one on the draft that's already
 * open — see those actions' own doc); comparing against this module-level
 * value is what tells a remount "you already focused this one" apart from
 * "the reader just asked for you again".
 */
let lastFocusedNonce = 0;

/**
 * While a kept draft's reveal is waiting for its editor (`revealLanding`), the draft (its `openedNonce`) whose editor was unmounted while
 * it held the focus (the editor moved to another place, e.g. from the tail into the rows once they arrive): the editor that mounts next for the same nonce takes the focus over. Gone 2 s after the
 * unmount, or at the reader's next click, key, wheel, touch or focus elsewhere (a field scrolled out of the virtualizer's window by
 * the reader must not take the focus back when it returns); never matches another draft (another nonce).
 */
let carriedNonce: number | null = null;
let carryTimer: ReturnType<typeof setTimeout> | undefined;
const CARRY_MS = 2000;
const CARRY_DROPPERS = ['focusin', 'pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
/** A key that is only a modifier (it types nothing, so it does not count as the reader's input). */
export function isModifierKey(key: string): boolean {
  return key === 'Shift' || key === 'Meta' || key === 'Control' || key === 'Alt';
}
function onCarryInput(e: Event) {
  if (e.type === 'keydown' && isModifierKey((e as KeyboardEvent).key)) return;
  dropCarry();
}
/** Forgets the carried focus and its listeners and timer (for tests: module state must not leak between them). */
export function resetFocusCarry() {
  revealLanding = false;
  dropCarry();
}
function dropCarry() {
  carriedNonce = null;
  if (carryTimer !== undefined) clearTimeout(carryTimer);
  carryTimer = undefined;
  for (const type of CARRY_DROPPERS) document.removeEventListener(type, onCarryInput, true);
}
/**
 * Whether a kept draft's reveal is waiting for its editor to be drawn (`DiffView`'s `watchMount`, docs/design.md §16 "寄せる途中の
 * フォーカスの持ち越し"). The carry below applies only then; otherwise `editorRefocus` (Issue #1583) is the only thing that hands a
 * focus on. Ending the wait also forgets what was carried (unless `keepCarried`: the editor was just drawn and is about to take it).
 */
let revealLanding = false;
export function setRevealLanding(on: boolean, keepCarried = false) {
  revealLanding = on;
  if (!on && !keepCarried) dropCarry();
}
function startCarry(nonce: number) {
  dropCarry();
  if (!revealLanding) return;
  carriedNonce = nonce;
  carryTimer = setTimeout(dropCarry, CARRY_MS);
  for (const type of CARRY_DROPPERS) document.addEventListener(type, onCarryInput, { capture: true, passive: true });
}

/**
 * Focuses `ref` when the draft was just opened (its `openedNonce` is one not focused yet), not when its row only remounts (see
 * `lastFocusedNonce`). `onOpen` runs at that same moment only (a field that takes the draft over from the place that was pressed, and
 * has to be brought into view: docs/design.md §16 "送り先が消えた下書き"), never for a mere appearance or remount. `spendOnMount`: the
 * nonce the editor mounts with counts as used and does nothing (a field in the diff is already there when it is pressed for).
 */
export function useFocusOnOpen(
  ref: { current: HTMLTextAreaElement | null },
  openedNonce: number | undefined,
  onOpen?: () => void,
  spendOnMount = false,
) {
  const onOpenRef = useRef(onOpen);
  const first = useRef(true);
  useEffect(() => {
    onOpenRef.current = onOpen;
  });
  const nonceRef = useRef(openedNonce);
  useEffect(() => {
    nonceRef.current = openedNonce;
  });
  // Unmounting with the focus in the field: its successor for the same draft takes the focus (a layout cleanup runs before the node goes).
  useLayoutEffect(
    () => () => {
      const el = ref.current;
      if (nonceRef.current === undefined || !el || document.activeElement !== el) return;
      startCarry(nonceRef.current);
    },
    [ref],
  );
  useEffect(() => {
    // A field that was only drawn (not asked for) takes the nonce it comes with as used: the press that made it was answered by
    // something else, and must not scroll or take the focus when this appears later.
    const mounting = first.current;
    first.current = false;
    if (mounting && carriedNonce !== null) {
      const carried = carriedNonce === openedNonce;
      dropCarry();
      if (carried && openedNonce !== undefined) {
        lastFocusedNonce = openedNonce;
        ref.current?.focus({ preventScroll: true });
        return;
      }
    }
    if (spendOnMount && mounting && openedNonce !== undefined) {
      lastFocusedNonce = openedNonce;
      return;
    }
    if (openedNonce === undefined || openedNonce === lastFocusedNonce) return;
    lastFocusedNonce = openedNonce;
    ref.current?.focus({ preventScroll: true });
    onOpenRef.current?.();
  }, [ref, openedNonce, spendOnMount]);
}

