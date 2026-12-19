import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';

import { useUnsentWork } from '../../lib/unsentWork';
import { useChatT } from './ChatKind';
import { answersFit, type ChatItem, EMPTY_DRAFT, isQuestionAnswered, type QuestionDraft, questionAnswer } from '../../lib/claudeChat';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Checkbox } from '../Field/Checkbox';
import { TextInput } from '../Field/TextInput';
import styles from './ClaudeChat.module.css';

type QuestionItem = Extract<ChatItem, { kind: 'question' }>;

interface Props {
  item: QuestionItem;
  /** The connection is up: the answers cannot be sent before. */
  ready: boolean;
  /** Sends the answers (`null`: declined); `false` when the message could not be written. */
  onAnswer: (requestId: string, answers: Record<string, string> | null) => boolean;
}

/**
 * The questions of an AskUserQuestion (docs/design.md §87), one at a time, in the message box's place.
 * Nothing leaves until the last one is answered; after sending, the buttons stay stopped until the
 * answer comes back (`permission_answered` turns the item, and this panel goes), or the answers are
 * refused (`item.refused`), which stops the wait and shows the error here.
 */
export function QuestionPanel({ item, ready, onAnswer }: Props) {
  const t = useChatT();
  const { questions } = item;
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => questions.map(() => EMPTY_DRAFT));
  const stopped = item.sending || !ready;
  // An answer picked or typed and not sent is lost with the page (§107).
  useUnsentWork(drafts.some((d) => d.picked.length > 0 || (d.other && d.otherText.trim() !== '')));
  // The refusal shown goes when the answer is changed; a new one (`item.refused` changing) shows again.
  const [seenRefused, setSeenRefused] = useState(item.refused);
  const [edited, setEdited] = useState(false);
  if (item.refused !== seenRefused) {
    setSeenRefused(item.refused);
    setEdited(false);
  }
  const [tooLong, setTooLong] = useState(false);
  const refused = edited ? null : item.refused;
  const root = useRef<HTMLDivElement>(null);
  const textId = useId();
  // The message box goes under this: the focus comes here when it was in the box (it fell to the page when the box's text area was
  // hidden) or nowhere, and stays where it is when the reader is in another field.
  useEffect(() => {
    const active = document.activeElement;
    if (active === null || active === document.body || root.current?.parentElement?.contains(active) === true) root.current?.focus({ preventScroll: true });
  }, [item.requestId]);

  const q = questions[step];
  const draft = drafts[step];
  const last = step === questions.length - 1;
  const answered = questions.map((x, i) => isQuestionAnswered(x, drafts[i]));
  const all = answered.every(Boolean);
  const change = (patch: Partial<QuestionDraft>) => {
    setEdited(true);
    setTooLong(false);
    setDrafts((ds) => ds.map((d, i) => (i === step ? { ...d, ...patch } : d)));
  };
  const toggle = (index: number, on: boolean) => {
    if (q.multiSelect) change({ picked: on ? [...draft.picked, index] : draft.picked.filter((p) => p !== index) });
    else change({ picked: [index], other: false });
  };
  const go = (to: number) => setStep(to);
  // After Enter in the Other field moves on, the focus goes to the next question's first option: left in the field, the characters
  // typed on would choose that question's `Other` (the same input element is reused across questions).
  const options = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);
  useEffect(() => {
    if (!focusFirst.current) return;
    focusFirst.current = false;
    options.current?.querySelector('input')?.focus({ preventScroll: true });
  }, [step]);
  const submit = () => {
    if (!all || stopped) return;
    // `fromEntries`: a question called `__proto__` is an ordinary key.
    const answers = Object.fromEntries(questions.map((x, i) => [x.question, questionAnswer(x, drafts[i])]));
    if (!answersFit(answers)) {
      setTooLong(true);
      return;
    }
    onAnswer(item.requestId, answers);
  };
  const decline = () => {
    if (!stopped) onAnswer(item.requestId, null);
  };
  // Enter in the Other field is `Next` (or `Answer` on the last question) once this question is answered; a composition's
  // confirmation, a held key's repeat and Shift / Alt combinations do nothing (docs/design.md §87).
  const otherKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (!answered[step] || stopped) return;
    if (last) submit();
    else {
      focusFirst.current = true;
      go(step + 1);
    }
  };
  const name = `question-${item.requestId}-${step}`;
  return (
    <div ref={root} tabIndex={-1} className={styles.question} role="group" aria-label={t('claudeChat.question.title')} data-question-request={item.requestId} data-chat-input="">
      <div className={styles.questionHead}>
        <ol className={styles.questionSteps} aria-label={t('claudeChat.question.steps')}>
          {questions.map((x, i) => (
            <li key={x.question}>
              <button
                type="button"
                className={styles.questionStep}
                aria-current={i === step ? 'step' : undefined}
                data-answered={answered[i] ? 'true' : undefined}
                disabled={stopped}
                onClick={() => go(i)}
              >
                {answered[i] && (
                  <>
                    <span aria-hidden="true">✓ </span>
                    <span className={styles.visuallyHidden}>{t('claudeChat.question.answeredMark')} </span>
                  </>
                )}
                {x.header === '' ? i + 1 : x.header}
              </button>
            </li>
          ))}
        </ol>
        <span className={styles.questionProgress}>{t('claudeChat.question.progress', { n: step + 1, total: questions.length })}</span>
      </div>
      {/* A text and options as they are: never Markdown (docs/design.md §87). */}
      <div id={textId} className={styles.questionText}>
        {q.question}
      </div>
      <div role={q.multiSelect ? 'group' : 'radiogroup'} aria-labelledby={textId} ref={options} className={styles.questionOptions}>
        {q.multiSelect && <div className={styles.questionHint}>{t('claudeChat.question.multiHint')}</div>}
        {q.options.map((o, i) =>
          q.multiSelect ? (
            <Checkbox key={`${i}-${o.label}`} size="sm" label={o.label} hint={o.description === '' ? undefined : o.description} checked={draft.picked.includes(i)} disabled={stopped} onChange={(e) => toggle(i, e.target.checked)} />
          ) : (
            <label key={`${i}-${o.label}`} className={styles.questionChoice}>
              <input type="radio" name={name} checked={!draft.other && draft.picked[0] === i} disabled={stopped} aria-describedby={o.description === '' ? undefined : `${textId}-d${i}`} onChange={() => toggle(i, true)} />
              <span className={styles.questionChoiceText}>
                <span>{o.label}</span>
                {o.description !== '' && (
                  <span id={`${textId}-d${i}`} className={styles.questionHint}>
                    {o.description}
                  </span>
                )}
              </span>
            </label>
          ),
        )}
        <div className={styles.questionOther}>
          {q.multiSelect ? (
            <Checkbox size="sm" label={t('claudeChat.question.other')} checked={draft.other} disabled={stopped} onChange={(e) => change({ other: e.target.checked })} />
          ) : (
            <label className={styles.questionChoice}>
              <input type="radio" name={name} checked={draft.other} disabled={stopped} onChange={() => change({ other: true, picked: [] })} />
              <span>{t('claudeChat.question.other')}</span>
            </label>
          )}
          <TextInput
            size="sm"
            aria-label={t('claudeChat.question.otherText')}
            maxLength={4096}
            value={draft.otherText}
            disabled={stopped}
            onKeyDown={otherKeyDown}
            // Typing here is choosing `Other` (for a single choice, in place of the option).
            onChange={(e) => change({ otherText: e.target.value, other: true, ...(q.multiSelect ? {} : { picked: [] }) })}
          />
        </div>
      </div>
      {tooLong && (
        <div className={styles.questionError} role="alert">
          {t('claudeChat.question.tooLong')}
        </div>
      )}
      {refused !== null && (
        <div className={styles.questionError} role="alert">
          {t('claudeChat.question.error', { message: refused })}
        </div>
      )}
      <ButtonRow>
        <Button size="sm" tone="danger" disabled={stopped} onClick={decline}>
          {t('claudeChat.question.decline')}
        </Button>
        <Button size="sm" disabled={stopped || step === 0} onClick={() => go(step - 1)}>
          {t('claudeChat.question.back')}
        </Button>
        {last ? (
          <Button size="sm" variant="primary" disabled={stopped || !all} onClick={submit}>
            {t('claudeChat.question.submit')}
          </Button>
        ) : (
          <Button size="sm" variant="primary" disabled={stopped} onClick={() => go(step + 1)}>
            {t('claudeChat.question.next')}
          </Button>
        )}
      </ButtonRow>
    </div>
  );
}
