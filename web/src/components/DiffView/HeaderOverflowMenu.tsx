import { Fragment, useEffect, useRef } from 'react';
import type { FocusEvent, KeyboardEvent, ReactNode, RefObject } from 'react';

import { useT } from '../../i18n';
import { menuGroups, type HeaderButtonKey } from '../../lib/headerOverflow';
import { Popover } from '../Popover/Popover';
import styles from './HeaderOverflowMenu.module.css';

/** One row's content — built by `HeaderBar.tsx` (the one place with all of
 * hideViewed/hideComments/history/settings/help state at
 * hand), one per `HeaderButtonKey` this session could ever move. */
export interface OverflowMenuItemContent {
  icon: ReactNode;
  /** The action THIS PRESS performs (docs/design.md §7 "「…」メニュー":
   * "ラベルは押したときの動作" — the same text the button's own `title`
   * carries today, minus the trailing "(h)"-style shortcut hint, since
   * that's `shortcut` below instead). */
  label: string;
  /** `u` / `h` / `c` / `,` / `[` / `]` / `?` — one per row, `HeaderBar.tsx`'s
   * `overflowMenuItems` sets exactly one for every key. */
  shortcut?: string;
  disabled?: boolean;
  /** A move the row started is going on (`aria-busy`). */
  busy?: boolean;
  onSelect: () => void;
  /** Whether pressing this row closes the menu (Settings/Help do; every
   * toggle stays open so several can be pressed in a
   * row). */
  closesMenu: boolean;
  /** Only meaningful when `closesMenu` is true: whether closing should
   * also return focus to the "…" button (review fix n4) — Settings does
   * (it has no popover of its own to grab focus instead), and so do the
   * rows that open a dialog, which then gives the focus back to "…" when
   * it closes (Issue #1054). */
  returnFocusOnClose?: boolean;
}

interface BaseProps {
  /** The "…" button that opened this: `Popover`'s `anchorRef` (a press on
   * it is not an outside one, and the focus returns to it on close). */
  anchorRef: RefObject<HTMLButtonElement | null>;
  /** Rows that belong to the menu itself rather than to a button moved out of the bar (`Setup
   * script…` when there is one, then Setup… and Keyboard shortcuts, docs/design.md §7 「「…」メニュー」): always shown, in a
   * group of their own after the moved buttons, split off by a separator when there are any. */
  extraItems?: OverflowMenuItemContent[];
  /** Plain information above the rows (the narrow screen's Synced time, docs/design.md §92). Not a row: out of the arrow keys. */
  header?: ReactNode;
  onClose: () => void;
}

/** Either buttons moved out of the bar with a row for every key (`HeaderBar`), or none at all (`AppMenuButton`, the
 * Develop and home headers, which have nothing to move) and so no `items`. */
type Props = BaseProps &
  (
    | {
        /** The buttons currently moved out of the header (`OverflowLevelInfo.
         * movedButtons`) — any order; this component re-orders them itself via
         * `menuGroups`. */
        keys: HeaderButtonKey[];
        items: Record<HeaderButtonKey, OverflowMenuItemContent>;
      }
    | { keys: []; items?: undefined }
  );

/**
 * The "…" button's own floating panel (Issue #160 stage 1, docs/
 * design.md §7 "「…」メニュー"): one row per button the header bar has had
 * to move out of the row, in header order, split into the toggle group
 * (`{}` 目 コメント) and the rest (≣ ✓ Open in Develop ⚙) with one separator
 * between them when both are present.
 *
 * Drawn by `Popover` like `SettingsPopover` (docs/design.md §49: `position: fixed`, right-aligned,
 * kept inside the window; Escape or an outside pointerdown closes). The one thing genuinely
 * different here is real ARIA menu semantics (`role="menu"`/`"menuitem"`,
 * arrow-key roving focus) since, unlike Settings' single control group, this
 * can hold up to 12 (9 movable buttons, the stack chip's `≣ 2/3` row among them, `Setup script…`, `Setup…` and Keyboard shortcuts) — every row is a real `<button>` so Enter/Space already
 * work for free; Up/Down/Home/End move focus between them by hand, and a
 * `focusout` past the panel/anchor closes the menu generically (Tab
 * included — see `handlePanelBlur`'s own doc, review fix n3/c3).
 */
export function HeaderOverflowMenu({ anchorRef, keys, items, extraItems = [], header, onClose }: Props) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // Which row last held focus, by KEY (not index — a row's position can
  // shift as OTHER rows move back out to the bar while this stays open,
  // but `HEADER_BUTTON_ORDER` never reorders the ones that remain).
  // `null` until the mount effect below picks a first row.
  const lastFocusedKeyRef = useRef<HeaderButtonKey | null>(null);
  const { toggles, others } = menuGroups(keys);
  const orderedKeys = [...toggles, ...others];

  // Focuses the first enabled row once, on mount — a real ARIA menu opens
  // with focus already inside it.
  useEffect(() => {
    const first = itemRefs.current.find((el) => el !== null && !el.disabled);
    first?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Review fix n2 (then "c3", 2026-09-27): repairs focus whenever `keys`/
  // `items` change while this stays open — a row can become disabled
  // (Back once there's no more history) or vanish outright (the bar
  // widened back out and reclaimed it) without the reader having pressed
  // anything, and the browser drops focus to `<body>` the instant a
  // focused element is disabled or removed. `keys`/`items` are fresh
  // arrays EVERY `HeaderBar` render (not just when a row actually changes
  // disabled/removed), so this only acts when focus has GENUINELY fallen
  // out — never when the reader has focus somewhere else entirely on
  // purpose (Cmd+F search, say): the earlier cut of this fix checked "is
  // focus on some row" and repaired whenever it wasn't, which stole focus
  // back from exactly that case. "Fallen out" is `activeElement` being
  // `<body>`/`null` OR still sitting on one of THIS panel's own rows that
  // has since gone `disabled` (review fix "e2") — Chrome doesn't always
  // blur a focused button the instant `disabled` is set on it, unlike the
  // "removed from the DOM" case, which always does.
  useEffect(() => {
    const active = document.activeElement;
    const activeIsDisabledRow =
      active instanceof HTMLButtonElement && active.disabled && itemRefs.current.includes(active);
    if (active !== null && active !== document.body && !activeIsDisabledRow) return;
    const enabled = itemRefs.current.map((el, i) => (el && !el.disabled ? i : -1)).filter((i) => i >= 0);
    if (enabled.length === 0) {
      anchorRef.current?.focus();
      return;
    }
    const lastPos = lastFocusedKeyRef.current === null ? -1 : orderedKeys.indexOf(lastFocusedKeyRef.current);
    const fallbackPos = lastPos === -1 ? 0 : lastPos;
    const next = enabled.find((i) => i >= fallbackPos) ?? enabled[enabled.length - 1];
    itemRefs.current[next]?.focus();
    // `orderedKeys`/`anchorRef` aren't listed: `orderedKeys` is a fresh
    // array every render (derived from `keys` right above), and `anchorRef`
    // is a stable ref object — depending on either would run this on every
    // render regardless of whether `keys`/`items` (the two things that
    // actually matter here) changed at all.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, items]);

  function moveFocus(fromIndex: number, delta: 1 | -1) {
    const enabled = itemRefs.current
      .map((el, i) => (el !== null && !el.disabled ? i : -1))
      .filter((i) => i >= 0);
    if (enabled.length === 0) return;
    const pos = enabled.indexOf(fromIndex);
    const nextPos = pos === -1 ? 0 : (pos + delta + enabled.length) % enabled.length;
    itemRefs.current[enabled[nextPos]]?.focus();
  }

  function handlePanelKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const fromIndex = itemRefs.current.findIndex((el) => el === document.activeElement);
      moveFocus(fromIndex, e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const enabled = itemRefs.current.map((el, i) => (el && !el.disabled ? i : -1)).filter((i) => i >= 0);
      if (enabled.length === 0) return;
      itemRefs.current[e.key === 'Home' ? enabled[0] : enabled[enabled.length - 1]]?.focus();
      return;
    }
    // Tab itself needs no special handling any more (review fix n3, then
    // "c3"): it's never `preventDefault`ed, so the browser's own default
    // handling moves focus normally, and `handlePanelBlur` below closes
    // the menu generically once that lands somewhere outside it.
  }

  // Review fix "c3": closes the menu when focus leaves it for somewhere
  // that ISN'T another row in the panel and ISN'T the "…" button itself —
  // covers Tab (out of the last/first row), a click on something else
  // entirely, Cmd+F, etc., all as one mechanism instead of hooking each
  // separately. `relatedTarget === null` is treated as "fell out, not
  // moved elsewhere" and does NOT close: `HeaderBar.tsx`'s own settle walk
  // can transiently hide the FOCUSED row (or the "…" button) via
  // `display: none` while measuring a candidate level, which the browser
  // reports as a blur to `null` — that's `HeaderBar`'s own focus-repair
  // job (see its `settle`'s own doc), not a reason to close this menu out
  // from under it.
  function handlePanelBlur(e: FocusEvent<HTMLDivElement>) {
    const related = e.relatedTarget;
    if (related === null) return;
    if (panelRef.current?.contains(related)) return;
    if (anchorRef.current?.contains(related)) return;
    onClose();
  }

  itemRefs.current = [];

  function renderRow(item: OverflowMenuItemContent, index: number, onFocus: () => void) {
    return (
      <button
        type="button"
        role="menuitem"
        ref={(el) => {
          itemRefs.current[index] = el;
        }}
        className={styles.item}
        disabled={item.disabled}
        aria-busy={item.busy ? 'true' : undefined}
        onFocus={onFocus}
        onClick={() => {
          item.onSelect();
          if (item.closesMenu) {
            onClose();
            // Review fix n4: Settings has no popover of its own to
            // grab focus (its row's `onSelect` only flips a boolean
            // `HeaderBar.tsx` reads to mount `SettingsPopover` a
            // moment later), so without this the reader's focus
            // would simply fall out to `<body>`. Keyboard shortcuts, Setup… and the rows that
            // open a dialog set it too: the dialog then records "…" as
            // where to give the focus back to when it closes.
            if (item.returnFocusOnClose) anchorRef.current?.focus();
          }
        }}
      >
        <span className={styles.itemIcon}>{item.icon}</span>
        <span className={styles.itemLabel}>{item.label}</span>
        {item.shortcut && <span className={styles.itemShortcut}>{item.shortcut}</span>}
      </button>
    );
  }

  return (
    <Popover
      anchorRef={anchorRef}
      ref={panelRef}
      role="menu"
      aria-label={t('diff.header.moreHeaderActions')}
      width="fit"
      padding="menu"
      align="end"
      onClose={onClose}
      onKeyDown={handlePanelKeyDown}
      onBlur={handlePanelBlur}
    >
      {header !== undefined && (
        <>
          <div className={styles.header}>{header}</div>
          <div className={styles.separator} role="separator" />
        </>
      )}
      {items !== undefined &&
        orderedKeys.map((key, i) => (
          <Fragment key={key}>
            {others.length > 0 && key === others[0] && toggles.length > 0 && (
              <div className={styles.separator} role="separator" />
            )}
            {renderRow(items[key], i, () => {
              lastFocusedKeyRef.current = key;
            })}
          </Fragment>
        ))}
      {extraItems.length > 0 && orderedKeys.length > 0 && <div className={styles.separator} role="separator" />}
      {extraItems.map((item, j) => (
        <Fragment key={item.label}>{renderRow(item, orderedKeys.length + j, () => {})}</Fragment>
      ))}
    </Popover>
  );
}
