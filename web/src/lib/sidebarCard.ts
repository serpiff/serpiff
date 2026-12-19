// The floating sidebar card's behaviour hooks (docs/design.md §13「並べる・重ねる」, Issue #195),
// mounted by `App.tsx`. What shape the sidebar has is `store.ts`'s `selectSidebarForm`; the pure
// rules are in `sidebarLayout.ts`.

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import { useSetup } from '../api/queries';
import { selectDiffCovered, selectIsNarrow, selectKeysBlockedByDialog, selectMergeLayerOpen, selectSidebarForm, useAppStore } from '../store';
import { isInputBlocked } from './inputBlock';
import type { SidebarForm } from './sidebarLayout';
import { isTypingTarget } from './typingTarget';
import { isVoiceRecording } from './voiceActive';

/** Marks the sidebar's element while it is a floating card. */
export const SIDEBAR_CARD_ATTR = 'data-sidebar-card';

/** What owns an Esc in front of the card: a dialog, a menu, or a popover's listbox
 * (the header's session switcher). Not the Commits graph column, which is itself a listbox
 * (`data-commit-graph`) and the card sits beside it. */
const POPOVER = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]:not([data-commit-graph])';

function inPopover(target: EventTarget | null): boolean {
  return (target instanceof Element && target.closest(POPOVER) !== null) || document.querySelector(POPOVER) !== null;
}

/** Whether the sidebar (its rail, at least) is shown at all: a session is open and the Setup screen is not up
 * (docs/design.md §13「出さない画面」). The saved open/closed is not touched either way. */
export function useSidebarAvailable(): boolean {
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const setup = useSetup();
  // The narrow screen has no sidebar or rail (docs/design.md §92): its list is its own full-screen one.
  const narrow = useAppStore(selectIsNarrow);
  return selectedSessionId !== null && !narrow && !(setup.data !== undefined && !setup.data.ready);
}

/** The sidebar's shape for every reader of it (App, Party Snake, the
 * resizers): the store's `selectSidebarForm`, except 'closed' where no sidebar is shown at all
 * (`useSidebarAvailable`). */
export function useSidebarForm(): SidebarForm {
  const form = useAppStore(selectSidebarForm);
  return useSidebarAvailable() ? form : 'closed';
}

/** Keeps the store's `windowWidth` current. */
export function useSidebarLayoutSync(): void {
  const setWindowWidth = useAppStore((s) => s.setWindowWidth);
  useEffect(() => {
    setWindowWidth(window.innerWidth);
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [setWindowWidth]);
}

/** The sidebar's panel went from shown (docked / card) to closed — by any route: the card's closing, `b`,
 * the rail icon, the screen changing. If focus was inside it (`pairRef`),
 * it goes back to the diff (`[data-diff-scroll]`, as the full-file pane does, §36). Runs in a layout
 * effect, after React has committed `display: none` but before the browser has moved the focus. */
export function useReturnFocusWhenSidebarCloses(
  form: SidebarForm,
  pairRef: RefObject<HTMLElement | null>,
  /** Where focus goes: the diff by default; the Develop screen's right panel returns it to the chat's input (§68). */
  target = '[data-diff-scroll]',
): void {
  const prev = useRef(form);
  useLayoutEffect(() => {
    const before = prev.current;
    prev.current = form;
    if (form !== 'closed' || before === 'closed') return;
    if (pairRef.current?.contains(document.activeElement)) {
      document.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
    }
  }, [form, pairRef, target]);
}

/**
 * Esc closes the card (§13「カードの閉じ方」: the card closes by its button, `b` and Esc only — a
 * click outside it, in the diff, the terminal or the header bar, does not), while `active`.
 * Over the other Esc handlers (the line selection, the full-file pane): in the capture phase, and
 * stopped there. It stands down for what owns the key — a dialog, a menu or a popover's listbox,
 * the modal dialogs' own flags, the loading overlay. It closes also with focus in the graph. In a
 * text field (the field's own handlers get the key first, e.g. a suggestion's editor closing) it
 * closes only if nothing claimed the key.
 */
export function useSidebarCardEscape(active: boolean, close?: () => void): void {
  const closeStoredSidebar = useAppStore((s) => s.closeSidebar);
  // The Develop screen's right panel closes its own saved state (docs/design.md §68).
  const closeSidebar = close ?? closeStoredSidebar;
  // Same list as `GlobalShortcuts`' single-key guard (App.tsx), read at event time.
  const blocked = () => {
    const s = useAppStore.getState();
    return (
      isInputBlocked() ||
      s.helpOpen ||
      s.reviewOpen ||
      s.setupOpen ||
      selectDiffCovered(s) ||
      s.suggestionRunDialogOpen ||
      // The front dialogs and the what's-new dialog: a dialog's own Esc closes it, not the card under it.
      selectKeysBlockedByDialog(s) ||
      s.reviewRequestsOpen ||
      // The merge dialog and the Develop screen's dialogs (docs/design.md §68): their Esc is theirs.
      selectMergeLayerOpen(s) ||
      s.developDialogOpen ||
      // Party Snake's own Esc closes the snake, not the card under its scrim (it listens after this on `window`
      // capture, so it cannot stop this one itself).
      s.partySnakePlaying ||
      // A voice recording's own Esc throws the recording away (docs/design.md §82); the card stays.
      isVoiceRecording()
    );
  };
  useEffect(() => {
    if (!active) return;
    function isCardEscape(e: KeyboardEvent) {
      return e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && !blocked();
    }
    function onCapture(e: KeyboardEvent) {
      if (!isCardEscape(e) || isTypingTarget(e.target) || inPopover(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      closeSidebar();
    }
    function onBubble(e: KeyboardEvent) {
      if (!isCardEscape(e) || e.defaultPrevented || !isTypingTarget(e.target) || inPopover(e.target)) return;
      e.preventDefault();
      closeSidebar();
    }
    window.addEventListener('keydown', onCapture, true);
    window.addEventListener('keydown', onBubble);
    return () => {
      window.removeEventListener('keydown', onCapture, true);
      window.removeEventListener('keydown', onBubble);
    };
  }, [active, closeSidebar]);
}
