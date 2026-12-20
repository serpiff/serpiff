// The required commands, `git` and `gh` (docs/design.md §22 「初回起動の案内」 ③; the Setup dialog's
// "Required" section draws the same list), in the UI language (`requiredRows.ts`), the guide's layout, a ✓ / ✕ mark, the command, its version or
// what is wrong, and the way out under it.

import type { SetupInfo } from '../../api/types';
import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { Guidance } from './Guidance';
import { requiredRows } from './requiredRows';
import type { SetupMark } from './requiredRows';
import styles from './RequiredCommandList.module.css';

const MARK_SYMBOL: Record<SetupMark, string> = { ok: '✓', bad: '✕' };
const MARK_CLASS: Record<SetupMark, string> = {
  ok: styles.markOk,
  bad: styles.markBad,
};

export function RequiredCommandList({ info }: { info: SetupInfo }) {
  const t = useT();
  // Japanese has no space around the command (docs/design.md §44).
  const ja = useAppStore((s) => s.language) === 'ja';
  return (
    <ul className={styles.list}>
      {requiredRows(info, t).map((row) => (
        <li key={row.name} className={styles.item}>
          <span
            className={`${styles.mark} ${MARK_CLASS[row.mark]}`}
            role="img"
            aria-label={t(row.mark === 'ok' ? 'setup.mark.ok' : 'setup.mark.bad')}
          >
            {MARK_SYMBOL[row.mark]}
          </span>
          <span className={styles.name}>{row.name}</span>
          <span className={styles.primary}>{row.primary}</span>
          {row.guidance && (
            <span className={styles.guidance}>
              <Guidance guidance={row.guidance} tight={ja} />
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
