import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { keys, useSession } from '../../api/queries';
import { apiGet } from '../../api/client';
import { getRequestToken, getToken } from '../../api/token';
import type { ClaudeSessionSummary } from '../../lib/claudeChat';
import { botDraftKey, standaloneDraftKey } from '../../lib/chatDrafts';
import { removeNotes } from '../../lib/worktreeNotesStore';
import { useAppStore } from '../../store';
import { useCan } from '../../lib/useCan';
import { type ChatOwner, shouldReconnectOnWorktree } from '../../lib/claudeChatConnection';
import { useT } from '../../i18n';
import type { TerminalScope } from '../Terminal/useTerminalScope';
import { ChatKindContext } from './ChatKind';
import { type LoginInTerminal, useLoginInTerminal } from './useLoginInTerminal';
import { ClaudeChatNotice, type ClaudeChatNoticeState } from './ClaudeChatNotice';
import { ClaudeChatView } from './ClaudeChatView';
import { useClaudeChat } from './useClaudeChat';

const NO_SESSIONS: readonly ClaudeSessionSummary[] = [];

function Connected({
  owner,
  chatId,
  draftKey,
  draftFallbackKey,
  token,
  worktreeStatus,
  readableWidth,
  login,
  emptyNote,
  takesNotes = false,
}: {
  /** A session's id, or a bot (docs/design.md §76): the connection, the conversations' list and the choices follow it. */
  owner: ChatOwner;
  chatId: number | undefined;
  draftKey: string;
  draftFallbackKey: string | undefined;
  token: string;
  worktreeStatus: string | undefined;
  readableWidth: boolean;
  login: LoginInTerminal | undefined;
  emptyNote?: string;
  /** The Develop screen's chat of a worktree: it sends the notes the changes ask it to (§103 「送る」). */
  takesNotes?: boolean;
}) {
  const chat = useClaudeChat(owner, token, chatId);
  // The notes of a worktree sent to its chat (§103): this is the one place that can call `send` (the box's `onSend`) for the chat that is
  // open. A request that was there before this chat came up is not ours to answer (it was refused or is gone).
  const noteRequest = useAppStore((s) => (takesNotes ? s.developNoteSend : null));
  const answeredNote = useRef(useAppStore.getState().developNoteSend?.nonce ?? 0);
  const { send } = chat;
  useEffect(() => {
    if (noteRequest === null || typeof owner !== 'number' || noteRequest.sessionId !== owner || noteRequest.nonce <= answeredNote.current) return;
    answeredNote.current = noteRequest.nonce;
    const ok = send(noteRequest.text, []);
    // Taken (sent, queued behind a permission request, or the conversation started): the notes are in the chat now.
    if (ok) removeNotes(owner, noteRequest.ids);
    // Refused: the chat is open but not connected (`decideSend` ignores it before it is ready, or the socket is gone).
    useAppStore.getState().finishDevelopNoteSend(noteRequest.nonce, ok ? null : 'disconnected');
  }, [noteRequest, owner, send]);
  // Says that a chat is open to take a request, so a worktree with none is refused at once (§103 「送る」).
  const registerReceiver = useAppStore((s) => s.registerDevelopNoteReceiver);
  useEffect(() => {
    if (!takesNotes || typeof owner !== 'number') return;
    return registerReceiver(owner);
  }, [takesNotes, owner, registerReceiver]);
  const botOwner = typeof owner !== 'number' && 'bot' in owner ? owner.bot : null;
  const standaloneOwner = typeof owner !== 'number' && 'standalone' in owner ? owner.standalone : null;
  // The conversations of the folder: a standalone chat does not list them (its one chat is the picker), but the list says which one runs elsewhere (§104).
  const sessions = useQuery({
    queryKey: botOwner !== null ? keys.botClaudeSessions(botOwner) : standaloneOwner !== null ? keys.standaloneClaudeSessions(standaloneOwner) : ['claude-sessions', owner, chatId ?? null],
    queryFn: () =>
      apiGet<ClaudeSessionSummary[]>(
        botOwner !== null ? `/api/bots/${botOwner}/claude/sessions` : standaloneOwner !== null ? `/api/chats/${standaloneOwner}/claude/sessions` : `/api/sessions/${owner as number}/claude/sessions`,
      ),
    enabled: chat.connection.kind === 'open',
    refetchOnWindowFocus: false,
  });
  const { connection } = chat;
  // A standalone chat has no conversation picker (whose focus re-reads the list), so the list is read again when its conversation starts or ends (§104).
  const refetchSessions = sessions.refetch;
  const running = chat.state.running;
  const conversationId = chat.state.sessionId;
  // Only when `running` or the conversation changes (not on the connection opening: the query's own first read does that).
  const seenConversation = useRef({ running, conversationId });
  useEffect(() => {
    const seen = seenConversation.current;
    if (seen.running === running && seen.conversationId === conversationId) return;
    seenConversation.current = { running, conversationId };
    if (standaloneOwner !== null && connection.kind === 'open') void refetchSessions();
  }, [standaloneOwner, connection.kind, running, conversationId, refetchSessions]);
  // A slot lost (1011) and given back: connect again without the reader's click.
  const previousStatus = useRef(worktreeStatus);
  const { reconnectQuietly } = chat;
  const disconnect = connection.kind === 'disconnected' ? connection.disconnect : null;
  useEffect(() => {
    const before = previousStatus.current;
    previousStatus.current = worktreeStatus;
    if (shouldReconnectOnWorktree(before, worktreeStatus, disconnect)) reconnectQuietly();
  }, [worktreeStatus, disconnect, reconnectQuietly]);
  const notice: ClaudeChatNoticeState | null = connection.kind === 'open' ? null : connection;
  return (
    <ClaudeChatView
      readableWidth={readableWidth}
      state={chat.state}
      notice={notice}
      model={chat.model}
      effort={chat.effort}
      mode={chat.mode}
      sessions={sessions.data ?? NO_SESSIONS}
      chatId={chatId}
      draftKey={draftKey}
      draftFallbackKey={draftFallbackKey}
      emptyNote={emptyNote}
      onSend={chat.send}
      onRestoredTaken={chat.restoredTaken}
      onAnswer={chat.answer}
      onAnswerQuestion={chat.answerQuestion}
      onInterrupt={chat.interrupt}
      onListCommands={chat.listCommands}
      onEnd={chat.stop}
      onSelectConversation={chat.selectConversation}
      onRefreshSessions={() => void sessions.refetch()}
      onModel={chat.changeModel}
      onEffort={chat.changeEffort}
      onMode={chat.changeMode}
      onDismissError={chat.dismissError}
      onReconnect={chat.reconnect}
      onRewindOpen={chat.openRewind}
      onRewindCancel={chat.closeRewind}
      onRewind={chat.rewind}
      onOpenAgent={chat.openAgent}
      onViewAgents={chat.viewAgents}
      onAgentInlineShown={chat.agentInlineShown}
      login={login}
      botId={botOwner ?? undefined}
      hideControls={standaloneOwner !== null}
    />
  );
}

/**
 * The Claude chat tab of the right panel (Issue #960, docs/design.md §47). Mounted only while
 * Claude is the shown tab, so closing the panel or switching to another tab unmounts it and closes
 * the connection (the process stays, Issue #988). It does not take the focus when it mounts
 * (opening never moves it, §13「レールと 1 区画ずつの表示」「フォーカス」: the chat is remounted by a tab
 * switch, the Commits fallback and the app's start, and j/k/`b` would be typed into the box). Like the
 * terminal (§27) it needs the startup token: the server refuses the WebSocket without one, so the chat says so up front.
 * The Develop screen (§59) passes `chatId` (one of the worktree's chats, §59 「1 つのワークツリーで複数のセッション」; the right panel does not: the default chat) and puts it in the middle of a wide pane with `readableWidth`: the bands
 * (controls, strips, composer) span the whole pane and only their contents keep a readable width.
 */
export function ClaudeChat({
  sessionId,
  chatId,
  draftChatId,
  draftDefault,
  readableWidth = false,
  terminalScope = 'review',
}: {
  sessionId: number;
  chatId?: number;
  /**
   * The id of the chat the box's draft is kept under (§66), for a caller that knows it while the connection is made
   * without `chatId` (the Develop screen's default chat); defaults to `chatId`. The connection's `key` ignores it.
   */
  draftChatId?: number;
  /** The chat of `draftChatId` is the session's default (first) chat: what was typed before its row appeared (`sessionId:`) is its too. */
  draftDefault?: boolean;
  readableWidth?: boolean;
  /** Whose terminal the account_error note's button opens: the Review mode's (default) or the Develop mode's (§47, §59). */
  terminalScope?: TerminalScope;
}) {
  const info = useSession(sessionId).data;
  // The device token from outside (§98), the startup token on the Mac: the same one the requests carry.
  const token = getRequestToken();

  if (token === null) return <ClaudeChatNotice state={{ kind: 'no-token' }} />;
  if (info?.worktree_status === 'missing') {
    return <ClaudeChatNotice state={{ kind: 'worktree-missing', path: info.worktree_path }} />;
  }
  // `key`: another session is another conversation, with its own connection.
  return <SessionConnected key={`${sessionId}:${chatId ?? ''}`} sessionId={sessionId} chatId={chatId} draftChatId={draftChatId} draftDefault={draftDefault} token={token} worktreeStatus={info?.worktree_status} readableWidth={readableWidth} terminalScope={terminalScope} />;
}

/** The session's chat: its terminal gets the login button (§47), its box's draft is kept under `<session>:<chat>` (§66). */
function SessionConnected({
  sessionId,
  chatId,
  draftChatId,
  draftDefault,
  token,
  worktreeStatus,
  readableWidth,
  terminalScope,
}: {
  sessionId: number;
  chatId: number | undefined;
  draftChatId: number | undefined;
  draftDefault: boolean | undefined;
  token: string;
  worktreeStatus: string | undefined;
  readableWidth: boolean;
  terminalScope: TerminalScope;
}) {
  const login = useLoginInTerminal(sessionId, terminalScope);
  // The "Log in in terminal" button opens a shell: not from outside (§98).
  const canTerminal = useCan(terminalScope === 'develop' ? 'developTerminal' : 'terminal');
  return (
    <Connected
      owner={sessionId}
      chatId={chatId}
      draftKey={`${sessionId}:${draftChatId ?? chatId ?? ''}`}
      draftFallbackKey={draftChatId !== undefined && draftDefault === true ? `${sessionId}:` : undefined}
      token={token}
      worktreeStatus={worktreeStatus}
      readableWidth={readableWidth}
      login={canTerminal ? login : undefined}
      takesNotes={terminalScope === 'develop'}
    />
  );
}

/**
 * A bot's chat (Issue #1347, docs/design.md §76): the same chat on the bot's own WebSocket. A bot has one chat, so its box's draft is kept
 * under `bot:<id>` (a session's keys are `<session>:<chat>`, so they never meet). It has no worktree and no terminal: the
 * account_error note has no `Log in in terminal` button (its text says to run `claude auth login` in a terminal).
 */
export function BotChat({ botId, readableWidth = false }: { botId: number; readableWidth?: boolean }) {
  const t = useT();
  const token = getToken();
  // The chat's texts that say worktree or session read for a bot below this (`ChatKind`).
  if (token === null) return <ChatKindContext.Provider value="bot"><ClaudeChatNotice state={{ kind: 'no-token' }} /></ChatKindContext.Provider>;
  return (
    <ChatKindContext.Provider value="bot">
    <Connected
      key={`bot:${botId}`}
      owner={{ bot: botId }}
      chatId={undefined}
      draftKey={botDraftKey(botId)}
      draftFallbackKey={undefined}
      token={token}
      worktreeStatus={undefined}
      readableWidth={readableWidth}
      login={undefined}
      emptyNote={t('claudeChat.empty.bot')}
    />
    </ChatKindContext.Provider>
  );
}

/**
 * A standalone chat (Issue #1546, docs/design.md §104): the same chat on its own WebSocket, like a bot's, with no worktree and no terminal. It has
 * one conversation, so the conversation picker and `New conversation` are not drawn (the list on the left is the history, and `+` starts a new
 * one); the draft is kept under `chat:<id>`.
 */
export function StandaloneChat({ chatId, readableWidth = false }: { chatId: number; readableWidth?: boolean }) {
  const t = useT();
  const token = getToken();
  if (token === null) return <ChatKindContext.Provider value="standalone"><ClaudeChatNotice state={{ kind: 'no-token' }} /></ChatKindContext.Provider>;
  return (
    <ChatKindContext.Provider value="standalone">
      <Connected
        key={`chat:${chatId}`}
        owner={{ standalone: chatId }}
        chatId={undefined}
        draftKey={standaloneDraftKey(chatId)}
        draftFallbackKey={undefined}
        token={token}
        worktreeStatus={undefined}
        readableWidth={readableWidth}
        login={undefined}
        emptyNote={t('claudeChat.empty.standalone')}
      />
    </ChatKindContext.Provider>
  );
}
