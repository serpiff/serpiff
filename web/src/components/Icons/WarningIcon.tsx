import styles from './Icons.module.css';

interface Props {
  /** The triangle's rendered HEIGHT in px; the width follows the viewBox's
   * 9:8 aspect ratio. */
  height?: number;
  className?: string;
}

/**
 * A filled warning triangle with a "!" cut out of it — the footer's "⚠ N"
 * notice chip (2026-09-29, docs/design.md §7 "通知は常に ⚠ N にまとめる").
 * Replaces `ExclamationIcon` there: that one is a thin "!" centred in a
 * 16×16 box, so next to the count it left a gap on both sides and sat off
 * the digits' vertical centre.
 *
 * Sizing (for checking in the real app, macOS WKWebView): the chip's text
 * is `.notice`'s 11px/600 system font, whose digits are cap-height tall —
 * about 0.72em, i.e. ~8px. So the default `height` is 8, and the viewBox
 * (`0 0 9 8`) is exactly the triangle's own outline — no padding on any
 * side — so the chip's `gap` alone sets the space to the digits. Vertically
 * the chip centres both items (`align-items: center`); for a lining digit
 * the glyph's centre (baseline − cap/2) and the line box's centre
 * (baseline − (ascent − descent)/2) land within a fraction of a pixel of
 * each other for the system UI font, so centring the box centres the
 * triangle on the digits.
 *
 * Drawn as ONE even-odd path (the triangle, then the bar and dot of the
 * "!" as holes) in `currentColor`, so the chip's own tone colour fills it
 * and the "!" shows the chip's background through it.
 */
export function WarningIcon({ height = 8, className }: Props) {
  return (
    <svg
      viewBox="0 0 9 8"
      width={(height * 9) / 8}
      height={height}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4.5 0L9 8H0Z M4 2.6h1v2.8h-1Z M4 6h1v1h-1Z" fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
