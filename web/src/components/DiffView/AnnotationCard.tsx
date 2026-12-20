import { memo } from 'react';

import type { CheckAnnotation } from '../../api/types';
import { useT } from '../../i18n';
import { ANNOTATION_MARK, annotationSourceText } from '../../lib/checks';
import type { UnifiedSideMark } from '../../lib/unified';
import { Badge } from '../Badge/Badge';
import styles from './AnnotationCard.module.css';

interface Props {
  annotation: CheckAnnotation;
  /** The `base` / `head` chip of a Unified card whose column alone doesn't tell its side
   * (an annotation is always head, but `sideMark` follows the stack's rule) — same prop
   * `SuggestionCard` has. */
  sideMark?: UnifiedSideMark;
}

/**
 * One CI annotation under its `end_line` row (Issue #427, docs/design.md §29 "差分の上の
 * annotation", mock A): a frame and header band in the level's colour — the mark, the title (the
 * level's name when it has none), the check's name at the right. The body is the plain `message`
 * in monospace (not Markdown, like GitHub); `raw_details` is a folded "Details". Read-only.
 */
export const AnnotationCard = memo(function AnnotationCard({ annotation, sideMark }: Props) {
  const t = useT();
  const { level } = annotation;
  const source = annotationSourceText(annotation, t);
  return (
    <div
      className={`${styles.card} ${styles[level]}`}
      role="note"
      aria-label={t('diff.annotation.card', { level: t(`diff.annotation.level.${level}`), check: annotation.check_name })}
      data-annotation-level={level}
    >
      <div className={styles.band}>
        <span className={styles.mark} aria-hidden="true">
          {ANNOTATION_MARK[level]}
        </span>
        <span className={styles.title}>{annotation.title || t(`diff.annotation.title.${level}`)}</span>
        {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
        <span className={styles.source} title={source}>
          {source}
        </span>
      </div>
      <pre className={styles.message}>{annotation.message}</pre>
      {annotation.raw_details && (
        <details className={styles.details}>
          <summary>{t('diff.annotation.details')}</summary>
          <pre className={styles.rawDetails}>{annotation.raw_details}</pre>
        </details>
      )}
    </div>
  );
});
