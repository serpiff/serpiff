import { memo, useRef, useState } from 'react';

import { useAskFollowUp, useCancelQuestionTurn, useDeleteQuestionThread, useQuestions } from '../../api/queries';
import type { QuestionThread, QuestionTurn } from '../../api/types';
import { currentT, useT } from '../../i18n';
import type { Key } from '../../i18n/en';
import { confirmAction } from '../../lib/tauri';
import { isMac } from '../../lib/platform';
import { useQuestionModel } from '../../lib/questionPrefs';
import {
  askDisabledReason,
  copyableTurns,
  questionErrorMessage,
  type QuestionAction,
  questionRangeLabel,
  questionThreadCopyText,
  questionThreadMemoText,
  cardTabKey,
  questionTurnCopyText,
  runningTurn,
} from '../../lib/questions';
import type { UnifiedSideMark } from '../../lib/unified';
import { useAppStore } from '../../store';
import type { PeekCardRef } from '../../store';
import { useEmojiCompletion } from '../EmojiCompletion/useEmojiCompletion';
import { CommentPlusIcon } from '../Icons/CommentPlusIcon';
import { CopyIcon } from '../Icons/CopyIcon';
import { SuggestionHtml } from '../Markdown/SuggestionHtml';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { IconButton } from '../IconButton/IconButton';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextArea } from '../Field/TextArea';
import { Badge } from '../Badge/Badge';
import styles from './Comment.module.css';
import { QuestionModelSelect } from './QuestionModelSelect';

interface Props {
  sessionId: number;
  thread: QuestionThread;
  /** The `base` / `head` chip of a Unified card whose column alone doesn't
   * tell its side — same prop `SuggestionCard` has. */
  sideMark?: UnifiedSideMark;
  /** Whether the foot has the box for the next question. The sidebar's list of
   * threads for an older commit passes `false`: they cannot be continued
   * (docs/design.md §41 "サイドバーの Questions の区画"). */
  followUp?: boolean;
  /** Issue #1007: with it, a `Post as comment` button (docs/design.md §41 "行コメントにする"). Only where the place
   * may have a Comments tab and the thread is current; `enabled` is whether a comment can be written now, and
   * `held` words why not. */
  post?: { enabled: boolean; held: boolean };
  /** Drawn inside this peek card: a `Post as comment` pressed here opens its draft in the card (docs/design.md §10). */
  peekCard?: PeekCardRef;
}

/**
 * One question thread on the diff (Issue #774, docs/design.md §41 "表示
 * （web）"): a `.card` with a solid `--ai` rule on the left, the heading
 * `✦ Question · R12-R14` and a delete button. Each turn is a `Q` (what was
 * asked) and an `A`: the server-rendered `answer_html` (the suggestion-only
 * rendering — nothing clickable, `Contains link` when it held a URL), or
 * `Answering…` with Cancel while it runs, or one line for a failed or
 * canceled turn. The foot is a box for the next question (always editable;
 * only Ask waits while a turn runs, with the reason shown once text is
 * typed). Copy on each done answer and Copy all in the heading put the
 * Markdown on the clipboard (docs/design.md §41 "Copy").
 *
 * The follow-up's text lives in the store's `followUpDrafts`, keyed by
 * thread (not `commentDraft`, the one line-comment editor, a different
 * thing).
 */
export const QuestionCard = memo(function QuestionCard({ sessionId, thread, sideMark, followUp = true, post, peekCard }: Props) {
  const t = useT();
  const questionsQuery = useQuestions(sessionId);
  const ask = useAskFollowUp(sessionId);
  const cancel = useCancelQuestionTurn(sessionId);
  const remove = useDeleteQuestionThread(sessionId);
  const pushToast = useAppStore((s) => s.pushToast);
  const [model, setModel] = useQuestionModel();
  // Kept in the store, keyed by thread: the virtualizer unmounts this card with its row.
  const text = useAppStore((s) => s.followUpDrafts[thread.id] ?? '');
  const setDraft = useAppStore((s) => s.setFollowUpDraft);
  const setText = (value: string) => setDraft(thread.id, value);
  // What failed, worded when drawn (`questionErrorMessage` is `null` for "not an error").
  const [failure, setFailure] = useState<{ action: QuestionAction; err: unknown } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const emoji = useEmojiCompletion(textareaRef, text);

  // The server runs one question per session: a turn running anywhere blocks
  // Ask here too (it would answer 409 `already_running`).
  const running = runningTurn(thread);
  const questionRunning = running !== null || questionsQuery.data?.running_turn_id != null;
  const busy = questionRunning || ask.isPending;
  const problem =
    askDisabledReason(text, t) ?? (questionRunning && text.trim().length > 0 ? t('diff.question.alreadyRunning') : null);
  const error = failure === null ? null : questionErrorMessage(failure.action, failure.err, t);
  const canAsk = !busy && text.trim().length > 0 && problem === null;

  function submit() {
    if (!canAsk) return;
    setFailure(null);
    ask.mutate(
      { threadId: thread.id, body: { question: text, model } },
      {
        onError: (err) => setFailure({ action: 'ask again', err }),
      },
    );
  }

  function doCancel(turn: QuestionTurn) {
    setFailure(null);
    cancel.mutate(turn.id, { onError: (err) => setFailure({ action: 'cancel the question', err }) });
  }

  async function doDelete() {
    if (!(await confirmAction(currentT()('diff.question.confirmDelete')))) return;
    setFailure(null);
    remove.mutate(thread.id, {
      onSuccess: () => setText(''),
      onError: (err) => setFailure({ action: 'delete the thread', err }) });
  }

  // Why Post as comment cannot be pressed (the button stays, with the reason as its title).
  const postBlock = post
    ? !post.enabled
      ? t(post.held ? 'diff.cardTabs.commentHeld' : 'diff.cardTabs.commentBlocked')
      : running !== null
        ? t('diff.question.postRunning')
        : copyableTurns(thread).length === 0
          ? t('diff.question.postNoAnswer')
          : null
    : null;

  // Opens a new comment draft with the thread's text at its range (docs/design.md §41 "行コメントにする"). A
  // draft with text is never taken over; an empty one is replaced (`openCommentDraft` would only refocus it).
  function postAsComment() {
    const store = useAppStore.getState();
    const current = store.commentDraft;
    // Its own draft already: just bring it back (the text may have been edited since).
    if (current?.subject === 'line' && current.fromQuestionThreadId === thread.id) {
      if (current.mode !== 'comment') store.setCommentDraftMode('comment');
      // Pressed in another place than the draft is: it moves here, as it is (its range and where it came from stay).
      store.moveCardDraft(peekCard);
      store.setCardTab(cardTabKey(thread.path, thread.side, thread.line), 'comment');
      return;
    }
    if (current && current.text.trim().length > 0) {
      pushToast(currentT()('diff.question.postBlocked'));
      return;
    }
    if (current) store.closeCommentDraft();
    store.openCommentDraft(thread.path, thread.side, thread.line, {
      mode: 'comment',
      text: questionThreadMemoText(thread),
      ...(thread.start_line !== null ? { startLine: thread.start_line } : {}),
      fromQuestionThreadId: thread.id,
      card: peekCard,
    });
    store.setCardTab(cardTabKey(thread.path, thread.side, thread.line), 'comment');
  }

  function copy(textToCopy: string, doneKey: Key, failKey: Key) {
    navigator.clipboard.writeText(textToCopy).then(
      () => pushToast(currentT()(doneKey)),
      (err: unknown) =>
        pushToast(currentT()(failKey, { message: err instanceof Error ? err.message : currentT()('common.notAllowed') }), 'danger'),
    );
  }

  return (
    <div className={`${styles.card} ${styles.questionCard}`} data-question-thread-id={thread.id}>
      <div className={styles.chead}>
        <span className={styles.aiLabel}>{t('diff.question.label')}</span>
        <span className={styles.pos}>
          {' · '}
          {questionRangeLabel(thread.side, thread.line, thread.start_line)}
        </span>
        {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
        <ButtonRow className={styles.suggestionActions}>
          <Button size="sm" aria-label={t('diff.question.deleteAria')} disabled={remove.isPending} onClick={() => void doDelete()}>
            {t('diff.question.delete')}
          </Button>
          {post && (
            <IconButton
              label={t('diff.question.postAsComment')}
              title={postBlock ?? undefined}
              aria-disabled={postBlock !== null || undefined}
              onClick={postAsComment}
            >
              <CommentPlusIcon size={14} />
            </IconButton>
          )}
          <IconButton
            label={t('diff.question.copyThread')}
            disabled={copyableTurns(thread).length === 0}
            onClick={() => copy(questionThreadCopyText(thread), 'diff.question.copiedThread', 'diff.question.copyFailedThread')}
          >
            <CopyIcon size={14} />
          </IconButton>
        </ButtonRow>
      </div>
      {thread.turns.map((turn) => (
        <div key={turn.id} className={styles.qturn} data-turn-id={turn.id}>
          <div className={styles.qrow}>
            <span className={styles.qmark}>{t('diff.question.markQ')}</span>
            <div className={styles.qtext}>{turn.question}</div>
            {turn.status === 'done' && turn.answer !== null && (
              <IconButton
                label={t('diff.question.copyTurn')}
                onClick={() => copy(questionTurnCopyText(turn), 'diff.question.copiedTurn', 'diff.question.copyFailedTurn')}
              >
                <CopyIcon size={14} />
              </IconButton>
            )}
          </div>
          <div className={styles.qrow}>
            <span className={`${styles.qmark} ${styles.qmarkA}`}>{t('diff.question.markA')}</span>
            <div className={styles.qanswer}>
              {turn.status === 'running' && (
                <div className={styles.qwait}>
                  <RunSpinner />
                  <span>{t('diff.question.answering')}</span>
                  <Button tone="danger" size="sm" disabled={cancel.isPending} onClick={() => doCancel(turn)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              )}
              {turn.status === 'done' && turn.answer_html !== null && (
                <>
                  <SuggestionHtml html={turn.answer_html} copyCodeBlocks />
                  {turn.contains_link && (
                    <div className={styles.qactions}>
                      <Badge look="outline" tone="danger">{t('common.containsLink')}</Badge>
                    </div>
                  )}
                </>
              )}
              {turn.status === 'failed' && (
                <div className={`${styles.eline} ${styles.elineDanger}`}>{turn.error ?? t('diff.question.failed')}</div>
              )}
              {turn.status === 'canceled' && <div className={styles.qnote}>{t('diff.question.canceled')}</div>}
            </div>
          </div>
        </div>
      ))}
      {followUp && (
        <div className={styles.qfollow}>
          <TextArea
            ref={textareaRef}
            className={styles.textarea}
            value={text}
            placeholder={t('diff.question.followUp')}
            aria-label={t('diff.question.followUpLabel')}
            {...emoji.textareaProps}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (emoji.onKeyDown(e)) return;
              if (e.key === 'Escape') {
                e.stopPropagation();
                textareaRef.current?.blur();
              } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                submit();
              }
            }}
          />
          {emoji.popup}
          {problem !== null && error === null && <div className={`${styles.eline} ${styles.elineWarn}`}>{problem}</div>}
          <ButtonRow
            className={styles.ebar}
            start={<span className={styles.ebarHint}>{t('diff.hint.ask', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}
          >
            <QuestionModelSelect value={model} onChange={setModel} disabled={ask.isPending} />
            <Button variant="primary" size="sm" disabled={!canAsk} onClick={submit}>
              {t('diff.question.ask')}
            </Button>
          </ButtonRow>
        </div>
      )}
      {error !== null && <div className={`${styles.eline} ${styles.elineDanger}`}>{error}</div>}
    </div>
  );
});
