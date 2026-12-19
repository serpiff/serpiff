import { useT } from '../../i18n';
import { Select } from '../Field/Select';
import styles from './SchedulesDialog.module.css';

const pad2 = (n: number) => String(n).padStart(2, '0');
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

/** The minutes `0` to `59`, two-digit labels. Shared by the time picker and the hourly schedule's minute. */
export function MinuteOptions() {
  return (
    <>
      {MINUTES.map((m) => (
        <option key={m} value={String(m)}>
          {pad2(m)}
        </option>
      ))}
    </>
  );
}

interface Props {
  /** The ids of the selects are `<idBase>-hour` and `<idBase>-minute`. */
  idBase: string;
  /** `HH:MM`. */
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
}

/**
 * A time of day (docs/design.md §77) as two selects, hour 0 to 23 and minute 0 to 59 in 1-minute steps: the macOS WebView shows no picker for
 * `type="time"`. Each select has its own accessible name (Hour, Minute).
 */
export function TimePicker({ idBase, value, onChange, disabled, invalid, describedBy }: Props) {
  const t = useT();
  const [h, m] = /^(\d\d?):(\d\d)$/.exec(value)?.slice(1).map(Number) ?? [0, 0];
  return (
    <div className={styles.timePicker} role="group" aria-label={t('schedules.form.time')}>
      <Select id={`${idBase}-hour`} aria-label={t('schedules.form.hour')} value={String(h)} disabled={disabled} invalid={invalid} aria-describedby={describedBy} onChange={(e) => onChange(`${pad2(Number(e.target.value))}:${pad2(m)}`)}>
        {HOURS.map((x) => (
          <option key={x} value={String(x)}>
            {pad2(x)}
          </option>
        ))}
      </Select>
      <span aria-hidden="true">:</span>
      <Select id={`${idBase}-minute`} aria-label={t('schedules.form.minuteOf')} value={String(m)} disabled={disabled} invalid={invalid} onChange={(e) => onChange(`${pad2(h)}:${pad2(Number(e.target.value))}`)}>
        <MinuteOptions />
      </Select>
    </div>
  );
}
