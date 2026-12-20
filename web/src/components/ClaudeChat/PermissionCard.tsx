import { useChatT } from './ChatKind';
import { CHAT_MODE_LABEL_KEYS, type ChatItem, chatModeOf, permissionSummary } from '../../lib/claudeChat';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import styles from './ClaudeChat.module.css';

type PermissionItem = Extract<ChatItem, { kind: 'permission' }>;

interface Props {
  item: PermissionItem;
  cwd: string | null;
  onAnswer: (requestId: string, allow: boolean, always: boolean) => void;
}

/**
 * Whether `claude` may run a tool (docs/design.md §47 "画面"): the tool, its description, a
 * summary of the input, and Allow / Always allow (this session) / Deny. An answered or cancelled
 * request stays as a small line where it was.
 */
export function PermissionCard({ item, cwd, onAnswer }: Props) {
  const t = useChatT();
  if (item.status !== 'pending') {
    // "Always allow" changed the session's mode (claude's suggestion): say which.
    const newMode = chatModeOf(item.alwaysMode);
    const modeName = newMode === null ? (item.alwaysMode ?? '') : t(CHAT_MODE_LABEL_KEYS[newMode]);
    const text =
      item.status === 'allowed'
        ? t('claudeChat.permission.allowed', { tool: item.toolName })
        : item.status === 'always'
          ? t('claudeChat.permission.alwaysAllowed', { tool: item.toolName, mode: modeName })
          : item.status === 'denied'
            ? t('claudeChat.permission.denied', { tool: item.toolName })
            : t('claudeChat.permission.cancelled', { tool: item.toolName });
    return (
      <div className={styles.permissionDone} data-permission-status={item.status}>
        {text}
      </div>
    );
  }
  const summary = permissionSummary(item.toolName, item.input, cwd);
  return (
    <div className={styles.permission} role="group" aria-label={t('claudeChat.permission.title', { tool: item.toolName })} data-permission-request={item.requestId}>
      <div className={styles.permissionTitle}>{t('claudeChat.permission.title', { tool: item.toolName })}</div>
      {item.description !== '' && <div className={styles.permissionDesc}>{item.description}</div>}
      {summary !== '' && <div className={styles.permissionSummary}>{summary}</div>}
      <ButtonRow>
        <Button size="sm" tone="danger" onClick={() => onAnswer(item.requestId, false, false)}>
          {t('claudeChat.permission.deny')}
        </Button>
        {item.alwaysMode !== null && (
          <Button size="sm" onClick={() => onAnswer(item.requestId, true, true)}>
            {t('claudeChat.permission.always')}
          </Button>
        )}
        <Button size="sm" variant="primary" onClick={() => onAnswer(item.requestId, true, false)}>
          {t('claudeChat.permission.allow')}
        </Button>
      </ButtonRow>
    </div>
  );
}
