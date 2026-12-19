import type { ScheduleRun } from '../../api/types';
import { useT } from '../../i18n';
import { denialsText } from '../../lib/scheduledRun';
import { outcomeText, whenText } from '../../lib/schedules';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import botStyles from './BotDialog.module.css';
import styles from './SchedulesDialog.module.css';

interface Props {
  /** The schedule's timing in words, for the heading. */
  timing: string;
  /** `undefined` until the list is read. */
  runs: readonly ScheduleRun[] | undefined;
  error: string | null;
  onBack: () => void;
  now?: Date;
}

/** The last 50 runs of a schedule (docs/design.md §77), newest first: when it was due, whether it was run by hand, how it ended, what it was refused. */
export function ScheduleHistory({ timing, runs, error, onBack, now }: Props) {
  const t = useT();
  const lang = useAppStore((s) => s.language);
  const at = now ?? new Date();
  return (
    <div className={botStyles.body}>
      <h3 className={styles.viewHeading}>{t('schedules.history.title', { timing })}</h3>
      {error !== null && (
        <p className={botStyles.warn} role="alert">
          {error}
        </p>
      )}
      {runs === undefined && error === null && <p className={styles.empty}>{t('schedules.loading')}</p>}
      {runs !== undefined && runs.length === 0 && <p className={styles.empty}>{t('schedules.history.empty')}</p>}
      {runs !== undefined && runs.length > 0 && (
        <ul className={styles.runs} aria-label={t('schedules.history')}>
          {runs.map((run) => (
            <li key={run.id} className={styles.run} data-run-id={run.id}>
              <div className={styles.runHead}>
                <span className={styles.runWhen}>{whenText(run.due, at, lang)}</span>
                {run.manual && <span className={styles.tag}>{t('schedules.history.manual')}</span>}
                <span className={run.outcome === 'failed' && run.reason !== 'stopped' ? styles.runFailed : undefined}>{outcomeText(run, t)}</span>
              </div>
              {run.denials.length > 0 && <div className={styles.runDenials}>{t('schedules.history.denied', { list: denialsText(run.denials) })}</div>}
            </li>
          ))}
        </ul>
      )}
      <ButtonRow>
        <Button onClick={onBack}>{t('schedules.history.back')}</Button>
      </ButtonRow>
    </div>
  );
}
