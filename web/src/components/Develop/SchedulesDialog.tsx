import { useEffect, useRef, useState } from 'react';

import {
  useBotSchedules,
  useCreateSchedule,
  useDeleteSchedule,
  useMarkSchedulesSeen,
  useRunSchedule,
  useScheduleRuns,
  useUpdateSchedule,
} from '../../api/queries';
import type { BotRecord, BotSchedule, ScheduleBody, ScheduleRun } from '../../api/types';
import { useT } from '../../i18n';
import { isBotGone } from '../../lib/bots';
import { isScheduleGone, outcomeText, promptHead, runNowErrorText, SCHEDULES_MAX, scheduleErrorText, timingText, whenText } from '../../lib/schedules';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import { IconButton } from '../IconButton/IconButton';
import { MoreIcon } from '../Icons/MoreIcon';
import { Popover } from '../Popover/Popover';
import botStyles from './BotDialog.module.css';
import listStyles from './DevelopList.module.css';
import { ScheduleForm } from './ScheduleForm';
import { ScheduleHistory } from './ScheduleHistory';
import styles from './SchedulesDialog.module.css';

/** What the dialog shows: the list, the form (a schedule to edit, `null` to add), or the history of one. */
export type SchedulesView = { kind: 'list' } | { kind: 'form'; schedule: BotSchedule | null } | { kind: 'history'; schedule: BotSchedule };

export interface SchedulesNote {
  text: string;
  tone: 'info' | 'warn';
}

type RowAction = 'edit' | 'runNow' | 'history' | 'delete';

function RowMenu({ schedule, timing, onPick }: { schedule: BotSchedule; timing: string; onPick: (action: RowAction) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const label = t('schedules.menu', { timing });
  const item = (action: RowAction, key: 'schedules.edit' | 'schedules.runNow' | 'schedules.history' | 'schedules.delete', close: () => void, first: boolean, danger = false) => (
    <button
      type="button"
      role="menuitem"
      className={danger ? listStyles.menuItem : `${listStyles.menuItem} ${listStyles.menuItemPlain}`}
      autoFocus={first}
      onClick={() => {
        close();
        onPick(action);
      }}
    >
      {t(key)}
    </button>
  );
  return (
    <>
      <IconButton ref={buttonRef} label={label} size={20} aria-haspopup="menu" aria-expanded={open} pressed={open} onClick={() => setOpen((v) => !v)} data-schedule-menu={schedule.id}>
        <MoreIcon size={14} />
      </IconButton>
      {open && (
        <Popover anchorRef={buttonRef} role="menu" aria-label={label} width="fit" padding="menu" align="end" onClose={() => setOpen(false)}>
          {(close) => (
            <>
              {item('edit', 'schedules.edit', close, true)}
              {item('runNow', 'schedules.runNow', close, false)}
              {item('history', 'schedules.history', close, false)}
              {item('delete', 'schedules.delete', close, false, true)}
            </>
          )}
        </Popover>
      )}
    </>
  );
}

interface RowProps {
  schedule: BotSchedule;
  now: Date;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onRunNow: () => void;
  onHistory: () => void;
  onDelete: () => void;
}

function ScheduleRow({ schedule: s, now, busy, onToggle, onEdit, onRunNow, onHistory, onDelete }: RowProps) {
  const t = useT();
  const lang = useAppStore((st) => st.language);
  const [confirming, setConfirming] = useState(false);
  const timing = timingText(s, t, lang, now);
  const last = s.last_run;
  const failed = last?.outcome === 'failed' && last.reason !== 'stopped';
  return (
    <li className={styles.row} data-schedule-id={s.id}>
      <Checkbox className={styles.toggle} aria-label={t('schedules.toggle', { timing })} checked={s.enabled} disabled={busy} onChange={(e) => onToggle(e.target.checked)} />
      <div className={styles.main}>
        <div className={styles.head}>
          <span className={s.enabled ? styles.timing : styles.timingOff}>{timing}</span>
          <span className={styles.prompt} title={s.prompt}>
            {promptHead(s.prompt)}
          </span>
          {!s.enabled && <span className={styles.tag}>{t('schedules.off')}</span>}
          {s.running && <span className={styles.running}>{t('schedules.runningNow')}</span>}
        </div>
        <div className={styles.meta}>
          {s.enabled && s.next_due !== null && <span>{t('schedules.next', { when: whenText(s.next_due, now, lang) })}</span>}
          <span className={failed ? styles.metaFailed : undefined}>
            {last === null ? t('schedules.never') : t('schedules.last', { when: whenText(last.due, now, lang), outcome: outcomeText(last, t) })}
          </span>
        </div>
        {confirming && (
          <div className={styles.confirm} role="group" aria-label={t('schedules.deleteConfirm')}>
            <span>{t('schedules.deleteConfirm')}</span>
            <Button size="xs" variant="primary" tone="danger" autoFocus onClick={onDelete}>
              {t('schedules.delete')}
            </Button>
            <Button size="xs" onClick={() => setConfirming(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        )}
      </div>
      <RowMenu
        schedule={s}
        timing={timing}
        onPick={(action) => {
          if (action === 'edit') onEdit();
          else if (action === 'runNow') onRunNow();
          else if (action === 'history') onHistory();
          else setConfirming(true);
        }}
      />
    </li>
  );
}

export interface SchedulesDialogViewProps {
  botName: string;
  view: SchedulesView;
  /** `undefined` until the list is read. */
  schedules: readonly BotSchedule[] | undefined;
  loadError: string | null;
  runs: readonly ScheduleRun[] | undefined;
  runsError: string | null;
  note: SchedulesNote | null;
  /** The id of the schedule a request is out for (its switch waits). */
  busyId: number | null;
  formBusy: boolean;
  formError: string | null;
  now?: Date;
  onClose: () => void;
  onAdd: () => void;
  onEdit: (s: BotSchedule) => void;
  onHistory: (s: BotSchedule) => void;
  onBack: () => void;
  onToggle: (s: BotSchedule, enabled: boolean) => void;
  onRunNow: (s: BotSchedule) => void;
  onDelete: (s: BotSchedule) => void;
  onSubmit: (body: ScheduleBody) => void;
  onFormEdited?: () => void;
}

/** The dialog as drawn (docs/design.md §77): everything comes in as props, so Storybook can show each state; `SchedulesDialog` wires it to the requests. */
export function SchedulesDialogView(p: SchedulesDialogViewProps) {
  const t = useT();
  const lang = useAppStore((st) => st.language);
  const now = p.now ?? new Date();
  const full = (p.schedules?.length ?? 0) >= SCHEDULES_MAX;
  const editing = p.view.kind === 'form' ? p.view.schedule : null;
  return (
    <Dialog title={t('schedules.title', { name: p.botName })} size="md" busy={p.formBusy} onClose={p.onClose}>
      {p.view.kind === 'form' ? (
        // Keyed by the schedule, so a form for another one starts from its own values.
        <ScheduleForm key={editing?.id ?? 'new'} schedule={editing} busy={p.formBusy} error={p.formError} onSubmit={p.onSubmit} onCancel={p.onBack} onEdited={p.onFormEdited} />
      ) : p.view.kind === 'history' ? (
        <ScheduleHistory timing={timingText(p.view.schedule, t, lang, now)} runs={p.runs} error={p.runsError} onBack={p.onBack} now={now} />
      ) : (
        <div className={botStyles.body}>
          {p.loadError !== null && (
            <p className={botStyles.warn} role="alert">
              {p.loadError}
            </p>
          )}
          {p.schedules === undefined && p.loadError === null && <p className={styles.empty}>{t('schedules.loading')}</p>}
          {p.schedules !== undefined && p.schedules.length === 0 && <p className={styles.empty}>{t('schedules.empty')}</p>}
          {p.schedules !== undefined && p.schedules.length > 0 && (
            <ul className={styles.list} aria-label={t('bots.row.schedules')}>
              {p.schedules.map((s) => (
                <ScheduleRow
                  key={s.id}
                  schedule={s}
                  now={now}
                  busy={p.busyId === s.id}
                  onToggle={(enabled) => p.onToggle(s, enabled)}
                  onEdit={() => p.onEdit(s)}
                  onRunNow={() => p.onRunNow(s)}
                  onHistory={() => p.onHistory(s)}
                  onDelete={() => p.onDelete(s)}
                />
              ))}
            </ul>
          )}
          {p.note !== null && (
            <p className={p.note.tone === 'warn' ? styles.noteWarn : styles.note} role="status" data-schedules-note>
              {p.note.text}
            </p>
          )}
          <div className={styles.footer}>
            <Button onClick={p.onAdd} disabled={full || p.schedules === undefined}>
              {t('schedules.add')}
            </Button>
            {full && <span className={styles.footerHint}>{t('schedules.limit', { max: SCHEDULES_MAX })}</span>}
            <ButtonRow>
              <Button onClick={p.onClose}>{t('schedules.close')}</Button>
            </ButtonRow>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/**
 * Schedules (docs/design.md §77): a bot's row "…" → Schedules. Opening it tells the server the owner has seen the schedules (the row's alert
 * goes, and again on close); the list is read every 5 seconds and after every change, so the running state and the last run stay current.
 * A dialog is the list, the add / edit form, or one schedule's history. A refusal of the server is worded in the dialog.
 */
export function SchedulesDialog({ bot, onClose }: { bot: BotRecord; onClose: () => void }) {
  const t = useT();
  const list = useBotSchedules(bot.id);
  const seen = useMarkSchedulesSeen(bot.id);
  const create = useCreateSchedule(bot.id);
  const update = useUpdateSchedule(bot.id);
  const remove = useDeleteSchedule(bot.id);
  const run = useRunSchedule(bot.id);
  const [view, setView] = useState<SchedulesView>({ kind: 'list' });
  const [note, setNote] = useState<SchedulesNote | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const runs = useScheduleRuns(bot.id, view.kind === 'history' ? view.schedule.id : null);

  const markSeen = seen.mutate;
  useEffect(() => {
    markSeen();
    // Once, when opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function close() {
    markSeen();
    onClose();
  }

  const warn = (text: string): SchedulesNote => ({ text, tone: 'warn' });

  function toggle(s: BotSchedule, enabled: boolean) {
    setNote(null);
    setBusyId(s.id);
    update.mutate(
      { id: s.id, body: { enabled } },
      {
        onError: (err) => {
          if (isBotGone(err)) return close();
          setNote(warn(scheduleErrorText(err, t)));
        },
        onSettled: () => setBusyId(null),
      },
    );
  }

  function runNow(s: BotSchedule) {
    setNote(null);
    run.mutate(s.id, {
      onSuccess: () => setNote({ text: t('schedules.run.started'), tone: 'info' }),
      onError: (err) => {
        if (isBotGone(err)) return close();
        setNote(warn(runNowErrorText(err, t)));
      },
    });
  }

  function del(s: BotSchedule) {
    setNote(null);
    remove.mutate(s.id, {
      onError: (err) => {
        if (isBotGone(err)) return close();
        if (!isScheduleGone(err)) setNote(warn(scheduleErrorText(err, t)));
      },
    });
  }

  function submit(body: ScheduleBody) {
    setFormError(null);
    const editing = view.kind === 'form' ? view.schedule : null;
    const done = {
      onSuccess: () => setView({ kind: 'list' }),
      onError: (err: unknown) => {
        if (isBotGone(err)) return close();
        // Deleted meanwhile (another window): back to the list, which no longer has it.
        if (isScheduleGone(err)) {
          setView({ kind: 'list' });
          setNote(warn(t('schedules.error.gone')));
          return;
        }
        setFormError(scheduleErrorText(err, t));
      },
    };
    if (editing === null) create.mutate(body, done);
    else update.mutate({ id: editing.id, body }, done);
  }

  const loadError = list.isError && list.data === undefined ? t('schedules.loadFailed', { message: list.error instanceof Error ? list.error.message : '' }) : null;
  const runsError = runs.isError && runs.data === undefined ? t('schedules.history.loadFailed', { message: runs.error instanceof Error ? runs.error.message : '' }) : null;
  return (
    <SchedulesDialogView
      botName={bot.name}
      view={view}
      schedules={list.data}
      loadError={loadError}
      runs={runs.data}
      runsError={runsError}
      note={note}
      busyId={busyId}
      formBusy={create.isPending || update.isPending}
      formError={formError}
      onClose={close}
      onAdd={() => {
        setNote(null);
        setFormError(null);
        setView({ kind: 'form', schedule: null });
      }}
      onEdit={(s) => {
        setNote(null);
        setFormError(null);
        setView({ kind: 'form', schedule: s });
      }}
      onHistory={(s) => setView({ kind: 'history', schedule: s })}
      onBack={() => {
        setFormError(null);
        setView({ kind: 'list' });
      }}
      onToggle={toggle}
      onRunNow={runNow}
      onDelete={del}
      onSubmit={submit}
      onFormEdited={() => setFormError(null)}
    />
  );
}
