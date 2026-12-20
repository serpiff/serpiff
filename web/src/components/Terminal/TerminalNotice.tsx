import { useT } from '../../i18n';
import { disconnectMessage, type TerminalDisconnect } from '../../lib/terminalConnection';
import { Button } from '../Button/Button';
import styles from './TerminalNotice.module.css';

/** What the terminal panel says instead of (or above) the shell
 * (docs/design.md §27 "画面"). */
export type TerminalNoticeState =
  /** No startup token: the server would refuse the WebSocket. */
  | { kind: 'no-token' }
  /** The session's worktree is gone: the server refuses the WebSocket (409),
   * which a browser only reports as a dropped connection, so the panel says
   * why itself and does not connect. */
  | { kind: 'worktree-missing'; path: string }
  /** The xterm chunk could not be loaded. */
  | { kind: 'load-failed' }
  /** The layout (`GET /terminals`) could not be read; a click asks again. */
  | { kind: 'layout-failed' }
  /** The session is being deleted or stopped (409): the server refuses the layout and the shells. */
  | { kind: 'layout-refused' }
  /** The session has no worktree yet: the server is assigning one and starts the shell after it
   * (docs/design.md §42). */
  | { kind: 'preparing' }
  /** The connection dropped and an automatic retry is scheduled. */
  | { kind: 'reconnecting'; attempt: number; delayMs: number }
  /** Not connected and not retrying; a click reconnects. */
  | { kind: 'disconnected'; disconnect: TerminalDisconnect };

/** The command that starts the server with a startup token (a command, not translated). */
const NO_TOKEN_COMMAND = 'serpiffd serve --token <hex>';

interface Props {
  state: TerminalNoticeState;
  /** The click (reconnect / reload the chunk). Ignored where nothing can be
   * clicked (`no-token`, `reconnecting`). */
  onAction?: () => void;
}

/**
 * `no-token`, `load-failed` and the layout ones fill the panel's body (there is no terminal
 * behind them); the others are a strip across the top of the terminal, which
 * keeps showing what was on the screen.
 */
export function TerminalNotice({ state, onAction }: Props) {
  const t = useT();
  switch (state.kind) {
    case 'no-token':
      return (
        <div className={styles.block} role="status">
          <p className={styles.message}>
            {t('terminal.noToken.before')}
            <code className={styles.code}>{NO_TOKEN_COMMAND}</code>
            {t('terminal.noToken.after')}
          </p>
          <p className={styles.hint}>{t('terminal.noToken.hint')}</p>
        </div>
      );
    case 'worktree-missing':
      return (
        <div className={styles.block} role="status">
          <p className={styles.message}>{t('terminal.worktreeMissing')}</p>
          <p className={styles.hint}>
            <code className={styles.code}>{state.path}</code>
            {t('terminal.worktreeMissing.hint', { title: t('diff.notice.worktreeMissing') })}
          </p>
        </div>
      );
    case 'load-failed':
      return (
        <div className={styles.block} role="alert">
          <p className={styles.message}>{t('terminal.loadFailed')}</p>
          <Button size="sm" onClick={onAction}>
            {t('common.retry')}
          </Button>
        </div>
      );
    case 'layout-failed':
      return (
        <div className={styles.block} role="alert">
          <p className={styles.message}>{t('terminal.layoutFailed')}</p>
          <Button size="sm" onClick={onAction}>
            {t('common.retry')}
          </Button>
        </div>
      );
    case 'layout-refused':
      return (
        <div className={styles.block} role="status">
          <p className={styles.message}>{t('terminal.layoutRefused')}</p>
          {/* A deletion that failed lifts the refusal: a click reads the layout again. */}
          <Button size="sm" onClick={onAction}>
            {t('common.retry')}
          </Button>
        </div>
      );
    case 'preparing':
      return (
        <div className={`${styles.strip} ${styles.warn}`} role="status">
          {t('terminal.preparing')}
        </div>
      );
    case 'reconnecting':
      return (
        <div className={`${styles.strip} ${styles.warn}`} role="status">
          {t('terminal.reconnecting', { attempt: state.attempt })}
        </div>
      );
    case 'disconnected':
      return (
        <button
          type="button"
          className={`${styles.strip} ${styles.stripButton} ${state.disconnect.kind === 'failed' ? styles.danger : styles.warn}`}
          onClick={onAction}
        >
          {disconnectMessage(state.disconnect, t)}
        </button>
      );
  }
}
