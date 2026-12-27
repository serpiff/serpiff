import styles from './WorkRing.module.css';

/** The turning ring of work going on (docs/design.md §38, §72): an accent arc on a faint ring, still
 * under `prefers-reduced-motion`. `muted` draws the arc in the text's colour (a file whose phase is
 * not known yet). */
export function WorkRing({ muted = false, className }: { muted?: boolean; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="11"
      height="11"
      aria-hidden="true"
      focusable="false"
      className={[styles.ring, muted ? styles.muted : '', className ?? ''].join(' ')}
    >
      <circle className={styles.track} cx="8" cy="8" r="6" />
      <path className={styles.arc} d="M8 2 A6 6 0 0 1 14 8" />
    </svg>
  );
}
