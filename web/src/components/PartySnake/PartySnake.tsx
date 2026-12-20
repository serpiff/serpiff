import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

import type { PartySnakeEvent } from '../../api/types';
import { useT } from '../../i18n';
import type { Key } from '../../i18n/en';
import { isInputBlocked } from '../../lib/inputBlock';
import { useThemedSvgSrc } from '../../lib/themedSvg';
import { useAppStore } from '../../store';
import { useSidebarAvailable, useSidebarForm } from '../../lib/sidebarCard';
import { graphColumnWidth, RAIL_WIDTH } from '../../lib/sidebarLayout';
import styles from './PartySnake.module.css';

/** Total time PartySnake stays mounted before it closes on its own — a
 * 1.6s SVG loop (`docs/logo/generator/reactions.py`'s `DUR`) played twice,
 * per docs/design.md §16 "Party Snake": pop-in at 0.28s, fade starts at
 * 2.8s, fully gone at 3.2s. Same for all three kinds. */
const PLAY_MS = 3200;

/** The reaction image's rendered size: the 200×165 canvas at the scale the
 * snake was tuned at (220 / 175 — the canvas was 175 wide when its size was
 * decided; it grew to fit the comment bubble, the snake did not). */
const IMAGE_W_PX = 251;
const IMAGE_H_PX = 207;

/** How far above the viewport's centre the image is drawn: its own half
 * height, so its bottom edge sits on the centre line (the snake and its
 * confetti above the middle, the caption just below it). That reads as
 * "centred" on a screen whose browser chrome sits above the page — tuned
 * by eye against a crosshair, 2026-09-21. */
const LIFT_PX = IMAGE_H_PX / 2;

/** `ReviewEvent` -> `docs/logo/reactions/*.svg`'s own name (copied into
 * `web/public/reactions/` by `reactions.py`, which also writes
 * `<name>-still.svg` next to each, the SMIL-free variant shown under
 * `prefers-reduced-motion: reduce`) — `approve` plays the confetti
 * variant; the app never shows the plain `approve.svg` (that one is
 * `docs/logo/reactions/`-only, for the standalone logo page). */
const REACTION_FILE: Record<PartySnakeEvent, string> = {
  approve: 'approve-confetti',
  merge: 'approve-confetti',
  comment: 'comment',
  request_changes: 'change-request',
};

/** The caption text, past tense — what the reader just did, in the words of
 * GitHub's own review events (docs/design.md §16 "レビュー送信"); not the
 * review-state words (`common.reviewState.*`), which name a state. */
const CAPTION_TEXT: Record<PartySnakeEvent, Key> = {
  approve: 'party.approve',
  merge: 'party.merge',
  comment: 'party.comment',
  request_changes: 'party.requestChanges',
};

/** The caption's own `data-kind` (PartySnake.module.css) — `request_changes`
 * is abbreviated `cr` to match the mock's own CSS selectors verbatim. */
const CAPTION_KIND: Record<PartySnakeEvent, string> = {
  approve: 'approve',
  merge: 'merge',
  comment: 'comment',
  request_changes: 'cr',
};

/** How long after a click / right-click / middle-click closes the snake the
 * window still swallows pointer events. macOS's default double-click
 * interval is about 500ms and a double-click's second press usually lands
 * within 150–300ms, so 400ms catches it; longer would start eating a
 * deliberate next click. The snake disappears at once either way — only the
 * events are held. */
const CLICK_GUARD_MS = 400;

/** After the last swallowed Esc repeat, how long the held-Esc guard waits
 * for more before giving up (a safety net for a `keyup` that never arrives). */
const HELD_ESC_IDLE_MS = 1000;

/** The events a double-click's (or a click-then-contextmenu's) second half
 * would send to whatever the vanished scrim was covering. `auxclick` is
 * there because cancelling a middle `mousedown` does not cancel the
 * `auxclick` that follows (a Markdown link's `handleAuxClick` underneath
 * would open it externally). */
const GUARDED_POINTER_EVENTS = ['mousedown', 'pointerdown', 'click', 'auxclick', 'dblclick', 'contextmenu'] as const;

/** Swallows the pointer events of a double-click's second half, which would
 * otherwise land on the element the scrim covered the instant it unmounted
 * (docs/design.md §16 "Party Snake"). A click with `detail` 0 did not come
 * from the mouse (Enter / Space on a focused button, a script's
 * `el.click()`) and is let through. A module function, not an effect of the
 * component: it must outlive the unmount that the close causes. */
function guardPointerAfterClose(): void {
  const swallow = (e: Event) => {
    if (e.type === 'click' && (e as MouseEvent).detail === 0) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  for (const type of GUARDED_POINTER_EVENTS) window.addEventListener(type, swallow, true);
  setTimeout(() => {
    for (const type of GUARDED_POINTER_EVENTS) window.removeEventListener(type, swallow, true);
  }, CLICK_GUARD_MS);
}

/** After Esc closes the snake, the held key's auto-repeat keydowns would
 * reach a dialog or card underneath and close it too: swallow `repeat`
 * Escapes until the key is released (`keyup`) or the window loses focus
 * (`blur`: the keyup then goes elsewhere). As a safety net it also gives up
 * `HELD_ESC_IDLE_MS` after the last repeat it swallowed (the timer is
 * re-armed by each), so a repeat that simply stops does not leave it
 * armed. A fresh press afterwards is a different Esc and goes through. */
function guardHeldEscape(): void {
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', stop);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !e.repeat) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    clearTimeout(timer);
    timer = setTimeout(stop, HELD_ESC_IDLE_MS);
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === 'Escape') stop();
  };
  let timer = setTimeout(stop, HELD_ESC_IDLE_MS);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', stop);
}

interface Props {
  event: PartySnakeEvent;
  /** Called once, either when the play timeline finishes on its own
   * (`PLAY_MS`) or when a click on the scrim / Esc closes it early. The
   * caller drops whatever state was keeping this mounted — `PartySnakeHost`
   * clears the store's `partySnake` either way. */
  onDone: () => void;
}

/**
 * The full-screen "reaction" shown after a review is submitted
 * (`ReviewDialog`'s `onSuccess`) — the snake from `docs/logo/reactions/`,
 * one of three SVGs depending on the submitted kind, with an animated
 * caption underneath. See docs/design.md §16 "Party Snake" for the
 * confirmed shape; CSS timings/keyframes are copied from the approved mock.
 *
 * The caller is expected to give this a `key` that changes on every trigger
 * (a play counter) — see docs/design.md §14, "再生は「再生カウンタ」state
 * を `key` にする": remounting from scratch is what makes a rapid re-trigger
 * always restart the animation from 0% rather than jumping mid-timeline.
 */
export function PartySnake({ event, onDone }: Props) {
  const t = useT();
  // `onDone` held in a ref, not a `useEffect` dependency: `ReviewDialog`
  // passes a fresh arrow function on every one of its own re-renders (its
  // `onDone={() => setPartySnake(null)}` prop), and depending on it directly
  // would tear down and re-arm this effect — restarting `PLAY_MS`'s timer
  // and re-attaching the Esc listener — on every such re-render, not just
  // once per play. Updated in its own effect (not during render — React
  // refs aren't meant to be written mid-render) that runs after every
  // render with no dependency array, so by the time the timer/listener
  // below ever actually fire, `onDoneRef.current` is always the latest
  // closure; the timer/listener effect itself still only runs once on
  // mount (`[]`), so they're armed exactly once per `<PartySnake
  // key={...}>` instance.
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });

  useEffect(() => {
    const timer = setTimeout(() => onDoneRef.current(), PLAY_MS);
    // Esc closes it early and is NOT passed on (docs/design.md §16 "Party
    // Snake"): the scrim grays the whole window, so an Esc that also closed
    // the card / dialog underneath would dismiss something the reader can
    // barely see. A `window` capture listener — the earliest place a
    // keydown can be taken short of `LoadingOverlay`'s own (which owns every
    // key while it shows, so this stands aside for it); the dialogs' Esc
    // handlers (`document` capture) and every bubble listener never run once
    // this stops the event. The one other `window` capture Esc handler,
    // `useSidebarCardEscape`, was registered before this one so it runs
    // first: it yields on `partySnakePlaying` itself. IME composition's Esc
    // is left alone, as everywhere else.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || isInputBlocked()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      guardHeldEscape();
      onDoneRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  const caption = t(CAPTION_TEXT[event]);

  // Centred on the diff pane, not the window: the scrim covers the whole
  // window, but the stage (what the snake sits in) starts where
  // the diff does — right of the left rail whenever the rails are shown
  // (`RAIL_WIDTH`, §13「レールと 1 区画ずつの表示」), right of the open panel
  // while it is beside the diff (`SidebarShell.module.css`: the panel is
  // exactly `sidebarWidth` wide, border-box, and the resizer's negative
  // margins net to 0), and
  // right of the Commits graph column (§28) too, which sits left of the
  // diff whatever the sidebar's shape (`App`'s `.graphPair`, exactly
  // `commitGraphWidth` wide for the same reason). Without the sidebar
  // beside the diff (no panel open, or a floating card over it, docs/design.md
  // §13) only the rail is left of the diff on Changes, and on Commits the
  // graph column too. The stage's right edge is the diff's too: left of the
  // right rail (`RAIL_WIDTH`) and of the right panel while it is open (§13,
  // §47) — the width it is drawn at, which `RightPanelSplit` publishes after
  // cutting the saved width to the row (the dock rule counts the panel's
  // constant 320px minimum, but centring wants the real column).
  // Read from the store rather than measured from the DOM so this needs
  // no ref into `App`'s layout; it is the same pane whose centre
  // `AllViewedIcon` sits on (docs/design.md §16 "Party Snake").
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const docked = useSidebarForm() === 'docked';
  const view = useAppStore((s) => s.view);
  const commitGraphWidth = useAppStore((s) => s.commitGraphWidth);
  const railsShown = useSidebarAvailable();
  const rightPanelWidth = useAppStore((s) => s.rightPanelDrawnWidth);
  const right = railsShown ? RAIL_WIDTH + rightPanelWidth : 0;
  const left =
    (railsShown ? RAIL_WIDTH : 0) + (docked ? sidebarWidth : 0) + (railsShown ? graphColumnWidth(view, commitGraphWidth) : 0);

  // Themed the same way as `EmptyMark`/`AllViewedIcon` (`lib/themedSvg.ts`'s
  // own doc), but the stakes are higher here: this `<img>` mounts the
  // instant a review is submitted and plays a ONE-SHOT SMIL loop with no
  // second chance — `lib/applyTheme.ts` prefetches every `reactions/*.svg`,
  // both themes, up front at startup specifically so this `rawSrc` cache
  // hit is already warm by the time a reader gets here, rather than this
  // being the first thing that ever asks for it.
  //
  // Under `prefers-reduced-motion: reduce` it is the `-still.svg` variant
  // instead: SMIL inside an `<img>` can be stopped neither from the page nor
  // by an `@media` rule in the SVG, so the choice has to be the file. Read once
  // at mount (`useState`'s initialiser), not every render: the store
  // subscriptions above re-render this mid-play, and a setting that flipped
  // meanwhile would swap `src` under the playing image. It is remounted
  // (`key`) for every play, so each play reads the setting afresh. Same
  // guard as `HeaderBar`'s own read — no `matchMedia` (jsdom) means the
  // animated one.
  const [reduceMotion] = useState(
    () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const rawSrc = `/reactions/${REACTION_FILE[event]}${reduceMotion ? '-still' : ''}.svg`;
  const src = useThemedSvgSrc(rawSrc);

  // The scrim takes the click (closing, so nothing underneath receives it) and
  // the wheel: it is `position: fixed` outside every scroller, so a wheel over
  // it scrolls nothing and needs no `preventDefault` (React's `onWheel` is
  // passive anyway). `mousedown` is cancelled so the focus stays where it was
  // (a composer's textarea, say) rather than falling to <body>. The pointer
  // events also `stopPropagation`, so the `document` bubble listeners that
  // close a popover / menu on an outside press never see them (the few
  // `document` CAPTURE ones, e.g. DefinitionPicker's, still do). The
  // double-click's second half is held back by `guardPointerAfterClose`;
  // right-click (no menu) and middle-click close it as well.
  const closeByPointer = () => {
    guardPointerAfterClose();
    onDoneRef.current();
  };
  return (
    <div
      className={styles.scrim}
      onClick={(e) => {
        e.stopPropagation();
        closeByPointer();
      }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onAuxClick={(e) => {
        // Middle-click closes too (right-click arrives as `contextmenu` below).
        if (e.button !== 1) return;
        e.stopPropagation();
        closeByPointer();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        closeByPointer();
      }}
    >
      <div className={styles.stage} style={{ left, right }}>
        <div className={styles.art} style={{ transform: `translateY(-${LIFT_PX}px)` }}>
          <img
            src={src ?? rawSrc}
            alt=""
            width={IMAGE_W_PX}
            height={IMAGE_H_PX}
            className={styles.image}
            style={src ? undefined : { visibility: 'hidden' }}
          />
          <div className={styles.caption} data-kind={CAPTION_KIND[event]}>
            <div className={styles.word}>
              {[...caption].map((ch, i) => (
                <span key={i} style={{ '--i': i } as CSSProperties}>
                  {ch}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
