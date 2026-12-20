// A label's colour dot (Issue #1055, docs/design.md §54): the label's own `color` (six hex digits).

import { labelColor } from '../../lib/details';
import styles from './LabelDot.module.css';

export function LabelDot({ color }: { color: string }) {
  return <span className={styles.dot} style={{ backgroundColor: labelColor(color) }} aria-hidden="true" />;
}
