import type { CheckAnnotation } from '../../api/types';
import {
  ANNOTATION_MARK,
  annotationBreakdown,
  countAnnotationLevels,
  heaviestAnnotationLevel,
} from '../../lib/checks';
import { useT } from '../../i18n';
import styles from './AnnotationMark.module.css';

interface Props {
  /** The file's annotations that bind to its diff. */
  annotations: readonly Pick<CheckAnnotation, 'level'>[];
}

/**
 * The file's CI annotations at a glance (Issue #427, docs/design.md §29 "Files の区画"): the
 * heaviest level's mark and the total, e.g. `✕ 3` for 1 failure and 2 warnings, in that level's
 * colour; `title` / `aria-label` spell the breakdown out. Nothing for none.
 */
export function AnnotationMark({ annotations }: Props) {
  const t = useT();
  const counts = countAnnotationLevels(annotations);
  const level = heaviestAnnotationLevel(counts);
  if (level === null) return null;
  const breakdown = annotationBreakdown(counts, t);
  return (
    <span className={`${styles.mark} ${styles[level]}`} role="img" aria-label={breakdown} title={breakdown}>
      <span className={styles.glyph} aria-hidden="true">
        {ANNOTATION_MARK[level]}
      </span>
      <span aria-hidden="true">{annotations.length}</span>
    </span>
  );
}
