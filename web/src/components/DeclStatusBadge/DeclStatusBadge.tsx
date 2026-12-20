import type { DeclStatus } from '../../api/types';
import { useT } from '../../i18n';
import styles from './DeclStatusBadge.module.css';

/** Letter + class for every `DeclStatus` except `'unchanged'`, which
 * renders no badge at all (see the component below) — same convention as
 * FileTree's own A/M/D/R change-kind badges, just for `DeclStatus` (no `R`:
 * a declaration doesn't have its own "renamed", only `added`/`deleted`/
 * `modified`/`unchanged`). */
const LETTER: Record<Exclude<DeclStatus, 'unchanged'>, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
};

/**
 * The single-letter A/M/D badge for one declaration's `DeclStatus` —
 * visually the same as FileTree's per-file change-kind badge (reused here
 * as a small standalone component, not shared CSS classes, since the two
 * badge families key off different enums: `ChangeKind` there, `DeclStatus`
 * here). Used by `DeclControls` (the anchor row / folded row / sticky strip
 * — see that component) and by FileTree's own declaration child rows.
 *
 * `size` picks between two fixed dimensions, both defined in this
 * component's own CSS module rather than left to a caller's override class:
 * an override class and `.badge` above have the same specificity (one class
 * each), so which one actually wins depended on which of the two CSS
 * modules Vite happened to inject later — not guaranteed to stay the same
 * across builds. `'row'` (the default) is tight enough for the diff rows'
 * own controls; `'tree'` matches FileTree's per-file `.badge` box (14px /
 * 10px) so the letter sits the same distance from the cursor bar on both
 * rows.
 */
export function DeclStatusBadge({
  status,
  size = 'row',
  className,
}: {
  status: DeclStatus;
  size?: 'row' | 'tree';
  className?: string;
}) {
  const t = useT();
  if (status === 'unchanged') return null;
  return (
    <span
      className={`${styles.badge} ${styles[status]} ${size === 'tree' ? styles.tree : ''} ${className ?? ''}`}
      title={t(`diff.decl.status.${status}`)}
    >
      {LETTER[status]}
    </span>
  );
}
