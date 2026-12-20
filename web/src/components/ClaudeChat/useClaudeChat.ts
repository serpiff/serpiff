// The Claude chat's WebSocket and the state it builds (docs/design.md §47). One connection per
// owner, a session or a bot (§76; mount with a `key` of it); the decisions (what to do after a close, how an event
// changes the screen, what a send does) are `lib/claudeChat*.ts`'s, pure and tested.

import { useCallback, useEffect, useRef, useState } from 'react';

import { type ChatAttachment, toWireAttachment } from '../../lib/chatAttachments';
import {
  type ChatAction,
  type ChatEffort,
  type ChatMode,
  type ChatModel,
  type ChatState,
  chatModeValue,
  chatReducer,
  effortLevelsOf,
  type ClientMessage,
  clientMessage,
  decideSend,
  initialChatState,
  isChatEffort,
  AGENT_RETRIES,
  nextQueued,
  openAgentRequest,
  parseServerEvent,
  resumeTargetOf,
  type ResumeTarget,
  type RewindChoice,
  rewindRequest,
  roundEffort,
} from '../../lib/claudeChat';
import {
  type ChatDisconnect,
  type ChatOwner,
  claudeChatUrl,
  decideChatReconnect,
} from '../../lib/claudeChatConnection';
import { useChatEffort, useChatMode, useChatModel } from '../../lib/claudeChatPrefs';
import { currentT } from '../../i18n';
import { isRemoteMode } from '../../lib/remoteAccess';
import { useUnsentWork } from '../../lib/unsentWork';
import { useAppStore } from '../../store';

/** What the connection looks like when it is not simply open. */
export type ChatConnection =
  | { kind: 'connecting' }
  | { kind: 'reconnecting'; attempt: number; delayMs: number }
  | { kind: 'disconnected'; disconnect: ChatDisconnect }
  | { kind: 'open' };

export interface ClaudeChatApi {
  state: ChatState;
  connection: ChatConnection;
  /** The reader's choices (saved), which the next `start` uses. */
  model: ChatModel;
  effort: ChatEffort;
  mode: ChatMode;
  /** Whether the message was taken (sent or queued); `false` leaves it with the reader. */
  send: (text: string, attachments?: ChatAttachment[]) => boolean;
  answer: (requestId: string, allow: boolean, always: boolean) => void;
  /** Answers an AskUserQuestion (docs/design.md §87): `null` declines. The card stays until the server's `permission_answered`. */
  answerQuestion: (requestId: string, answers: Record<string, string> | null) => boolean;
  interrupt: () => void;
  stop: () => void;
  /** `null`: a new conversation; else continue (or branch) that Claude Code session. */
  selectConversation: (target: ResumeTarget | null) => void;
  changeModel: (model: ChatModel) => void;
  changeEffort: (effort: ChatEffort) => void;
  changeMode: (mode: ChatMode) => void;
  dismissError: () => void;
  /** The box took the files of `state.restored` into its row. */
  restoredTaken: () => void;
  /** The click: the server may start a worktree assignment for it. */
  reconnect: () => void;
  /** The same without that: the worktree is back by itself. */
  reconnectQuietly: () => void;
  /** Opens the rewind dialog for a message and asks the server what restoring the code would do. */
  openRewind: (messageId: string) => void;
  closeRewind: () => void;
  /** `choice`: what to restore (docs/design.md §61). */
  rewind: (choice: RewindChoice) => void;
  /** An `Agent` row or the background strip was pressed (docs/design.md §71): show the sub-agent and ask for its conversation. */
  openAgent: (target: { toolUseId?: string; agentId?: string; nested?: boolean }) => void;
  /** The view is the first of this path of sub-agents (`[]`: the parent). */
  viewAgents: (path: string[]) => void;
  /** Asks the server for the skills and commands of the box's completion (§73), unless this connection already has them or is waiting for them. */
  listCommands: (again?: boolean) => void;
  /** An `Agent` row given up on has opened in place: it will not open again. */
  agentInlineShown: (toolUseId: string) => void;
}

/** How long to wait before asking again for a running sub-agent's conversation that was not there yet
 * (`AGENT_RETRIES` asks in all, the first included). */
const AGENT_RETRY_MS = 1500;

function sendMessage(text: string, attachments: readonly ChatAttachment[]): ClientMessage {
  return { type: 'send', text, ...(attachments.length > 0 ? { attachments: attachments.map(toWireAttachment) } : {}) };
}

export function useClaudeChat(owner: ChatOwner, token: string, chatId?: number): ClaudeChatApi {
  // The owner is read as two numbers: an object made at each render must not restart the connection (§76).
  const sessionId = typeof owner === 'number' ? owner : null;
  const botId = typeof owner === 'number' || !('bot' in owner) ? null : owner.bot;
  const standaloneId = typeof owner === 'number' || !('standalone' in owner) ? null : owner.standalone;
  const [state, setState] = useState<ChatState>(initialChatState);
  const stateRef = useRef(state);
  // Messages waiting to be sent are in this memory only (§107).
  useUnsentWork(state.queued.some((q) => q.text.trim() !== '' || q.attachments.length > 0));
  const [connection, setConnection] = useState<ChatConnection>({ kind: 'connecting' });
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<((open: boolean) => void) | null>(null);
  // A bot keeps its own choices, apart from the sessions' (§76).
  // A standalone chat keeps its own, one set for all of them (§104).
  const scope = standaloneId !== null ? 'standalone' : botId === null ? 'session' : 'bot';
  const [model, setModelPref] = useChatModel(scope);
  const [mode, setModePref] = useChatMode(scope);
  const [effort, setEffortPref] = useChatEffort(scope);
  const prefsRef = useRef({ model, mode, effort });
  useEffect(() => {
    prefsRef.current = { model, mode, effort };
  }, [model, mode, effort]);

  // The reducer runs here (not in `useReducer`) so a handler can read the state its action
  // produced, right away: a queued message is sent the moment the last request is answered.
  const apply = useCallback((action: ChatAction) => {
    stateRef.current = chatReducer(stateRef.current, action);
    setState(stateRef.current);
  }, []);

  const post = useCallback((message: ClientMessage): boolean => {
    const socket = socketRef.current;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(clientMessage(message));
    return true;
  }, []);

  const startMessage = useCallback((resume?: ResumeTarget): Extract<ClientMessage, { type: 'start' }> => {
    const { model: m, mode: md, effort: ef } = prefsRef.current;
    // The saved effort, rounded to what the model offers (a model without effort gets it as saved; `claude` ignores it).
    const sent = roundEffort(ef, effortLevelsOf(stateRef.current.models, null, m));
    return { type: 'start', model: m, mode: chatModeValue(md), effort: sent, ...(resume ? { resume } : {}) };
  }, []);

  // No process runs: `start` one (resuming the conversation when it is known) and write the message right after it.
  const startAndSend = useCallback(
    (text: string, attachments: ChatAttachment[]): boolean => {
      const resume = resumeTargetOf(stateRef.current);
      // The screen shows what the start asked for (model, effort) until the `model` / `mode` / `effort`
      // right after `started` come.
      const message = startMessage(resume ?? undefined);
      if (!post(message)) return false;
      apply({ type: 'starting', paired: true, resume, text, attachments, model: message.model, effort: message.effort });
      post(sendMessage(text, attachments));
      return true;
    },
    [apply, post, startMessage],
  );

  const flushQueue = useCallback(() => {
    for (;;) {
      const next = nextQueued(stateRef.current);
      if (next === null) return;
      if (stateRef.current.running) {
        if (!post(sendMessage(next.text, next.attachments))) return;
        apply({ type: 'sent', text: next.text, attachments: next.attachments });
      } else if (!startAndSend(next.text, next.attachments)) return;
      apply({ type: 'unqueue' });
    }
  }, [apply, post, startAndSend]);

  useEffect(() => {
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let openedAt: number | null = null;
    // From outside (§98) the automatic reconnect waits while the page is in the background: a PWA that went there must not take the chat back, unasked, from the
    // Mac that took it over (§47: one connection per chat, the later one wins). `parked` is that wait; coming to the front connects once.
    let parked = false;
    const holdsInBackground = () => isRemoteMode() && document.hidden;

    function connect(open = false) {
      if (disposed) return;
      const sock = new WebSocket(claudeChatUrl(standaloneId !== null ? { standalone: standaloneId } : botId === null ? (sessionId as number) : { bot: botId }, token, location, open, chatId));
      socketRef.current = sock;
      sock.onopen = () => {
        if (disposed || socketRef.current !== sock) return;
        openedAt = Date.now();
        // The server replays what it kept, then `replayed`: start from nothing.
        apply({ type: 'open' });
        setConnection({ kind: 'open' });
      };
      sock.onmessage = (ev: MessageEvent<unknown>) => {
        if (disposed || socketRef.current !== sock || typeof ev.data !== 'string') return;
        const event = parseServerEvent(ev.data);
        if (event === null) return;
        apply({ type: 'server', event, at: Date.now() });
        if (event.type === 'rewound') {
          const n = event.files_changed;
          const t = currentT();
          useAppStore.getState().pushToast(n > 0 ? t(n === 1 ? 'claudeChat.rewind.toastOneFile' : 'claudeChat.rewind.toastFiles', { n }) : t('claudeChat.rewind.toast'));
        }
        if (event.type === 'replayed') {
          // The replay does not hold what a sub-agent said: ask again for the ones being watched (§71).
          for (const agentId of stateRef.current.view) post({ type: 'agent_history', agent_id: agentId });
        }
        if (stateRef.current.resync) {
          // A refused start: the screen is unsure of the server. Reconnecting replays the truth.
          apply({ type: 'resynced' });
          reconnectRef.current?.(false);
          return;
        }
        flushQueue();
      };
      sock.onclose = (ev) => {
        if (disposed || socketRef.current !== sock) return;
        socketRef.current = null;
        apply({ type: 'closed' });
        const openMs = openedAt === null ? null : Date.now() - openedAt;
        openedAt = null;
        const decision = decideChatReconnect(ev.code, ev.reason, attempt, openMs);
        if (decision.action === 'retry') {
          attempt = decision.attempt;
          setConnection({ kind: 'reconnecting', attempt, delayMs: decision.delayMs });
          if (holdsInBackground()) parked = true;
          else retryTimer = setTimeout(retry, decision.delayMs);
        } else {
          attempt = 0;
          setConnection({ kind: 'disconnected', disconnect: decision.disconnect });
        }
      };
    }

    function retry() {
      if (holdsInBackground()) {
        parked = true;
        return;
      }
      connect(false);
    }

    const onVisible = () => {
      if (document.hidden || !parked || disposed) return;
      parked = false;
      clearTimeout(retryTimer);
      connect(false);
    };
    if (isRemoteMode()) document.addEventListener('visibilitychange', onVisible);

    reconnectRef.current = (open) => {
      parked = false;
      clearTimeout(retryTimer);
      clearTimeout(startTimer);
      attempt = 0;
      setConnection({ kind: 'connecting' });
      if (socketRef.current !== null) {
        const old = socketRef.current;
        socketRef.current = null;
        // The dropped socket is a close like any other: what was held back comes back to the box.
        apply({ type: 'closed' });
        old.close();
      }
      connect(open);
    };

    // Not synchronously: React StrictMode mounts, cleans up and mounts again at once, and a
    // socket closed while still CONNECTING can be attached by the server after the second one,
    // which would then be replaced (4001).
    const startTimer = setTimeout(() => connect(false), 0);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(startTimer);
      clearTimeout(retryTimer);
      socketRef.current?.close();
      socketRef.current = null;
      reconnectRef.current = null;
    };
  }, [sessionId, botId, standaloneId, token, chatId, apply, flushQueue, post]);

  const send = useCallback(
    (text: string, attachments: ChatAttachment[] = []): boolean => {
      const decision = decideSend(stateRef.current, text, attachments.length > 0);
      switch (decision.action) {
        case 'ignore':
          return false;
        case 'queue':
          apply({ type: 'queue', text, attachments, forRun: decision.forRun === true });
          return true;
        case 'send':
          if (!post(sendMessage(text, attachments))) return false;
          apply({ type: 'sent', text, attachments });
          apply({ type: 'clearError' });
          return true;
        case 'start':
          return startAndSend(text, attachments);
      }
    },
    [apply, post, startAndSend],
  );

  const answer = useCallback(
    (requestId: string, allow: boolean, always: boolean) => {
      if (!post({ type: 'permission', request_id: requestId, allow, ...(allow && always ? { always: true } : {}) })) return;
      apply({ type: 'answered', requestId, allow, always });
      flushQueue();
    },
    [apply, post, flushQueue],
  );

  const answerQuestion = useCallback(
    (requestId: string, answers: Record<string, string> | null): boolean => {
      if (!post({ type: 'permission', request_id: requestId, allow: answers !== null, ...(answers === null ? {} : { answers }) })) return false;
      apply({ type: 'questionSent', requestId });
      return true;
    },
    [apply, post],
  );

  // Ends the conversation: the server stops the process (if any) and forgets the conversation, so
  // the screen shows a new one at once, and the `exited` that follows is not shown.
  const stop = useCallback(() => {
    if (post({ type: 'stop' })) apply({ type: 'newConversation' });
  }, [apply, post]);

  const selectConversation = useCallback(
    (target: ResumeTarget | null) => {
      if (target === null) {
        // No process is started for an empty conversation: the first message starts it.
        stop();
        return;
      }
      // `start` replaces the running conversation (the old process is stopped by the server).
      const message = startMessage(target);
      if (post(message)) apply({ type: 'select', target, model: message.model, effort: message.effort });
    },
    [apply, post, startMessage, stop],
  );

  const changeModel = useCallback(
    (next: ChatModel) => {
      setModelPref(next);
      // During a scheduled run the server refuses a change (§77): only the saved choice, for the next start.
      if (!stateRef.current.running || stateRef.current.scheduledRun !== null || !post({ type: 'set_model', model: next })) return;
      // The effort the conversation has now (before the change), then what the new model offers of it.
      const before = stateRef.current;
      const current = isChatEffort(before.effort) ? before.effort : prefsRef.current.effort;
      apply({ type: 'setModel', model: next });
      // The server keeps its effort over a model change: one the new model lacks is rounded, and sent so what runs is what is
      // shown. The saved choice is not touched, and the conversation stays at the rounded value if the model is changed back.
      const levels = effortLevelsOf(stateRef.current.models, next, next);
      const rounded = roundEffort(current, levels);
      if (levels.length > 0 && rounded !== current && post({ type: 'set_effort', effort: rounded })) apply({ type: 'setEffort', effort: rounded });
    },
    [apply, post, setModelPref],
  );

  const changeEffort = useCallback(
    (next: ChatEffort) => {
      setEffortPref(next);
      if (stateRef.current.running && stateRef.current.scheduledRun === null && post({ type: 'set_effort', effort: next })) apply({ type: 'setEffort', effort: next });
    },
    [apply, post, setEffortPref],
  );

  const changeMode = useCallback(
    (next: ChatMode) => {
      setModePref(next);
      if (stateRef.current.running && stateRef.current.scheduledRun === null) {
        const value = chatModeValue(next);
        if (post({ type: 'set_mode', mode: value })) apply({ type: 'setMode', mode: value });
      }
    },
    [apply, post, setModePref],
  );

  const openRewind = useCallback(
    (messageId: string) => {
      const item = stateRef.current.items.find((i) => i.kind === 'user' && i.uuid === messageId);
      if (item === undefined || item.kind !== 'user') return;
      if (!post({ type: 'rewind_preview', user_message_id: messageId })) return;
      apply({ type: 'rewindOpen', messageId, text: item.text });
    },
    [apply, post],
  );

  const rewind = useCallback(
    (choice: RewindChoice) => {
      const dialog = stateRef.current.rewind;
      if (dialog === null || dialog.busy) return;
      if (post(rewindRequest(dialog.messageId, choice))) apply({ type: 'rewindSubmit', choice });
    },
    [apply, post],
  );

  // Per connection (the reducer starts a connection from `none`): asked once; `failed` is asked again, on the next `/` (§73).
  // `again`: a failure is asked once more (the `/` was just typed, or the connection just became ready); otherwise only a first ask.
  const listCommands = useCallback((again = false) => {
    const status = stateRef.current.commands.status;
    if (status !== 'none' && !(status === 'failed' && again)) return;
    if (post({ type: 'list_commands' })) apply({ type: 'commandsRequested' });
  }, [apply, post]);

  const openAgent = useCallback(
    (target: { toolUseId?: string; agentId?: string; nested?: boolean }) => {
      const request = openAgentRequest(stateRef.current, target);
      if (request !== null && !post(request)) return;
      apply({ type: 'openAgent', ...target });
    },
    [apply, post],
  );

  // A sub-agent opened right after it started has no transcript yet: ask again a little later (§71).
  const viewedId = state.view[state.view.length - 1];
  const viewed = viewedId === undefined ? undefined : state.agents[viewedId];
  const retryId = viewed !== undefined && viewed.history === 'unavailable' && viewed.status === 'running' && viewed.tries < AGENT_RETRIES ? viewed.agentId : null;
  const retryTries = viewed?.tries ?? 0;
  useEffect(() => {
    if (retryId === null) return;
    const timer = setTimeout(() => {
      if (post({ type: 'agent_history', agent_id: retryId })) apply({ type: 'agentRetry', agentId: retryId });
    }, AGENT_RETRY_MS);
    return () => clearTimeout(timer);
  }, [retryId, retryTries, apply, post]);

  // A sub-agent watched that ended without a record: its transcript may be there now, once more (§71).
  const endRetryId = viewed !== undefined && viewed.history === 'unavailable' && viewed.status !== 'running' && !viewed.endRetried ? viewed.agentId : null;
  useEffect(() => {
    if (endRetryId === null) return;
    if (post({ type: 'agent_history', agent_id: endRetryId })) apply({ type: 'agentRetry', agentId: endRetryId, ended: true });
  }, [endRetryId, apply, post]);

  return {
    listCommands,
    openAgent,
    agentInlineShown: useCallback((toolUseId: string) => apply({ type: 'agentInlineShown', toolUseId }), [apply]),
    viewAgents: useCallback((path: string[]) => apply({ type: 'viewAgents', path }), [apply]),
    state,
    connection,
    model,
    mode,
    effort,
    send,
    answer,
    answerQuestion,
    interrupt: useCallback(() => void post({ type: 'interrupt' }), [post]),
    stop,
    selectConversation,
    changeModel,
    changeEffort,
    changeMode,
    restoredTaken: useCallback(() => apply({ type: 'restoredTaken' }), [apply]),
    dismissError: useCallback(() => apply({ type: 'clearError' }), [apply]),
    // The click: the server may start a worktree assignment for it.
    reconnect: useCallback(() => reconnectRef.current?.(true), []),
    reconnectQuietly: useCallback(() => reconnectRef.current?.(false), []),
    openRewind,
    closeRewind: useCallback(() => apply({ type: 'rewindClose' }), [apply]),
    rewind,
  };
}
