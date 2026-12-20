// A Status option's colour dot (Issue #1056, docs/design.md §55): GitHub's colour name mapped to a theme token.

import { projectColorVar } from '../../lib/details';
import styles from './LabelDot.module.css';

export function ProjectDot({ color, className }: { color: string; className?: string }) {
  return <span className={className ? `${styles.dot} ${className}` : styles.dot} style={{ backgroundColor: projectColorVar(color) }} aria-hidden="true" />;
}
