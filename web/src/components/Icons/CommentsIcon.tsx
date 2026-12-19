import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Whether comment CARDS are currently hidden (the header bar's `c`
   * toggle) — pulls the two inner lines back to nothing, leaving an empty
   * bubble outline; `false` draws them back in. The FileHeader count icon
   * passes the SAME boolean as the toggle so both animate in lockstep
   * (docs/design.md §16 "行コメント"). */
  hidden?: boolean;
}

/**
 * A speech bubble with two lines inside — the header bar's comments toggle
 * (`DiffView.tsx`, `title="Hide/show line comments (c)"`) and `FileHeader`'s
 * own per-file pending-comment count, sharing one glyph family with
 * `ReviewIcon` (docs/design.md §16 "行コメント": 吹き出しアイコンは 1 つの
 * 族 — 線 2 本 = コメント、✓ = レビュー). Same bubble outline as
 * `ReviewIcon`, never itself animated; only the two inner lines move.
 *
 * Hiding: each line's stroke retreats toward its own start
 * (`pathLength="1"`, `stroke-dashoffset` 0 → 1) rather than fading or
 * blinking — no flash, the bubble's outline stays exactly as readable at
 * 13px as it always is (docs/design.md §16 "行コメント" "一括非表示（c）":
 * "点滅はせず、中の線が左に向かって短くなって消える"). The TOP line moves first, the
 * BOTTOM line 0.3s later — in both directions (`Icons.module.css`'s
 * `.commentLines path + path` delay applies regardless of `hidden`'s
 * value); only the easing (`ease-in` hiding, `ease-out` showing) and the
 * dashoffset's target differ. `prefers-reduced-motion: reduce` disables the
 * transition entirely, same as every other animated icon in this module.
 */
export function CommentsIcon({ size = 14, className, hidden = false }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M2.5 2.5h11a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H7l-3.2 2.4V12H2.5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <g className={hidden ? `${styles.commentLines} ${styles.commentLinesHidden}` : styles.commentLines}>
        <path pathLength={1} d="M4.3 5.6h7.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <path pathLength={1} d="M4.3 8.4h4.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </g>
    </svg>
  );
}
