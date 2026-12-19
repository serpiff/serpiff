// One row of the footer's "⚠ N" list popover, and the small icon button a
// row can carry (2026-09-29, docs/design.md §7 "一覧の行の操作"). Shared by
// `NoticesOverflowChip.tsx`'s plain and failed-language rows and by
// `LspSetupNotice.tsx`/`LspTrustNotice.tsx`'s rows, so every row lines up
// the same way.

import type { ReactNode, Ref } from 'react';

import type { NoticeTone } from '../../lib/headerNotices';
import { IconButton } from '../IconButton/IconButton';
import styles from './NoticeRow.module.css';

interface NoticeRowProps {
  tone: NoticeTone;
  text: string;
  /** The muted line(s) under `text`. Omitted when empty. */
  description?: string;
  /** More content under the description (the C++ row's commands to copy). */
  extra?: ReactNode;
  /** The row's one action (a `NoticeRowButton`, plus whatever popover it
   * opens), right-aligned and vertically centred on the text. */
  children?: ReactNode;
}

export function NoticeRow({ tone, text, description, extra, children }: NoticeRowProps) {
  return (
    <div className={styles.row}>
      <div className={styles.text}>
        <span className={tone === 'danger' ? styles.labelDanger : tone === 'info' ? styles.labelInfo : styles.labelWarn}>{text}</span>
        {description ? <span className={styles.desc}>{description}</span> : null}
        {extra}
      </div>
      {children}
    </div>
  );
}

interface NoticeRowButtonProps {
  /** `aria-label` and `title` both (`Retry`, `Install…`, `Turn on…`). */
  label: string;
  /** An `aria-label` different from `title` (a row-specific name, like
   * `Dismiss #12 Fix it`, while the tooltip stays `Dismiss`). */
  ariaLabel?: string;
  /** A `title` different from `label` (the reason a button can't be pressed). */
  title?: string;
  /** A 13px icon. */
  icon: ReactNode;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
  /** Busy: `aria-disabled` (`IconButton`'s `aria-disabled`: it stays focusable) — the
   * caller's `onClick` must ignore presses itself meanwhile. */
  busy?: boolean;
  /** For a button that opens a popover. */
  expanded?: boolean;
  /** Spins the icon (Retry while retrying). */
  spinning?: boolean;
  /** Marks the button as a row's Dismiss / Restore (`data-row-toggle`), so a caller finds it without
   * reading its (translated) label. */
  rowToggle?: boolean;
}

export function NoticeRowButton({ label, ariaLabel, title, icon, onClick, ref, busy, expanded, spinning, rowToggle }: NoticeRowButtonProps) {
  return (
    <IconButton
      size={24}
      frame="outline"
      tone="neutral"
      focusRing="inside"
      ref={ref}
      onClick={onClick}
      label={ariaLabel ?? label}
      title={title ?? label}
      aria-disabled={busy === undefined ? undefined : busy}
      aria-haspopup={expanded === undefined ? undefined : 'dialog'}
      aria-expanded={expanded}
      data-row-toggle={rowToggle ? '' : undefined}
    >
      <span className={spinning ? `${styles.icon} ${styles.spinning}` : styles.icon}>{icon}</span>
    </IconButton>
  );
}
