import { useCallback, useEffect, useRef, useState } from 'react';

import { useCan } from '../../lib/useCan';
import { useChatT } from './ChatKind';
import type { ChatAttachment } from '../../lib/chatAttachments';
import { backgroundAgents, type ChatEffort, type ChatMode, type ChatModel, type ChatState, chatErrorMessage, type ClaudeSessionSummary, hasPendingPermission, pendingQuestion, resultSummary, type ResumeTarget, type RewindChoice, viewedAgent } from '../../lib/claudeChat';
import { Button } from '../Button/Button';
import { AgentView } from './AgentView';
import { BackgroundStrip } from './BackgroundStrip';
import { chatInputHistory } from '../../lib/chatInputHistory';
import { ChatComposer } from './ChatComposer';
import { ChatControls } from './ChatControls';
import { ChatTimeline, type ChatTimelineHandle, type ScrollMemory } from './ChatTimeline';
import { QuestionPanel } from './QuestionPanel';
import { RewindDialog } from './RewindDialog';
import { ClaudeChatNotice, type ClaudeChatNoticeState } from './ClaudeChatNotice';
import styles from './ClaudeChat.module.css';

/** The overlay goes this long after the last `dragover`. */
export const DRAG_IDLE_MS = 1000;
/** ... and this long after a `dragleave` to nowhere (the drag left the window). */
export const DRAG_LEAVE_MS = 300;

export interface ClaudeChatViewProps {
  /** In a wide pane (the Develop screen, docs/design.md §59): the bands span it, their contents keep a readable width. */
  readableWidth?: boolean;
  state: ChatState;
  /** The connection strip (`null`: connected). */
  notice: ClaudeChatNoticeState | null;
  model: ChatModel;
  effort: ChatEffort;
  mode: ChatMode;
  sessions: readonly ClaudeSessionSummary[];
  /** The Develop screen's chat (§59); none for the right panel's. */
  chatId?: number;
  /** What the empty conversation says instead of the worktree's (a bot's, §76). */
  emptyNote?: string;
  /** The key the message box's unsent text is kept under (§66); none in Storybook: nothing is kept. */
  draftKey?: string;
  /** A second key whose draft is merged into this box's (§66). */
  draftFallbackKey?: string;
  onSend: (text: string, attachments: ChatAttachment[]) => boolean;
  onRestoredTaken?: () => void;
  /** The drop overlay showing from the start (for Storybook). */
  initialDragging?: boolean;
  onAnswer: (requestId: string, allow: boolean, always: boolean) => void;
  /** Answers a question (docs/design.md §87); `null`: declined. `false`: it could not be sent. Without it (Storybook, tests) the panel's buttons do nothing. */
  onAnswerQuestion?: (requestId: string, answers: Record<string, string> | null) => boolean;
  onInterrupt: () => void;
  /** The box asks for the skills of its completion (§73); none (Storybook, tests) asks nothing. */
  onListCommands?: (again?: boolean) => void;
  onEnd: () => void;
  onSelectConversation: (target: ResumeTarget | null) => void;
  onRefreshSessions?: () => void;
  onModel: (model: ChatModel) => void;
  onEffort: (effort: ChatEffort) => void;
  onMode: (mode: ChatMode) => void;
  onDismissError: () => void;
  onReconnect: () => void;
  /** The account_error note's "Log in in terminal" button (§47); none (Storybook, tests) shows no button. */
  login?: { onClick: () => boolean | void; disabledReason: string | null; drops?: number };
  /** Rewinding (docs/design.md §61); without these no message has the button. */
  onRewindOpen?: (messageId: string) => void;
  onRewindCancel?: () => void;
  onRewind?: (choice: RewindChoice) => void;
  /** Sub-agents (docs/design.md §71): an `Agent` row was pressed (`nested`: inside a sub-agent's view), or the background strip (`agentId`). */
  onOpenAgent?: (target: { toolUseId?: string; agentId?: string; nested?: boolean }) => void;
  /** The view is the first of this path (`[]`: the parent). */
  onViewAgents?: (path: string[]) => void;
  /** An `Agent` row given up on has opened in place. */
  onAgentInlineShown?: (toolUseId: string) => void;
  /** A bot's chat (docs/design.md §84): the cards of a look around's suggestions can dismiss and ask. */
  botId?: number;
  /** A standalone chat (docs/design.md §104): the conversation picker and the button that ends the conversation are not drawn. */
  hideControls?: boolean;
}

/** The chat as drawn (docs/design.md §47 "画面"): everything comes in as props, so Storybook can
 * show each state; `ClaudeChat` wires it to the WebSocket. */
export function ClaudeChatView(p: ClaudeChatViewProps) {
  const t = useChatT();
  const { state } = p;
  const agent = viewedAgent(state);
  // The one being shown is not listed again.
  // The question waiting (§87) takes the box's place and shows its own refusal.
  // A sub-agent's view hides the box with the question in it (still mounted, so what was chosen stays).
  const question = pendingQuestion(state);
  const background = backgroundAgents(state).filter((a) => a.agentId !== agent?.agentId);
  // The parent's scroll, put back when its timeline is drawn again after a sub-agent's view (docs/design.md §71).
  const parentScroll = useRef<ScrollMemory | null>(null);
  const timeline = useRef<ChatTimelineHandle>(null);
  // An accepted send (also into the waiting line) goes to the end and follows again (docs/design.md §47, Issue #1343).
  const send = (text: string, attachments: ChatAttachment[]) => {
    const accepted = p.onSend(text, attachments);
    if (accepted) timeline.current?.toEnd();
    return accepted;
  };
  // Back from a sub-agent: the focus goes to the `Agent` row that opened it.
  const prevView = useRef<string[]>([]);
  useEffect(() => {
    const prev = prevView.current;
    prevView.current = state.view;
    // Opened (or another one shown): the focus goes to the parent's item in the strip, where they go back from.
    if (state.view.length > prev.length || (state.view.length === prev.length && state.view[state.view.length - 1] !== prev[prev.length - 1])) {
      chatRef.current?.querySelector<HTMLElement>('[data-agent-parent]')?.focus();
      return;
    }
    if (state.view.length >= prev.length) return;
    const tool = state.agents[prev[state.view.length]]?.toolUseId;
    if (tool != null) chatRef.current?.querySelector<HTMLElement>(`[data-agent-open="${CSS.escape(tool)}"]`)?.focus();
  }, [state.view, state.agents]);
  const chatRef = useRef<HTMLDivElement>(null);
  const [boxFilled, setBoxFilled] = useState(false);
  const onFilledChange = useCallback((filled: boolean) => setBoxFilled(filled), []);
  // A suggestion's "Ask" puts its text in the box (not sent).
  const [asked, setAsked] = useState<{ seq: number; text: string } | null>(null);
  const onAsk = useCallback((text: string) => setAsked((a) => ({ seq: (a?.seq ?? 0) + 1, text })), []);
  // A conversation another process runs cannot be resumed (§47), so it cannot be rewound either.
  // A branch whose session id is not known yet (`init` comes with the first message) cannot be rewound either.
  const unknownBranch = state.selection?.fork === true && state.sessionId === null;
  const elsewhere = unknownBranch || !state.running && state.sessionId !== null && p.sessions.some((s) => s.session_id === state.sessionId && s.running);
  // The whole chat is the drop target (docs/design.md §63). The overlay shows while `dragover`
  // keeps coming (the browser repeats it every few hundred ms over the target) and goes
  // `DRAG_IDLE_MS` after the last one, so a child that leaves the DOM mid-drag cannot strand it.
  // It also goes at once when the drag leaves the chat, ends or is dropped anywhere.
  const [dragging, setDragging] = useState(p.initialDragging ?? false);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [dropped, setDropped] = useState<{ seq: number; files: File[] } | null>(null);
  const hide = () => {
    clearTimeout(idle.current);
    setDragging(false);
  };
  const show = (ms = DRAG_IDLE_MS) => {
    setDragging(true);
    clearTimeout(idle.current);
    idle.current = setTimeout(() => setDragging(false), ms);
  };
  useEffect(() => {
    const off = () => {
      clearTimeout(idle.current);
      setDragging(false);
    };
    window.addEventListener('drop', off);
    window.addEventListener('dragend', off);
    return () => {
      window.removeEventListener('drop', off);
      window.removeEventListener('dragend', off);
      clearTimeout(idle.current);
    };
  }, []);
  // Files are taken only where there is a box to take them: not in a sub-agent's view, nor under a question (§87).
  // Not from outside, nor on the narrow screen (§98): there is no clip and the server refuses attachments.
  const canAttach = useCan('chatAttach');
  const canRewind = useCan('chatRewind');
  const accepting = canAttach && agent === null && question === null;
  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');
  return (
    <div
      ref={chatRef}
      className={styles.chat}
      data-claude-chat
      data-readable-width={p.readableWidth ? 'true' : undefined}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        // A sub-agent's view has no box to drop into (§71): the drag is still taken, so the file is not opened by the browser.
        if (accepting) show();
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = accepting ? 'copy' : 'none';
        if (accepting) show();
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        // `null` is a drag that left the window (or a child that is gone): a shorter timer decides;
        // an element outside the chat hides it at once.
        const to = e.relatedTarget;
        if (to === null) show(DRAG_LEAVE_MS);
        else if (to instanceof Node && !e.currentTarget.contains(to)) hide();
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        hide();
        const files = Array.from(e.dataTransfer.files);
        if (accepting && files.length > 0) setDropped((prev) => ({ seq: (prev?.seq ?? 0) + 1, files }));
      }}
    >
      {p.hideControls !== true && (
        <ChatControls
          state={state}
          sessions={p.sessions}
          chatId={p.chatId}
          onSelectConversation={p.onSelectConversation}
          onRefreshSessions={p.onRefreshSessions}
          onEnd={p.onEnd}
        />
      )}
      {p.notice !== null && <ClaudeChatNotice state={p.notice} onAction={p.onReconnect} />}
      {agent !== null ? (
        <AgentView
          state={state}
          agent={agent}
          onViewAgents={(path) => p.onViewAgents?.(path)}
          onAgentInlineShown={p.onAgentInlineShown}
          onOpenAgent={(toolUseId, nested) => p.onOpenAgent?.({ toolUseId, nested })}
        />
      ) : (
        <ChatTimeline
          ref={timeline}
          state={state}
          onAnswer={p.onAnswer}
          onOpenAgent={p.onOpenAgent === undefined ? undefined : (toolUseId) => p.onOpenAgent?.({ toolUseId })}
          scrollMemory={parentScroll}
          onAgentInlineShown={p.onAgentInlineShown}
          onRewind={elsewhere || !canRewind ? undefined : p.onRewindOpen}
          login={p.login}
          emptyNote={p.emptyNote}
          suggestions={p.botId === undefined ? undefined : { botId: p.botId, boxFilled, onAsk }}
        />
      )}
      {state.error !== null && (
        <div className={`${styles.strip} ${styles.danger} ${styles.errorStrip}`} role="alert">
          <span className={styles.errorText}>{chatErrorMessage(state.error, t)}</span>
          <Button size="xs" onClick={p.onDismissError}>
            {t('claudeChat.dismiss')}
          </Button>
        </div>
      )}
      <div className={styles.status} aria-live="polite">
        {state.busy && <span className={styles.visuallyHidden}>{t('claudeChat.working')}</span>}
        {state.lastResult !== null && (
          <span
            className={state.lastResult.isError ? `${styles.resultLine} ${styles.resultError}` : styles.resultLine}
            title={state.lastResult.message ?? undefined}
          >
            {resultSummary(state.lastResult, t)}
          </span>
        )}
      </div>
      {state.lastResult?.isError === true && state.lastResult.message !== null && (
        <div className={`${styles.status} ${styles.resultMessage}`}>{state.lastResult.message}</div>
      )}
      {(agent !== null || background.length > 0) && (
        <BackgroundStrip
          agents={background}
          parent={agent === null ? undefined : { busy: state.busy, permission: hasPendingPermission(state), onBack: () => p.onViewAgents?.([]) }}
          onOpen={(agentId) => p.onOpenAgent?.({ agentId })}
        />
      )}
      {dragging && accepting && (
        <div className={styles.dropOverlay} data-chat-drop-overlay>
          {t('claudeChat.attach.drop')}
        </div>
      )}
      <div style={{ display: agent === null ? 'contents' : 'none' }} data-chat-composer-slot>
        <ChatComposer asking={question === null ? undefined : <QuestionPanel key={question.requestId} item={question} ready={state.ready} onAnswer={p.onAnswerQuestion ?? (() => false)} />} busy={state.busy} ready={state.ready} onSend={send} onInterrupt={p.onInterrupt} onListCommands={p.onListCommands} chat={state} model={p.model} effort={p.effort} mode={p.mode} onModel={p.onModel} onEffort={p.onEffort} onMode={p.onMode} restored={state.restored} prefill={state.prefill} fill={asked} onFilledChange={onFilledChange} history={() => chatInputHistory(state)} dropped={dropped} onRestoredTaken={p.onRestoredTaken} draftKey={p.draftKey} draftFallbackKey={p.draftFallbackKey} />
      </div>
      {state.rewind !== null && p.onRewind !== undefined && p.onRewindCancel !== undefined && (
        <RewindDialog key={state.rewind.messageId} rewind={state.rewind} boxFilled={boxFilled} onCancel={p.onRewindCancel} onConfirm={p.onRewind} fallbackFocus={() => chatRef.current?.querySelector('[data-chat-input]') ?? null} />
      )}
    </div>
  );
}
