// The shared header popover (docs/design.md §49): the panel, its place by the anchor
// (`usePopoverPlacement`, §7) and how it closes (`usePopoverDismiss`). It is rendered only while open
// (`open && <Popover …>`). What goes inside, and the focus when it opens, stay the caller's.

import { useImperativeHandle, useRef } from 'react';
import type { FocusEventHandler, KeyboardEventHandler, ReactNode, Ref, RefObject } from 'react';

import type { PopoverAlign, PopoverSide } from '../../lib/popoverPlacement';
import { usePopoverPlacement } from '../../lib/usePopoverPlacement';
import styles from './Popover.module.css';
import { usePopoverDismiss } from './usePopoverDismiss';

export interface PopoverProps {
  /** The opener: a press on it does not close, and the focus returns to it on close. */
  anchorRef: RefObject<HTMLElement | null>;
  /** What the panel is placed against, when that is not the anchor (a chip's wrapper). */
  positionRef?: RefObject<HTMLElement | null>;
  /** The scrolling body inside the panel, when the caller keeps a fixed header above it. */
  bodyRef?: RefObject<HTMLElement | null>;
  role: 'dialog' | 'menu';
  'aria-label': string;
  /** `wide` 340px (notices); `fit` follows the content, 180px to 320px (settings, menus). */
  width?: 'wide' | 'fit';
  /** `panel` 12px with an 8px gap; `menu` 4px with no gap. */
  padding?: 'panel' | 'menu';
  /** `start` lines up with the anchor's left edge, `end` with its right edge. */
  align?: PopoverAlign;
  /** `below` (default; above when there is no room) or `right` of the anchor, bottoms lined up (a rail button's menu, §49). */
  side?: PopoverSide;
  onClose: () => void;
  /** The anchor scrolled out of view inside a scroller (a nested popover's button in a list). */
  onAnchorScrolledOut?: () => void;
  /** The caller's own keys inside the panel (a menu's arrow keys). */
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  /** Focus leaving the panel or something in it (a menu that closes when the focus goes elsewhere). */
  onBlur?: FocusEventHandler<HTMLDivElement>;
  /** Focus arriving on something in the panel (`e.target`). */
  onFocus?: FocusEventHandler<HTMLDivElement>;
  /** The panel element. */
  ref?: Ref<HTMLDivElement>;
  /** A function gets `close` (`onClose`, then the focus to the anchor), for the ✕ to call. */
  children?: ReactNode | ((close: () => void) => ReactNode);
}

export function Popover({
  anchorRef,
  positionRef,
  bodyRef,
  role,
  'aria-label': ariaLabel,
  width = 'wide',
  padding = 'panel',
  align = 'start',
  side = 'below',
  onClose,
  onAnchorScrolledOut,
  onKeyDown,
  onBlur,
  onFocus,
  ref,
  children,
}: PopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => panelRef.current!, []);
  // Without a `bodyRef` the panel scrolls itself, so the panel is the "body" whose scrolled-out part
  // goes into its natural height (else the height `max-height` shrank it to would be used).
  usePopoverPlacement(panelRef, positionRef ?? anchorRef, bodyRef ?? panelRef, { align, side, onAnchorScrolledOut });
  const close = usePopoverDismiss({ panelRef, anchorRef, onClose });

  return (
    <div
      ref={panelRef}
      className={styles.popover}
      role={role}
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      onFocus={onFocus}
      data-width={width}
      data-padding={padding}
      // With a `bodyRef` the body scrolls under a fixed header; without, the panel scrolls itself.
      data-scroll={bodyRef ? 'body' : 'panel'}
    >
      {typeof children === 'function' ? children(close) : children}
    </div>
  );
}
