import { useChatT } from './ChatKind';
import { type ChatDisconnect, chatDisconnectMessage } from '../../lib/claudeChatConnection';
import styles from './ClaudeChat.module.css';

/** What the chat says instead of (or above) the conversation (docs/design.md §47, §27 "画面"). */
export type ClaudeChatNoticeState =
  /** No startup token: the server would refuse the WebSocket. */
  | { kind: 'no-token' }
  /** The session's worktree is gone: the server refuses the WebSocket (409). */
  | { kind: 'worktree-missing'; path: string }
  | { kind: 'connecting' }
  | { kind: 'reconnecting'; attempt: number; delayMs: number }
  | { kind: 'disconnected'; disconnect: ChatDisconnect };

/** The command that starts the server with a startup token (a command, not translated). */
const NO_TOKEN_COMMAND = 'serpiffd serve --token <hex>';

/** `no-token` and `worktree-missing` fill the panel (no conversation behind them); the others are
 * a strip across the top of the conversation, which keeps showing what was on the screen. */
export function ClaudeChatNotice({ state, onAction }: { state: ClaudeChatNoticeState; onAction?: () => void }) {
  const t = useChatT();
  switch (state.kind) {
    case 'no-token':
      return (
        <div className={styles.block} role="status">
          <p className={styles.blockMessage}>
            {t('claudeChat.noToken.before')}
            <code className={styles.code}>{NO_TOKEN_COMMAND}</code>
            {t('claudeChat.noToken.after')}
          </p>
          <p className={styles.blockHint}>{t('claudeChat.noToken.hint')}</p>
        </div>
      );
    case 'worktree-missing':
      return (
        <div className={styles.block} role="status">
          <p className={styles.blockMessage}>{t('claudeChat.worktreeMissing')}</p>
          <p className={styles.blockHint}>
            <code className={styles.code}>{state.path}</code>
          </p>
        </div>
      );
    case 'connecting':
      return (
        <div className={`${styles.strip} ${styles.warn}`} role="status">
          {t('claudeChat.loading')}
        </div>
      );
    case 'reconnecting':
      return (
        <div className={`${styles.strip} ${styles.warn}`} role="status">
          {t('claudeChat.reconnecting', { attempt: state.attempt })}
        </div>
      );
    case 'disconnected':
      return (
        <button
          type="button"
          className={`${styles.strip} ${styles.stripButton} ${state.disconnect.kind === 'failed' || state.disconnect.kind === 'ended' ? styles.danger : styles.warn}`}
          onClick={onAction}
        >
          {chatDisconnectMessage(state.disconnect, t)}
        </button>
      );
  }
}
