import { useEffect, useId, useState } from 'react';

import { ApiError } from '../../api/client';
import { useBotLookAround, useMarkSchedulesSeen, useLookAroundNow, useSaveBotLookAround } from '../../api/queries';
import type { BotLookAround, BotRecord } from '../../api/types';
import { useT } from '../../i18n';
import { botErrorText, isBotGone } from '../../lib/bots';
import {
  focusLength,
  focusProblem,
  formOfLookAround,
  LOOK_EVERY,
  LOOK_FOCUS_COUNT_FROM,
  LOOK_FOCUS_MAX,
  type LookAroundForm,
  lookAroundEdited,
  lookAroundPatchOf,
  lookLastText,
  lookNowErrorText,
  lookSaveErrorText,
} from '../../lib/botLookAround';
import { isConversationSubmitKeydown } from '../../lib/conversation';
import { modKeyName } from '../../lib/platform';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import { TextArea } from '../Field/TextArea';
import botStyles from './BotDialog.module.css';
import styles from './LookAroundDialog.module.css';

export interface LookAroundDialogViewProps {
  botName: string;
  /** `undefined` until what the server has is read. */
  form: LookAroundForm | undefined;
  onForm: (form: LookAroundForm) => void;
  loadError: string | null;
  /** The owner changed something from what the server has: Save has nothing to send before. */
  edited: boolean;
  /** The server's last look (its time, outcome, number of suggestions and error). */
  last: Pick<BotLookAround, 'last_at' | 'last_outcome' | 'last_suggestions' | 'error'> | undefined;
  saveError: string | null;
  /** The line under the buttons for "Look around now": it started, or why it did not. */
  runLine: { text: string; error: boolean } | null;
  running: boolean;
  busy: boolean;
  now?: Date;
  onRunNow: () => void;
  onSave: () => void;
  onClose: () => void;
}

/** The dialog as drawn (docs/design.md §84): everything comes in as props, so Storybook can show each state; `LookAroundDialog` wires it to the requests. */
export function LookAroundDialogView(p: LookAroundDialogViewProps) {
  const t = useT();
  const lang = useAppStore((st) => st.language);
  const now = p.now ?? new Date();
  const groupId = useId();
  const form = p.form;
  const length = form === undefined ? 0 : focusLength(form.focus);
  const over = length > LOOK_FOCUS_MAX;
  const showCount = length > LOOK_FOCUS_COUNT_FROM;
  const problem = form === undefined ? null : focusProblem(form.focus, t);
  const saveable = p.edited && form !== undefined && problem === null;
  const set = (patch: Partial<LookAroundForm>) => {
    if (form !== undefined) p.onForm({ ...form, ...patch });
  };
  return (
    <Dialog title={t('lookAround.title', { name: p.botName })} size="md" busy={p.busy} onClose={p.onClose}>
      <form
        className={botStyles.body}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (saveable && !p.busy) p.onSave();
        }}
      >
        {p.loadError !== null && (
          <p className={botStyles.warn} role="alert">
            {p.loadError}
          </p>
        )}
        {form === undefined && p.loadError === null && <p className={styles.hint}>{t('lookAround.loading')}</p>}
        {form !== undefined && (
          <>
            <Checkbox label={t('lookAround.enable')} checked={form.enabled} disabled={p.busy} data-look-enabled onChange={(e) => set({ enabled: e.target.checked })} />
            <fieldset className={styles.group}>
              <legend className={styles.legend}>{t('lookAround.every')}</legend>
              {LOOK_EVERY.map((every) => (
                <label key={every} className={styles.option}>
                  <input type="radio" name={`${groupId}-every`} checked={form.every === every} disabled={p.busy} data-look-every={every} onChange={() => set({ every })} />
                  <span>{t(`lookAround.every.${every}`)}</span>
                </label>
              ))}
            </fieldset>
            <div className={styles.group}>
              <label className={styles.legend} htmlFor={`${groupId}-focus`}>
                {t('lookAround.focus')}
              </label>
              <TextArea
                id={`${groupId}-focus`}
                className={botStyles.purpose}
                value={form.focus}
                autoComplete="off"
                disabled={p.busy}
                invalid={over}
                data-look-focus
                aria-describedby={`${groupId}-hint${showCount ? ` ${groupId}-count` : ''}`}
                onChange={(e) => set({ focus: e.target.value })}
                onKeyDown={(e) => {
                  // Enter is a line break; Cmd/Ctrl+Enter saves. Not while an IME conversion is being confirmed.
                  if (isConversationSubmitKeydown({ ...e, isComposing: e.nativeEvent.isComposing })) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <div className={botStyles.hintRow}>
                <span id={`${groupId}-hint`} className={styles.hint}>
                  {t('lookAround.focusHint', { key: modKeyName })}
                </span>
                <span id={`${groupId}-count`} className={over ? botStyles.countOver : botStyles.count}>
                  {showCount ? `${length}/${LOOK_FOCUS_MAX}` : ''}
                </span>
              </div>
              <span role="status" aria-live="polite" className={botStyles.srOnly}>
                {over ? t('lookAround.focusOver', { max: LOOK_FOCUS_MAX }) : ''}
              </span>
              {p.edited && problem !== null && (
                <p className={botStyles.warn} role="alert" data-look-problem>
                  {problem}
                </p>
              )}
            </div>
            <p className={styles.notice}>{t('lookAround.notice')}</p>
          </>
        )}
        {p.saveError !== null && (
          <p className={botStyles.warn} role="alert">
            {p.saveError}
          </p>
        )}
        {p.runLine !== null && (
          <p className={p.runLine.error ? botStyles.warn : styles.runLine} role={p.runLine.error ? 'alert' : 'status'} data-look-run-line>
            {p.runLine.text}
          </p>
        )}
        <div className={styles.footer}>
          <div className={styles.status}>
            {p.last !== undefined && (
              <p className={styles.last} data-look-last>
                {lookLastText(p.last, now, lang, t)}
              </p>
            )}
          </div>
          <ButtonRow>
            <Button disabled={p.running || p.busy || form === undefined} busy={p.running} data-look-now onClick={p.onRunNow}>
              {p.running ? t('lookAround.running') : t('lookAround.now')}
            </Button>
            <Button onClick={p.onClose} disabled={p.busy}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" busy={p.busy} disabled={!saveable || p.busy}>
              {t('common.save')}
            </Button>
          </ButtonRow>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Look around (docs/design.md §84): a bot's row "…" → Look around…. The switch, the frequency and what to watch for are the owner's edits and live in this dialog once read:
 * what the server has is read every 5 seconds; a field the owner has not changed follows it (a stale read of an earlier opening is replaced by the fresh one), and a field put back
 * follows it again. Save sends the whole setting and closes; a bot that is gone (404) closes it. "Look around now" runs with what is saved.
 */
export function LookAroundDialog({ bot, onClose }: { bot: BotRecord; onClose: () => void }) {
  const t = useT();
  const read = useBotLookAround(bot.id);
  const save = useSaveBotLookAround(bot.id);
  const now = useLookAroundNow(bot.id);
  const [patch, setPatch] = useState<Partial<LookAroundForm>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [runLine, setRunLine] = useState<{ text: string; error: boolean } | null>(null);
  const data: BotLookAround | undefined = read.data;
  const base = data === undefined ? undefined : formOfLookAround(data, t);
  const form = base === undefined ? undefined : { ...base, ...patch };
  const changed = form !== undefined && base !== undefined && lookAroundEdited(form, base);

  // The row's warning (a look around that failed) goes when the owner has seen the setting, as it does for Schedules and GitHub (the same call).
  const seen = useMarkSchedulesSeen(bot.id);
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

  const gone = read.isError && isBotGone(read.error);
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  function submit() {
    if (form === undefined || !changed || focusProblem(form.focus, t) !== null) return;
    setSaveError(null);
    save.mutate(form, {
      onSuccess: close,
      onError: (err) => {
        if (isBotGone(err)) return onClose();
        setSaveError(err instanceof ApiError && err.status === 400 ? botErrorText(err, t) : lookSaveErrorText(err, t));
      },
    });
  }

  function runNow() {
    setRunLine(null);
    now.mutate(undefined, {
      onSuccess: () => setRunLine({ text: t('lookAround.run.started'), error: false }),
      onError: (err) => {
        if (isBotGone(err)) return onClose();
        setRunLine({ text: lookNowErrorText(err, t), error: true });
      },
    });
  }

  const loadError = read.isError && data === undefined && !isBotGone(read.error) ? t('lookAround.loadFailed', { message: read.error instanceof Error ? read.error.message : '' }) : null;
  return (
    <LookAroundDialogView
      botName={bot.name}
      form={form}
      onForm={(f) => {
        if (base !== undefined) setPatch(lookAroundPatchOf(f, base));
        setSaveError(null);
      }}
      loadError={loadError}
      edited={changed}
      last={data}
      saveError={saveError}
      runLine={runLine}
      running={now.isPending}
      busy={save.isPending}
      onRunNow={runNow}
      onSave={submit}
      onClose={close}
    />
  );
}
