import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Whether the Markdown view is rendered (`true`, `</>`) or raw
   * (`false`, `< >` — the same brackets with the slash gone). Like the
   * header bar's other toggles, the glyph shows the state the view is IN,
   * not the one a click would switch to (docs/design.md §14). */
  rendered?: boolean;
  /** Set by the button this icon sits in, in its own click handler, so the
   * slash animates for the header the reader actually clicked and merely
   * appears (or doesn't) in every other header the shared setting also
   * changed — see `FileHeader.tsx`. `null` renders the state with no
   * motion at all, which is also what a freshly mounted header gets. */
  animate?: 'draw' | 'erase' | null;
}

/**
 * The Markdown view toggle in a file's header (`FileHeader.tsx`, #37):
 * `</>` while the diff is rendered, `< >` while it's the raw line diff.
 * One glyph with two states — the brackets stay put, only the slash comes
 * and goes — rather than two unrelated icons; see docs/design.md §14 on the header icons all
 * being drawn with the same 1.4 stroke.
 *
 * The slash is WRITTEN from the top when rendering turns on and ERASED
 * from the top when it turns off (`Icons.module.css`'s `.slashDraw`/
 * `.slashErase`: `stroke-dashoffset` over `pathLength="1"`, the same
 * mechanism `CommentsIcon`'s inner lines use). Both motions run from the
 * same end, so they can't be one transition played backwards — hence two
 * keyframes, and the caller says which one to play.
 */
export function RenderedIcon({ size = 14, className, rendered = true, animate = null }: Props) {
  const slashClass = [
    styles.slash,
    rendered ? '' : styles.slashHidden,
    animate === 'draw' ? styles.slashDraw : '',
    animate === 'erase' ? styles.slashErase : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {/* Wider apart than a typographic `</>`: the slash needs room of its
          own between them, and at 14px the three strokes otherwise crowd
          into one shape (2026-09-23, from the real app). */}
      <path d="M4.3 3.7 1.3 8l3 4.3" />
      <path d="M11.7 3.7 14.7 8l-3 4.3" />
      {/* `pathLength="1"` normalises the dash maths in the stylesheet: the
          slash is one unit long whatever its real geometry. Drawn top to
          bottom, so "from the start" means "from the top". */}
      <path className={slashClass} pathLength={1} d="M9 2.8 7 13.2" />
    </svg>
  );
}
