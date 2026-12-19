import { useT } from '../../i18n';
import { TerminalIcon } from '../Icons/TerminalIcon';
import { IconButton } from '../IconButton/IconButton';
import { useTerminalScope } from '../Terminal/useTerminalScope';
import type { TerminalScope } from '../Terminal/useTerminalScope';
import styles from './TerminalToggle.module.css';

/**
 * Opens / closes the terminal panel (docs/design.md §27 "画面", §38; Issue #959 moved it here from
 * the header bar). `aria-pressed` while the panel is open; opening gives the terminal the focus
 * (`TerminalView` does that when the first pane mounts, `term.focus()`). `Ctrl+\`` does the same.
 * `scope="develop"`: the Develop mode's own flag, in the footer's right (docs/design.md §59 「ターミナル」).
 */
export function TerminalToggle({ scope = 'review' }: { scope?: TerminalScope }) {
  const t = useT();
  const { open: terminalOpen, setOpen: setTerminalOpen } = useTerminalScope(scope);
  return (
    <IconButton
      size={20}
      className={styles.toggle}
      onClick={() => setTerminalOpen(!terminalOpen)}
      pressed={terminalOpen}
      label={t('common.terminal')}
      title={t('common.withKey', { label: terminalOpen ? t('common.closeTerminal') : t('common.openTerminal'), key: 'Ctrl+`' })}
    >
      <TerminalIcon size={14} />
    </IconButton>
  );
}
