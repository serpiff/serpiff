import styles from './StatusBarFill.module.css';

/** The invisible band at the top edge that keeps iOS 27's top blur off the home-screen app (docs/design.md §95; the CSS says how). Drawn
 * once, outside the pairing and consent gates, so every screen has it. */
export function StatusBarFill() {
  return <div className={styles.fill} data-status-bar-fill aria-hidden="true" />;
}
