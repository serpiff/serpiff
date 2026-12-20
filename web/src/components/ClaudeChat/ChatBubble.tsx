import { currentT, useT } from '../../i18n';
import { useAppStore } from '../../store';
import { messageTimeText, messageTimeTitle } from '../../lib/chatTimes';
import { IconButton } from '../IconButton/IconButton';
import { CopyIcon } from '../Icons/CopyIcon';
import { RewindIcon } from '../Icons/RewindIcon';
import { SuggestionHtml } from '../Markdown/SuggestionHtml';
import styles from './ClaudeChat.module.css';

interface Props {
  side: 'user' | 'claude';
  /** What the copy button puts on the clipboard: the Markdown (what the user typed, for theirs).
   * No button without it (a partial answer, a message still waiting). */
  copyText?: string;
  /** Dashed and dim: typed while a permission request waited, not sent yet. */
  queued?: boolean;
  /** Claude's text as the server rendered it; without it `children` are drawn. */
  html?: string;
  /** The "Rewind to here" button (docs/design.md §61), left of the copy button; none without it. */
  onRewind?: () => void;
  /** Why the rewind button is off (it stays, dimmed, with this as its tooltip); `null`: it works. */
  rewindDisabledReason?: string | null;
  /** When it was said (`at`: UTC, ISO 8601; docs/design.md §47 "発言の時刻"): a small time under the bubble, read against `now`. None when `at` is not a time. */
  time?: { at: string; now: Date };
  children?: React.ReactNode;
}

/**
 * One message (docs/design.md §47 "画面"): the user's to the right, Claude's to the left, each
 * with a copy button at its top right (the toast is QuestionCard's).
 */
export function ChatBubble({ side, copyText, queued = false, html, onRewind, rewindDisabledReason = null, time, children }: Props) {
  const t = useT();
  const pushToast = useAppStore((s) => s.pushToast);
  const lang = useAppStore((s) => s.language);
  const timeText = time === undefined ? null : messageTimeText(time.at, time.now, lang);

  function copy(text: string) {
    navigator.clipboard.writeText(text).then(
      () => pushToast(currentT()('claudeChat.copied')),
      (err: unknown) =>
        pushToast(
          currentT()('claudeChat.copyFailed', {
            message: err instanceof Error ? err.message : currentT()('common.notAllowed'),
          }),
          'danger',
        ),
    );
  }

  const cls = [styles.bubble, side === 'user' ? styles.bubbleUser : styles.bubbleClaude, queued ? styles.bubbleQueued : '', onRewind ? styles.bubbleRewindable : '']
    .filter(Boolean)
    .join(' ');
  return (
    <div className={side === 'user' ? `${styles.bubbleRow} ${styles.bubbleRowUser}` : styles.bubbleRow}>
      <div className={cls} data-chat-bubble={side}>
        {html !== undefined ? <SuggestionHtml html={html} className={styles.markdown} copyCodeBlocks /> : children}
        {onRewind !== undefined && (
          <IconButton
            className={styles.rewindBtn}
            label={t('claudeChat.rewind')}
            title={rewindDisabledReason ?? undefined}
            aria-disabled={rewindDisabledReason !== null ? 'true' : undefined}
            onClick={onRewind}
          >
            <RewindIcon size={14} />
          </IconButton>
        )}
        {copyText !== undefined && (
          <IconButton className={styles.copyBtn} label={t('claudeChat.copy')} onClick={() => copy(copyText)}>
            <CopyIcon size={14} />
          </IconButton>
        )}
      </div>
      {time !== undefined && timeText !== null && (
        <time className={styles.bubbleTime} dateTime={time.at} title={messageTimeTitle(time.at, lang) ?? undefined} data-chat-time={side}>
          {timeText}
        </time>
      )}
    </div>
  );
}
