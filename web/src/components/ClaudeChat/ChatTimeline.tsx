import { Fragment, type MutableRefObject, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useId, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { SuggestionHtml } from '../Markdown/SuggestionHtml';
import { toView } from '../../lib/chatAttachments';
import { type AgentState, type ChatItem, type ChatState, exitedMessage, rewindDisabledReason } from '../../lib/claudeChat';
import { timedAssistantIds } from '../../lib/chatTimes';
import { promptHead } from '../../lib/schedules';
import {
  denialsText,
  dividerText,
  failureLineText,
  type GithubEvent,
  githubDividerText,
  githubFailureLineText,
  githubKindText,
  githubQuietLineText,
  groupTimeline,
  holdBackNoReply,
  inOpenLookAround,
  inOpenRun,
  lookAroundDividerText,
  lookAroundFailureLineText,
  lookAroundQuietLineText,
  quietLineText,
  runWhen,
  type TimelineEntry,
  type WorkerReport,
  workerDividerText,
  workerEndText,
  workerFailureLineText,
  workerQuietLineText,
} from '../../lib/scheduledRun';
import { holdBackFence } from '../../lib/lookAround';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { splitTextLinks } from '../../lib/linkifyText';
import { Button } from '../Button/Button';
import { ArrowDownIcon } from '../Icons/ArrowDownIcon';
import { AttachmentChips } from './AttachmentChips';
import { ChatBubble } from './ChatBubble';
import { PermissionCard } from './PermissionCard';
import { QuestionDone } from './QuestionDone';
import { SuggestionCards, type SuggestionsContext } from './SuggestionCards';
import { ToolRow } from './ToolRow';
import styles from './ClaudeChat.module.css';

/** Within this many px of the bottom counts as "at the bottom": new content then keeps it there. */
const STICK_PX = 80;

/** Where the reader was: `scrollTop` and the viewport's height then, and whether they stuck to the end. */
export interface ScrollMemory {
  top: number;
  height: number;
  stuck: boolean;
}

/** What a parent can ask of the timeline. */
export interface ChatTimelineHandle {
  /** Goes to the end and follows again (docs/design.md §47 "一番下へ移るボタン"); once visible, if it is hidden now. */
  toEnd: () => void;
}

interface Props {
  ref?: Ref<ChatTimelineHandle>;
  state: ChatState;
  onAnswer: (requestId: string, allow: boolean, always: boolean) => void;
  /** An `Agent` row was pressed (docs/design.md §71): switch to the sub-agent. */
  onOpenAgent?: (toolUseId: string) => void;
  /** An `Agent` row given up on has opened in place (§71). */
  onAgentInlineShown?: (toolUseId: string) => void;
  /** Shown instead of the empty-conversation note (a sub-agent's view, while its conversation loads). */
  emptyNote?: string;
  /** Where the scroll position is kept: it is put back when the timeline is drawn again (the parent's, after a sub-agent's view). */
  scrollMemory?: MutableRefObject<ScrollMemory | null>;
  /** Opens the rewind dialog for a message (docs/design.md §61); without it no message has the button. */
  onRewind?: (messageId: string) => void;
  /** The account_error note's button (docs/design.md §47); without it the note has none. */
  login?: { onClick: () => boolean | void; disabledReason: string | null; drops?: number };
  /** A bot's chat (docs/design.md §84): what the cards of a look around's suggestions need. Without it the cards have no buttons. */
  suggestions?: SuggestionsContext;
}

/** The conversation (docs/design.md §47 "画面"): bubbles, tool rows and permission cards in the
 * order they happened, then the answer being written, then messages waiting to be sent. */
export function ChatTimeline({ ref: handleRef, state, onAnswer, onOpenAgent, onAgentInlineShown, emptyNote, scrollMemory, onRewind, login, suggestions }: Props) {
  const t = useT();
  const rewindOff = rewindDisabledReason(state, t);
  const ref = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  // More than STICK_PX from the end (by distance, not by `stuck`): the scroll-to-bottom button shows.
  const [far, setFar] = useState(false);
  const stuck = useRef(true);
  // The `exited` the button was pressed for: off until another one comes (a second press would open a second tab),
  // or until the terminal dropped the request.
  const [pressedFor, setPressedFor] = useState<{ exited: ChatState['exited']; drops: number } | null>(null);

  // The agent of each `Agent` call (§71), made once for the rows.
  const agentByTool = useMemo(() => {
    const map = new Map<string, AgentState>();
    for (const a of Object.values(state.agents)) if (a.toolUseId !== null) map.set(a.toolUseId, a);
    return map;
  }, [state.agents]);

  // The last `scrollTop`, viewport height and `scrollHeight` (`content`) seen. The bottom edge (`top + height`) is what
  // a height change keeps (docs/design.md §47 "会話の表示領域の高さが変わっても"). Not updated while hidden (height 0).
  const last = useRef<{ top: number; height: number; content: number } | null>(null);

  // Hidden when drawn (height 0): placed by the first `sync` once visible, whatever the height then (null: nothing waits).
  // `grownFrom`: hidden while following (§47); the `scrollHeight` before hiding, which the end is followed to only if it grew.
  const pending = useRef<{ saved: ScrollMemory | null; grownFrom?: number } | null>(null);

  const record = () => {
    const el = ref.current;
    if (el === null || el.clientHeight === 0) return;
    pending.current = null;
    last.current = { top: el.scrollTop, height: el.clientHeight, content: el.scrollHeight };
    if (scrollMemory !== undefined) scrollMemory.current = { top: last.current.top, height: last.current.height, stuck: stuck.current };
  };

  // Puts `scrollTop` so the bottom edge of `base` stays, then records. When the height grew until everything fits
  // (nothing left to scroll: the reader cannot get back to following by themselves) it follows again. Only growth
  // counts: a timeline whose content has just not loaded yet must not start following.
  const place = (el: HTMLElement, base: { top: number; height: number }) => {
    el.scrollTop = base.top + base.height - el.clientHeight;
    if (el.clientHeight > base.height && el.scrollHeight - el.clientHeight <= 1) stuck.current = true;
    record();
  };

  // Keeps the bottom edge when the height changed since `last`. Called from both `scroll` and the ResizeObserver:
  // when growing near the end the browser clamps `scrollTop` first and its `scroll` arrives before the observer.
  // Does not snap to the end even while following, and leaves `stuck` alone (see `place`). True if it corrected.
  const sync = (): boolean => {
    const el = ref.current;
    if (el === null || el.clientHeight === 0) return false;
    const wait = pending.current;
    if (wait !== null) {
      if (wait.grownFrom !== undefined && el.scrollHeight <= wait.grownFrom) {
        // Hidden while following and nothing was added (`items` can change without growing): back to where it was (§47).
        pending.current = null;
        // Only the content: the old, larger value of a shrunk timeline must not count as the base to grow from next time.
        // `top` stays: `place` below takes it, with `height`, as the bottom edge before the browser clamped `scrollTop`.
        if (last.current !== null) last.current.content = el.scrollHeight;
      } else {
        if (stuck.current) {
          el.scrollTop = el.scrollHeight;
          record();
        } else if (wait.saved !== null) place(el, wait.saved);
        else record();
        return true;
      }
    }
    const prev = last.current;
    if (prev === null || el.clientHeight === prev.height) return false;
    place(el, prev);
    return true;
  };
  const syncRef = useRef(sync);
  syncRef.current = sync;

  // Measures the distance to the end for the button. Not while hidden (height 0: everything reads 0), nor while a
  // placement waits (`pending`). When the height changed and `sync` has not corrected yet, the bottom edge is still the
  // recorded one (`last`), so the button does not flicker. Changes no scroll state; `setFar` does nothing for the same value.
  const measure = () => {
    const el = ref.current;
    if (el === null || el.clientHeight === 0 || pending.current !== null) return;
    const prev = last.current;
    const bottom = prev !== null && el.clientHeight !== prev.height ? prev.top + prev.height : el.scrollTop + el.clientHeight;
    setFar(el.scrollHeight - bottom > STICK_PX);
  };
  const measureRef = useRef(measure);
  measureRef.current = measure;

  // Goes to the end and follows again. Hidden: the first `sync` once visible places it there.
  const toEnd = () => {
    stuck.current = true;
    const el = ref.current;
    if (el === null) return;
    if (el.clientHeight === 0) {
      pending.current = { saved: null };
      if (scrollMemory?.current != null) scrollMemory.current = { ...scrollMemory.current, stuck: true };
      return;
    }
    el.scrollTop = el.scrollHeight;
    record();
    setFar(false);
  };
  useImperativeHandle(handleRef, () => ({ toEnd }));

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncRef.current();
      measureRef.current();
    });
    ro.observe(el);
    if (inner.current !== null) ro.observe(inner.current);
    return () => ro.disconnect();
  }, []);

  // Put back where the reader was (before the follow below, which only moves a timeline that stuck to the end).
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const saved = scrollMemory?.current;
    if (saved === null || saved === undefined) {
      if (el.clientHeight === 0) pending.current = { saved: null };
      else record();
      return;
    }
    stuck.current = saved.stuck;
    if (el.clientHeight === 0) {
      pending.current = { saved };
      return;
    }
    place(el, saved);
    // Once, when drawn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Follows the end while the reader is at the end; leaves them alone once they scrolled up. When not following,
  // `last` is not rewritten, so a height change not yet handled stays for `sync`.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || !stuck.current) return;
    if (el.clientHeight === 0) {
      // Hidden: `scrollTop` cannot be set. Whether it grew is known when visible (§47).
      if (pending.current === null && last.current !== null) pending.current = { saved: null, grownFrom: last.current.content };
      return;
    }
    el.scrollTop = el.scrollHeight;
    record();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.items, state.partial, state.queued, state.exited, state.error, state.busy]);

  // After every draw (after the follow above): the content may have changed its height.
  useLayoutEffect(() => {
    measureRef.current();
  });

  const lang = useAppStore((s) => s.language);
  const now = new Date();
  // A scheduled run's turns are drawn as a divider (or one folded line, §77); the answer being written holds back a trailing `NO_R…`.
  const entries = useMemo(() => groupTimeline(state.items, state.busy), [state.items, state.busy]);
  // The last text bubble of each turn that has ended carries its time (§47); a user message always does.
  const timed = useMemo(() => timedAssistantIds(entries, state.busy), [entries, state.busy]);
  const held = inOpenRun(entries) ? holdBackNoReply(state.partial) : state.partial;
  // A look around's answer may end with the fence of its suggestions (§84): what is being written of it is never shown.
  const partial = inOpenLookAround(entries) ? holdBackFence(held) : held;
  const empty = state.items.length === 0 && partial === '' && state.queued.length === 0;

  function renderItem(item: ChatItem, override?: { markdown: string; html: string }) {
    switch (item.kind) {
      case 'user':
        return (
          <ChatBubble
            key={item.id}
            side="user"
            copyText={item.text.trim() === '' ? undefined : item.text}
            {...(item.at !== undefined ? { time: { at: item.at, now } } : {})}
            {...(onRewind !== undefined && item.uuid !== undefined
              ? { onRewind: () => onRewind(item.uuid as string), rewindDisabledReason: rewindOff }
              : {})}
          >
            <AttachmentChips items={item.attachments} />
            {item.text.trim() !== '' &&
              (item.html !== undefined && item.html.trim() !== '' ? <SuggestionHtml html={item.html} className={styles.markdown} copyCodeBlocks /> : <UserText text={item.text} />)}
          </ChatBubble>
        );
      case 'assistant':
        // Only the quiet word was left of it: nothing to draw.
        if (override !== undefined && override.markdown.trim() === '') return null;
        return <ChatBubble key={item.id} side="claude" copyText={override?.markdown ?? item.markdown} html={override?.html ?? item.html} {...(item.at !== undefined && timed.has(item.id) ? { time: { at: item.at, now } } : {})} />;
      case 'api_error':
        return (
          <div key={item.id} className={styles.apiError} data-chat-api-error={item.error}>
            {item.message.trim() === '' ? t('claudeChat.apiError.empty', { error: item.error }) : item.message}
          </div>
        );
      case 'tool':
        return (
          <ToolRow
            key={item.id}
            item={item}
            cwd={state.cwd}
            working={state.busy}
            agent={agentByTool.get(item.toolUseId)}
            onOpenAgent={onOpenAgent}
            agentUnavailable={state.agentUnavailable.includes(item.toolUseId)}
            opening={state.agentOpening?.toolUseId === item.toolUseId}
            inlineOpen={state.agentInlineOpen.includes(item.toolUseId)}
            onInlineShown={onAgentInlineShown}
          />
        );
      case 'permission':
        return <PermissionCard key={item.id} item={item} cwd={state.cwd} onAnswer={onAnswer} />;
      case 'question':
        // Waiting, the question is in the message box's place (docs/design.md §87): nothing here until it is answered.
        return item.status === 'pending' ? null : <QuestionDone key={item.id} item={item} />;
      case 'scheduled_end':
        return <ScheduledEnd key={item.id} item={item} now={now} lang={lang} />;
    }
  }
  return (
    <div className={styles.timelineFrame}>
      <div
        ref={ref}
        className={styles.timeline}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientHeight === 0) return;
          if (!sync() && !(last.current?.top === el.scrollTop && last.current.height === el.clientHeight)) {
            // Not the `scroll` of our own correction (or a repeat): the reader moved.
            stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
            record();
          }
          measure();
        }}
        role="log"
        aria-label={t('claudeChat.log')}
        data-chat-timeline
      >
        <div ref={inner} className={styles.timelineContent}>
          {state.omitted && <div className={styles.note}>{t('claudeChat.omitted')}</div>}
          {state.historyUnavailable && <div className={styles.note}>{t('claudeChat.historyUnavailable')}</div>}
          {empty && state.ready && state.exited === null && !state.historyUnavailable && (
            <div className={styles.empty}>{emptyNote ?? t('claudeChat.empty')}</div>
          )}
          {entries.map((entry) => (entry.kind === 'item' ? renderItem(entry.item) : <ScheduledRun key={`run${entry.user.id}`} entry={entry} now={now} lang={lang} renderItem={renderItem} suggestions={suggestions} />))}
          {partial !== '' && (
            <ChatBubble side="claude">
              <div className={styles.bubblePartial}>{partial}</div>
            </ChatBubble>
          )}
          {state.queued.map((q, i) => (
            <ChatBubble key={`q${i}`} side="user" queued>
              <AttachmentChips items={q.attachments.map(toView)} />
              {q.text.trim() !== '' && <UserText text={q.text} />}
              <span className={styles.queuedMark}>{q.forRun === true ? t(state.scheduledRun === null ? 'claudeChat.queuedForRunNeutral' : state.scheduledRun.trigger === 'worker' ? 'claudeChat.queuedForWorkerRun' : state.scheduledRun.trigger === 'github' ? 'claudeChat.queuedForGithubRun' : state.scheduledRun.trigger === 'look_around' ? 'claudeChat.queuedForLookAroundRun' : 'claudeChat.queuedForRun') : t('claudeChat.queued')}</span>
            </ChatBubble>
          ))}
          {state.exited !== null && (
            <div className={styles.note}>
              {exitedMessage(state.exited, t)}
              {state.exited.reason === 'account_error' && login !== undefined && (
                <div className={styles.noteAction}>
                  {/* `aria-disabled`, not `disabled`: a disabled button shows no hover text, which is the reason. */}
                  <Button
                    size="xs"
                    aria-disabled={login.disabledReason !== null || (pressedFor?.exited === state.exited && pressedFor.drops === (login.drops ?? 0))}
                    title={login.disabledReason ?? undefined}
                    onClick={() => {
                      // Only a press that did something counts; one the terminal dropped (a toast says why) is undone by `drops`.
                      // The count is taken before the press: an open panel drops synchronously inside it, and that drop must
                      // already differ from the one recorded here.
                      const dropsBefore = login.drops ?? 0;
                      if (login.onClick() !== false) setPressedFor({ exited: state.exited, drops: dropsBefore });
                    }}
                  >
                    {t('claudeChat.loginInTerminal')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {far && (
        <button
          type="button"
          className={styles.toBottom}
          aria-label={t('claudeChat.scrollToBottom')}
          title={t('claudeChat.scrollToBottom')}
          data-chat-to-bottom
          // The mouse leaves the focus where it is (the message box); the keyboard's focus moves on below.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            const byKeyboard = document.activeElement === e.currentTarget;
            toEnd();
            const el = ref.current;
            if (byKeyboard && el !== null) {
              // Focusable only for this: a standing tabindex would take the focus from a pressed button in WebKit.
              el.tabIndex = -1;
              el.addEventListener('blur', () => el.removeAttribute('tabindex'), { once: true });
              el.focus({ preventScroll: true });
            }
          }}
        >
          <ArrowDownIcon size={16} />
        </button>
      )}
    </div>
  );
}

/** The end of a scheduled run (docs/design.md §77): a failure is a warning line, what the run was refused is a card; a run that went well adds nothing. */
function ScheduledEnd({ item, now, lang }: { item: Extract<ChatItem, { kind: 'scheduled_end' }>; now: Date; lang: string }) {
  const t = useT();
  return (
    <>
      {item.outcome === 'failed' && item.reason === 'stopped' && (
        <div className={styles.note} role="status" data-chat-run-stopped>
          {t(item.trigger === 'worker' ? 'workerRun.stopped' : item.trigger === 'github' ? 'githubRun.stopped' : item.trigger === 'look_around' ? 'lookRun.stopped' : 'scheduledRun.stopped', { when: runWhen(item.due, now, lang) })}
        </div>
      )}
      {item.outcome === 'failed' && item.reason !== 'stopped' && (
        <div className={styles.runFailed} role="status" data-chat-run-failed>
          {item.trigger === 'worker'
            ? workerFailureLineText(item.due, item.reason, now, lang, t)
            : item.trigger === 'github'
              ? githubFailureLineText(item.due, item.reason, now, lang, t)
              : item.trigger === 'look_around'
                ? lookAroundFailureLineText(item.due, item.reason, now, lang, t)
                : failureLineText(item.due, item.reason, now, lang, t)}
          {item.disabled && <div>{t(item.trigger === 'look_around' ? 'lookRun.disabled' : 'scheduledRun.disabled', { count: 5 })}</div>}
        </div>
      )}
      {item.outcome !== 'failed' && item.disabled && <div className={styles.runFailed}>{t(item.trigger === 'look_around' ? 'lookRun.disabled' : 'scheduledRun.disabled', { count: 5 })}</div>}
      {item.denials.length > 0 && (
        <div className={styles.runDenied} role="status" data-chat-run-denied>
          <div>{t('scheduledRun.denied', { list: denialsText(item.denials) })}</div>
          <div className={styles.runDeniedHint}>{t('scheduledRun.deniedHint')}</div>
        </div>
      )}
    </>
  );
}

/** A scheduled run's turn (docs/design.md §77): a divider line that opens the owner's prompt; a quiet turn is that line alone ("nothing to report") and opens what it did. */
function ScheduledRun({
  entry,
  now,
  lang,
  renderItem,
  suggestions,
}: {
  entry: Extract<TimelineEntry, { kind: 'run' }>;
  now: Date;
  lang: string;
  renderItem: (item: ChatItem, override?: { markdown: string; html: string }) => React.ReactNode;
  suggestions: SuggestionsContext | undefined;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const headRef = useRef<HTMLButtonElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  // Opening a folded run brings what opened into view (closing scrolls nothing). `nearest` moves the timeline only as far as the end of the
  // block needs, and instantly (no smooth scrolling, so `prefers-reduced-motion` has nothing to turn off); the scroll event it causes is
  // the timeline's own, which re-reads whether the reader is at the end. A block taller than the view would push the clicked line off the top:
  // that line is aligned to the top instead.
  useEffect(() => {
    if (!open) return;
    endRef.current?.scrollIntoView?.({ block: 'nearest' });
    const head = headRef.current;
    const frame = head?.closest('[data-chat-timeline]');
    if (head !== null && head !== undefined && frame != null && head.getBoundingClientRect().top < frame.getBoundingClientRect().top) head.scrollIntoView?.({ block: 'start' });
  }, [open]);
  const worker = entry.trigger === 'worker';
  const github = entry.trigger === 'github';
  const look = entry.trigger === 'look_around';
  const head = promptHead(entry.marker.prompt, 40);
  const label = look
    ? entry.quiet
      ? lookAroundQuietLineText(entry.marker.due, now, lang, t)
      : lookAroundDividerText(entry.marker.due, now, lang, t)
    : github
    ? entry.quiet
      ? githubQuietLineText(entry.marker.due, now, lang, t, entry.events)
      : githubDividerText(entry.marker.due, now, lang, t)
    : worker
      ? entry.quiet
        ? workerQuietLineText(entry.marker.due, now, lang, t, entry.workers)
        : workerDividerText(entry.marker.due, now, lang, t)
      : entry.quiet
        ? quietLineText(entry.marker.due, now, lang, t, head)
        : dividerText(entry.marker.due, now, lang, t);
  // The owner's prompt, as the bubble of a message sent (by the schedule).
  const prompt = (
    <div data-chat-run-prompt>
      <ChatBubble side="user" copyText={entry.marker.prompt === '' ? undefined : entry.marker.prompt}>
        <UserText text={entry.marker.prompt} />
      </ChatBubble>
    </div>
  );
  return (
    <>
      {entry.quiet ? (
        <button ref={headRef} type="button" className={styles.runDivider} aria-expanded={open} data-chat-run-divider="quiet" onClick={() => setOpen((v) => !v)}>
          <span className={styles.runDividerText}>{label}</span>
        </button>
      ) : (
        <div className={styles.runDivider} data-chat-run-divider="run">
          <span className={styles.runDividerText}>{label}</span>
        </div>
      )}
      {(!entry.quiet || open) && !worker && !github && !look && entry.marker.prompt !== '' && prompt}
      {(!entry.quiet || open) && worker && entry.workers.length > 0 && (
        <div className={styles.workerCards} data-chat-worker-cards>
          {entry.workers.map((w, i) => (
            <WorkerCard key={i} worker={w} />
          ))}
        </div>
      )}
      {(!entry.quiet || open) && github && entry.events.length > 0 && (
        <div className={styles.workerCards} data-chat-github-cards>
          {entry.events.map((e, i) => (
            <GithubCard key={i} event={e} />
          ))}
        </div>
      )}
      {(!entry.quiet || open) &&
        entry.items.map((item) => (
          <Fragment key={item.id}>
            {renderItem(item, item.kind === 'assistant' ? entry.stripped.get(item.id) : undefined)}
            {item.kind === 'assistant' && entry.suggestions?.itemId === item.id && <SuggestionCards cards={entry.suggestions.cards} context={suggestions} />}
          </Fragment>
        ))}
      {entry.quiet && open && <div ref={endRef} className={styles.runEnd} aria-hidden="true" />}
    </>
  );
}

/** One worker of a report (docs/design.md §80): its name and how it ended, what the bot asked, and its last message folded. The text is the worker's own,
 * so it is drawn as plain text (links only), never as anything of serpiff's. */
function WorkerCard({ worker }: { worker: WorkerReport }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const messageId = useId();
  const endText = workerEndText(worker, t);
  return (
    <div className={styles.workerCard} role="group" aria-label={`${worker.name}${t('workerRun.sep')}${endText}`} data-chat-worker-card>
      <div className={styles.workerHead}>
        <span className={styles.workerName}>{worker.name}</span>
        <span className={styles.workerSep} aria-hidden="true">
          {t('workerRun.sep')}
        </span>
        <span className={styles.workerEnd} data-worker-end={worker.end}>
          {endText}
        </span>
      </div>
      {worker.asked !== '' && <div className={styles.workerAsked}>{t('workerRun.asked', { asked: worker.asked })}</div>}
      {worker.lastMessage === '' ? (
        <div className={styles.workerAsked}>{t('workerRun.noMessage')}</div>
      ) : (
        <>
          <button type="button" className={styles.workerToggle} aria-expanded={open} aria-controls={open ? messageId : undefined} onClick={() => setOpen((v) => !v)}>
            <span aria-hidden="true">{open ? '▾' : '▸'}</span> {t('workerRun.lastMessage')}
          </button>
          {open && (
            <div id={messageId} className={styles.workerMessage} data-chat-worker-message>
              <UserText text={worker.lastMessage} />
              {worker.truncated && <div className={styles.workerAsked}>{t('workerRun.truncated')}</div>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** One event of a GitHub run (docs/design.md §81): `owner/repo#n ・ kind`, the title (a link to the pull request), the file of a comment on a line, and
 * the text folded. Everything in it was written by someone on GitHub, so it is plain text (links only), never Markdown. */
function GithubCard({ event }: { event: GithubEvent }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const where = `${event.repo}#${event.number}`;
  const kind = githubKindText(event, t);
  return (
    <div className={styles.workerCard} role="group" aria-label={`${where}${t('githubRun.sep')}${kind}`} data-chat-github-card={event.kind}>
      <div className={styles.workerHead}>
        <span className={styles.workerName}>{where}</span>
        <span className={styles.workerSep} aria-hidden="true">
          {t('githubRun.sep')}
        </span>
        <span className={styles.workerEnd} data-github-kind={event.kind}>
          {kind}
        </span>
      </div>
      {(event.title !== '' || /^https?:\/\//.test(event.url)) && (
        <div className={styles.workerAsked}>
          {/^https?:\/\//.test(event.url) ? (
            <a className={styles.userLink} href={event.url} rel="noopener noreferrer" {...externalLinkClickHandlers(event.url)}>
              {event.title !== '' ? event.title : where}
            </a>
          ) : (
            event.title
          )}
        </div>
      )}
      {event.path !== '' && <div className={styles.workerAsked}>{t('githubRun.file', { path: event.path })}</div>}
      {event.body !== '' && (
        <>
          <button type="button" className={styles.workerToggle} aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => setOpen((v) => !v)}>
            <span aria-hidden="true">{open ? '▾' : '▸'}</span> {t('githubRun.body')}
          </button>
          {open && (
            <div id={bodyId} className={styles.workerMessage} data-chat-github-body>
              <UserText text={event.body} />
              {event.truncated && <div className={styles.workerAsked}>{t('githubRun.truncated')}</div>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A message drawn as typed, with its `https?://` URLs as links (docs/design.md §47 "発言の中のリンク"): what does not go through the server's `render_chat` (one waiting to be sent, a scheduled run's prompt, a worker's last message, a GitHub body, a sub-agent's prompt). A sent message is the server's HTML (`SuggestionHtml`). */
function UserText({ text }: { text: string }) {
  return (
    <div className={styles.userText}>
      {splitTextLinks(text).map((p, i) =>
        p.kind === 'text' ? (
          p.text
        ) : (
          <a key={i} className={styles.userLink} href={p.href} rel="noopener noreferrer" {...externalLinkClickHandlers(p.href)}>
            {p.text}
          </a>
        ),
      )}
    </div>
  );
}
