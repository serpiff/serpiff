import { useState } from 'react';

import type { BotSchedule, ScheduleBody } from '../../api/types';
import { useT } from '../../i18n';
import { isConversationSubmitKeydown } from '../../lib/conversation';
import { modKeyName } from '../../lib/platform';
import {
  emptyScheduleForm,
  formOfSchedule,
  SCHEDULE_KINDS,
  SCHEDULE_PROMPT_COUNT_FROM,
  SCHEDULE_PROMPT_MAX,
  type ScheduleForm as FormState,
  onceDateBounds,
  scheduleBodyOf,
  schedulePromptLength,
  weekdayName,
} from '../../lib/schedules';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Select } from '../Field/Select';
import { TextArea } from '../Field/TextArea';
import { TextInput } from '../Field/TextInput';
import { MinuteOptions, TimePicker } from './TimePicker';
import formStyles from '../NewSessionForm/NewSessionForm.module.css';
import botStyles from './BotDialog.module.css';
import styles from './SchedulesDialog.module.css';

interface Props {
  /** The schedule being edited; `null` adds one. */
  schedule: BotSchedule | null;
  busy: boolean;
  /** A refusal of the server, worded (shown under the form). */
  error: string | null;
  onSubmit: (body: ScheduleBody) => void;
  onCancel: () => void;
  /** Told when the text changes, so the dialog drops the old refusal. */
  onEdited?: () => void;
}

/** The input a timing problem is about, by kind. */
const TIMING_INPUT: Record<FormState['kind'], string> = {
  hourly: 'schedule-minute',
  daily: 'schedule-time-hour',
  weekdays: 'schedule-time-hour',
  weekly: 'schedule-time-hour',
  once: 'schedule-once-date',
};

/**
 * The form of a schedule (docs/design.md §77): the kind, its time fields, and what to send. The prompt is checked as a bot's Purpose is
 * (§76): 1 to 1000 characters, the count from 800, invalid over 1000, Cmd/Ctrl+Enter saves, not while an IME conversion is being confirmed.
 * What is wrong is said under the form and nothing is sent.
 */
export function ScheduleForm({ schedule, busy, error, onSubmit, onCancel, onEdited }: Props) {
  const t = useT();
  const [form, setForm] = useState<FormState>(() => (schedule === null ? emptyScheduleForm() : formOfSchedule(schedule)));
  const [problem, setProblem] = useState<{ field: 'timing' | 'prompt'; text: string } | null>(null);
  // The window of a `once`, taken when the form opens.
  const [dateBounds] = useState(() => onceDateBounds(new Date()));
  const length = schedulePromptLength(form.prompt);
  const over = length > SCHEDULE_PROMPT_MAX;
  const showCount = length > SCHEDULE_PROMPT_COUNT_FROM;
  const shownError = problem?.text ?? error;
  const errorId = problem === null ? 'schedule-error' : `schedule-error-${problem.field}`;

  function change(patch: Partial<FormState>) {
    setForm((f) => ({ ...f, ...patch }));
    setProblem(null);
    onEdited?.();
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const result = scheduleBodyOf(form, t, new Date(), schedule?.once_at ?? null);
    if ('problem' in result) {
      setProblem({ field: result.field, text: result.problem });
      // The first field that is wrong takes the focus.
      const id = result.field === 'prompt' ? 'schedule-prompt' : TIMING_INPUT[form.kind];
      document.getElementById(id)?.focus();
      return;
    }
    setProblem(null);
    onSubmit(result.body);
  }

  const timingInvalid = problem?.field === 'timing';
  const promptInvalid = over || problem?.field === 'prompt';
  return (
    <form className={botStyles.body} onSubmit={submit} noValidate aria-label={t(schedule === null ? 'schedules.form.addTitle' : 'schedules.form.editTitle')}>
      <div className={styles.formRow}>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="schedule-kind">
            {t('schedules.form.kind')}
          </label>
          <Select id="schedule-kind" value={form.kind} disabled={busy} onChange={(e) => change({ kind: e.target.value as FormState['kind'] })}>
            {SCHEDULE_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`schedules.kind.${k}`)}
              </option>
            ))}
          </Select>
        </div>
        {form.kind === 'hourly' && (
          <div className={formStyles.field}>
            <label className={formStyles.label} htmlFor="schedule-minute">
              {t('schedules.form.minute')}
            </label>
            <Select
              id="schedule-minute"
              value={String(Number(form.minute) || 0)}
              disabled={busy}
              invalid={timingInvalid}
              aria-describedby={timingInvalid ? errorId : undefined}
              onChange={(e) => change({ minute: e.target.value })}
            >
              <MinuteOptions />
            </Select>
          </div>
        )}
        {(form.kind === 'daily' || form.kind === 'weekdays' || form.kind === 'weekly') && (
          <div className={formStyles.field}>
            <span className={formStyles.label}>{t('schedules.form.time')}</span>
            <TimePicker idBase="schedule-time" value={form.time} disabled={busy} invalid={timingInvalid} describedBy={timingInvalid ? errorId : undefined} onChange={(time) => change({ time })} />
          </div>
        )}
        {form.kind === 'weekly' && (
          <div className={formStyles.field}>
            <label className={formStyles.label} htmlFor="schedule-weekday">
              {t('schedules.form.weekday')}
            </label>
            <Select id="schedule-weekday" value={form.weekday} disabled={busy} onChange={(e) => change({ weekday: e.target.value })}>
              {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                <option key={d} value={String(d)}>
                  {weekdayName(d, t)}
                </option>
              ))}
            </Select>
          </div>
        )}
        {form.kind === 'once' && (
          <>
            <div className={formStyles.field}>
              <label className={formStyles.label} htmlFor="schedule-once-date">
                {t('schedules.form.date')}
              </label>
              <TextInput
                id="schedule-once-date"
                type="date"
                min={dateBounds.min}
                max={dateBounds.max}
                value={form.onceDate}
                disabled={busy}
                invalid={timingInvalid}
                aria-describedby={timingInvalid ? errorId : undefined}
                onChange={(e) => change({ onceDate: e.target.value })}
              />
            </div>
            <div className={formStyles.field}>
              <span className={formStyles.label}>{t('schedules.form.time')}</span>
              <TimePicker idBase="schedule-once" value={form.onceTime} disabled={busy} invalid={timingInvalid} onChange={(onceTime) => change({ onceTime })} />
            </div>
          </>
        )}
      </div>
      <span className={formStyles.hint}>{t('schedules.form.timeHint')}</span>
      <div className={formStyles.field}>
        <label className={formStyles.label} htmlFor="schedule-prompt">
          {t('schedules.form.prompt')}
        </label>
        <TextArea
          id="schedule-prompt"
          className={botStyles.purpose}
          value={form.prompt}
          autoFocus={schedule === null}
          autoComplete="off"
          disabled={busy}
          invalid={promptInvalid}
          aria-describedby={['schedule-prompt-hint', showCount ? 'schedule-prompt-count' : null, problem?.field === 'prompt' ? errorId : null].filter(Boolean).join(' ')}
          onChange={(e) => change({ prompt: e.target.value })}
          onKeyDown={(e) => {
            // Enter is a line break; Cmd/Ctrl+Enter saves. Not while an IME conversion is being confirmed.
            if (isConversationSubmitKeydown({ ...e, isComposing: e.nativeEvent.isComposing })) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <div className={botStyles.hintRow}>
          <span id="schedule-prompt-hint" className={formStyles.hint}>
            {t('schedules.form.promptHint', { key: modKeyName })}
          </span>
          <span id="schedule-prompt-count" className={over ? botStyles.countOver : botStyles.count}>
            {showCount ? `${length}/${SCHEDULE_PROMPT_MAX}` : ''}
          </span>
        </div>
        <span role="status" aria-live="polite" className={botStyles.srOnly}>
          {over ? t('schedules.form.promptOver', { max: SCHEDULE_PROMPT_MAX }) : ''}
        </span>
      </div>
      {shownError !== null && (
        <div id={errorId} className={formStyles.error} role="alert">
          {shownError}
        </div>
      )}
      <ButtonRow className={formStyles.actions}>
        <Button onClick={onCancel} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" variant="primary" busy={busy} disabled={busy}>
          {busy ? t('schedules.form.saving') : t(schedule === null ? 'schedules.form.add' : 'schedules.form.save')}
        </Button>
      </ButtonRow>
    </form>
  );
}
