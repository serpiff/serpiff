import { useId } from 'react';

import { useT } from '../../i18n';
import { callDotKind, callDotTitle, type CallDotState } from '../../lib/callMarks';
import styles from './CallMarkDot.module.css';

/**
 * The dot after the name of a call to a declaration this PR added or changed (docs/design.md §72): a
 * filled disc of diameter 14 in a 16 viewBox, with a white ✓ (not viewed / viewed) or `!` (changed
 * since viewed) in the shapes of `CheckIcon` / `ExclamationIcon`, scaled to sit inside the disc. No
 * text node: the tooltip (the declaration's status and Viewed, or the counts of the implementations for a call
 * through an interface) is a `title` attribute, the glyph an `aria-hidden` SVG.
 *
 * A call through an interface (`dot.implementations`) is two stacked discs of the same fill instead: a
 * fainter one behind, offset up-right, and the one with the glyph in front, in a 22 x 16 viewBox (so the
 * dot is 14px wide at a 12px row, against 10px). The gap between them is cut out of the back disc with a
 * mask, not painted, so it shows whatever the row's ground is.
 *
 * A call to a declaration that is not changed (`dot.ring`, Issue #1367) is a double circle (◎) of the same outer
 * size instead: an outer ring (r 6.25, stroke 1.5) and a small filled disc (r 3). Through an interface
 * (`noImplementations`) it is stacked like the filled dot: a fainter double circle behind (ring r 5.35 stroke 1.3,
 * core r 2.5, one group with the same mask), the ring (r 5.85) and the core (r 2.8) in front, in the 22 x 16
 * viewBox. Every double circle is in the info colour whatever its `ring` (and
 * the one behind too), so it never looks like a not viewed dot; the kind is told by the tooltip, which says
 * "outside the diff" as well for a `noImplementations` with `dot.targetOutside` (§72, Issue #1487).
 */
export function CallMarkDot({ dot }: { dot: CallDotState }) {
  const t = useT();
  const maskId = useId();
  if (dot.ring !== undefined) {
    // A double circle: the same outer diameter as the disc (r 6.25 + half the 1.5 stroke on each side = 14), no glyph.
    // Through an interface (`noImplementations`) a fainter double circle is stacked behind it, as for the filled dot (§72).
    const stack = dot.ring === 'noImplementations';
    return (
      <span
        className={styles.dot}
        data-kind="ring"
        data-ring={dot.ring}
        data-stack={stack ? '' : undefined}
        title={callDotTitle(t, dot)}
        data-call-mark=""
      >
        {stack ? (
          <svg viewBox="0 0 22 16" aria-hidden="true" focusable="false">
            <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="22" height="16">
              <rect x="0" y="0" width="22" height="16" fill="white" />
              <circle cx="8" cy="8.5" r="7.6" fill="black" />
            </mask>
            <g className={styles.back} mask={`url(#${maskId})`}>
              <circle className={`${styles.ring} ${styles.ringBack}`} cx="14" cy="6.5" r="5.35" />
              <circle className={styles.core} cx="14" cy="6.5" r="2.5" />
            </g>
            <circle className={styles.ring} cx="8" cy="8.5" r="5.85" />
            <circle className={styles.core} cx="8" cy="8.5" r="2.8" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <circle className={styles.ring} cx="8" cy="8" r="6.25" />
            <circle className={styles.core} cx="8" cy="8" r="3" />
          </svg>
        )}
      </span>
    );
  }
  const kind = callDotKind(dot);
  const stack = dot.implementations !== undefined;
  const glyph =
    kind === 'changed' ? (
      <>
        <line x1="8" y1="3" x2="8" y2="9.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <circle cx="8" cy="12.5" r="1.1" fill="currentColor" />
      </>
    ) : (
      <path d="M3.5 8.5 L6.5 11.5 L12.5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    );
  return (
    <span className={styles.dot} data-kind={kind} data-stack={stack ? '' : undefined} title={callDotTitle(t, dot)} data-call-mark="">
      {stack ? (
        <svg viewBox="0 0 22 16" aria-hidden="true" focusable="false">
          <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="22" height="16">
            <rect x="0" y="0" width="22" height="16" fill="white" />
            <circle cx="8" cy="8.5" r="7.6" fill="black" />
          </mask>
          <circle className={`${styles.disc} ${styles.back}`} cx="14" cy="6.5" r="6" mask={`url(#${maskId})`} />
          <circle className={styles.disc} cx="8" cy="8.5" r="6.6" />
          <g className={styles.glyph} transform="translate(8 8.5) scale(0.72) translate(-8 -8)">
            {glyph}
          </g>
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <circle className={styles.disc} cx="8" cy="8" r="7" />
          <g className={styles.glyph} transform="translate(8 8) scale(0.8) translate(-8 -8)">
            {glyph}
          </g>
        </svg>
      )}
    </span>
  );
}
