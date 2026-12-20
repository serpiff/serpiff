import styles from './ClaudeDot.module.css';

/** The dot of Claude's state: a pulsing `--info` one while it answers (`busy`), a `--warn` one while it waits for an
 * answer (`permission`). The Develop list's mark (§59) and the chat's strip of sub-agents (§71) share it.
 * `none` is the place of a dot left empty, so that a row of them lines up. Without a `label` it is decoration (a sentence next to it says the same). */
export function ClaudeDot({ mark, label }: { mark: 'busy' | 'permission' | 'none'; label?: string }) {
  if (label === undefined) return <span className={styles.dot} data-mark={mark} aria-hidden="true" />;
  return <span className={styles.dot} data-mark={mark} role="img" aria-label={label} title={label} />;
}
