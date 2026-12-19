import type { UsageLevel } from '../../lib/claudeUsage';
import styles from './UsageMeter.module.css';

interface Props {
  /** The window's name as read (`<name> usage`, §60). */
  label: string;
  /** 0 to 100. */
  percent: number;
  level: UsageLevel;
  /** `aria-valuetext`, when the number alone is not what it means (a window that has reset). */
  valueText?: string;
}

/** The bar of a usage window (docs/design.md §60 「画面」): a div, not a `<progress>`, which is too small to style. */
export function UsageMeter({ label, percent, level, valueText }: Props) {
  const fillClass = level === 'normal' ? styles.fill : `${styles.fill} ${styles[level]}`;
  return (
    <span className={styles.meter} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={valueText}>
      <span className={fillClass} style={{ width: `${percent}%` }} />
    </span>
  );
}
