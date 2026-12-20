import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/** Six teeth, evenly spaced (docs/design.md §14, the gear glyph's own
 * "6 個の歯" — kept as a constant, not six literal `<rect>`s, so the
 * spacing is provably even rather than eyeballed per-tooth). */
const TOOTH_ANGLES = [0, 60, 120, 180, 240, 300];

/** The body: a filled ring, outer r 5.1 and inner r 3.2 — a fill rather
 * than a 1.4 stroke so the hole can be smaller than that stroke allows
 * (2026-09-24, at the user's request) without moving the teeth's base. */
const BODY_PATH =
  'M2.9 8 a5.1 5.1 0 1 0 10.2 0 a5.1 5.1 0 1 0 -10.2 0 Z M4.8 8 a3.2 3.2 0 1 0 6.4 0 a3.2 3.2 0 1 0 -6.4 0 Z';

/** One tooth, pointing up: a ring sector spanning ±15° around the centre
 * (8,8), from r 4.4 (inside `BODY_PATH`, hidden under it) out to r 7.4.
 * Radial sides, not a parallel-sided `<rect>`, so tooth and gap are both
 * exactly 30° at every radius — the same size (2026-09-24, at the user's
 * request; the old 1.7-wide rect left ~19° teeth between ~41° gaps). */
const TOOTH_PATH = 'M6.861 3.750 L6.085 0.852 A7.4 7.4 0 0 1 9.915 0.852 L9.139 3.750 Z';

/**
 * A filled gear — the header bar's Settings button (`DiffView.tsx`,
 * `title="Settings"`) (docs/design.md
 * §14: joins the other 8 header-bar icons — color `--text`/
 * `currentColor`, 16px viewBox — making it 9; unlike them it has no
 * stroke, since its body is thicker than 1.4). A filled ring
 * (`BODY_PATH`) + six teeth, each a filled ring sector (`TOOTH_PATH`)
 * rotated into place around the same centre.
 *
 * docs/design.md §14: while the Settings popover is open, the gear
 * ticks 60° clockwise (one tooth), pauses, ticks again, repeating — a
 * slow "coming alive" clock rather than a one-shot press animation, so
 * it keeps ticking for as long as the popover stays open. Driven by
 * `DiffView.tsx` passing a className (`styles.settingsGearSpinning`)
 * whenever `settingsOpen` is true, not by this component — plain CSS
 * `animation-iteration-count: infinite`, no replay-counter `key` (there
 * is nothing to replay: the loop just runs, and removing the class on
 * close snaps back to 0°, which the gear's own 60°-symmetry makes
 * indistinguishable from wherever the tick had gotten to).
 */
export function SettingsIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d={BODY_PATH} fillRule="evenodd" fill="currentColor" />
      {TOOTH_ANGLES.map((deg) => (
        <path key={deg} d={TOOTH_PATH} fill="currentColor" transform={`rotate(${deg} 8 8)`} />
      ))}
    </svg>
  );
}
