import { useChatT } from './ChatKind';
import {
  type ChatState,
  type ClaudeSessionSummary,
  conversationLabel,
  conversationValue,
  heldByOtherChat,
  isEmptyConversation,
  NEW_CONVERSATION,
  parseConversationValue,
  type ResumeTarget,
  selectedConversation,
} from '../../lib/claudeChat';
import { relativeTime } from '../../lib/relativeTime';
import { selectIsNarrow, useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { Select } from '../Field/Select';
import styles from './ClaudeChat.module.css';

/** The id of the narrow screen's controls row (§98): the header's "⋯" `aria-controls` names it. */
export const NARROW_CHAT_CONTROLS_ID = 'narrow-chat-controls';

interface Props {
  state: ChatState;
  sessions: readonly ClaudeSessionSummary[];
  /** The Develop screen's chat (§59); none for the right panel's. */
  chatId?: number;
  onSelectConversation: (target: ResumeTarget | null) => void;
  /** The picker was focused: the list may have changed since it was read. */
  onRefreshSessions?: () => void;
  onEnd: () => void;
}

/** The top of the chat (docs/design.md §47 "画面"): the conversation picker and the button that ends the
 * conversation. The model and the mode are in the message box's foot (`ChatComposer`). On the narrow screen (§98) the row is the "⋯" menu's: it is drawn
 * only while the header's "⋯" has it open, and a choice closes it. */
export function ChatControls({
  state,
  sessions,
  chatId,
  onSelectConversation,
  onRefreshSessions,
  onEnd,
}: Props) {
  const t = useChatT();
  const narrow = useAppStore(selectIsNarrow);
  const menuOpen = useAppStore((s) => s.developNarrowMenuOpen);
  const setMenuOpen = useAppStore((s) => s.setDevelopNarrowMenuOpen);
  const selected = selectedConversation(state.sessionId, sessions, state.selection);
  // Before `init` (the first message) the conversation being resumed is the one this chat runs: it is
  // already this chat's in the list (claimed), and must not read as another chat's.
  const current = state.sessionId ?? (state.selection !== null && !state.selection.fork ? state.selection.session_id : null);
  const listed = selected === NEW_CONVERSATION || sessions.some((s) => conversationValue(s) === selected);
  if (narrow && !menuOpen) return null;
  return (
    <div className={narrow ? `${styles.controls} ${styles.controlsNarrow}` : styles.controls} data-chat-controls id={narrow ? NARROW_CHAT_CONTROLS_ID : undefined}>
      <Select
        size="sm"
        className={styles.sessionSelect}
        value={selected}
        aria-label={t('claudeChat.session')}
        title={t('claudeChat.session')}
        onFocus={onRefreshSessions}
        onChange={(e) => {
          const target = parseConversationValue(e.target.value);
          if (target !== undefined) {
            onSelectConversation(target);
            if (narrow) setMenuOpen(false);
          }
        }}
      >
        <option value={NEW_CONVERSATION}>{t('claudeChat.session.new')}</option>
        {!listed && <option value={selected}>{t('claudeChat.session.current')}</option>}
        {sessions.map((s) => {
          const other = heldByOtherChat(s, chatId, current);
          return (
            <option key={s.session_id} value={conversationValue(s, other)}>
              {conversationLabel(s, t, relativeTime(s.updated_at, t), other)}
            </option>
          );
        })}
      </Select>
      <Button size="sm" tone="danger" disabled={isEmptyConversation(state)} title={t('claudeChat.endTitle')} onClick={() => {
          onEnd();
          if (narrow) setMenuOpen(false);
        }}>
        {t('claudeChat.end')}
      </Button>
    </div>
  );
}
