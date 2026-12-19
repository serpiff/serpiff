import { useState } from 'react';

import type { BotMemoryRestored, BotMemoryTidy, BotMemoryVersion } from '../../api/types';
import { useT } from '../../i18n';
import { checkedAtText } from '../../lib/botGithub';
import { reasonKey, tidyLastText, tidyOffByFailures, versionDetail } from '../../lib/botMemory';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { Checkbox } from '../Field/Checkbox';
import botStyles from './BotDialog.module.css';
import styles from './MemoryDialog.module.css';

export interface MemoryTidyPaneProps {
  tidy: BotMemoryTidy | undefined;
  /** `undefined` until read. */
  versions: readonly BotMemoryVersion[] | undefined;
  versionsError: string | null;
  now?: Date;
  /** A tidy-up has been asked for and the answer is not in yet. */
  starting: boolean;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onTidyNow: () => void;
  /** The version a restore is being confirmed for. */
  confirmingId: number | null;
  onRestoreAsk: (id: number) => void;
  onRestoreConfirm: (v: BotMemoryVersion) => void;
  onRestoreCancel: () => void;
  restored: BotMemoryRestored | null;
  error: string | null;
}

/** The "整理" tab (docs/design.md §84): the switch and "tidy now", how the last one ended, and the history of versions with what each removed and a way back. */
export function MemoryTidyPane(p: MemoryTidyPaneProps) {
  const t = useT();
  const lang = useAppStore((st) => st.language);
  const now = p.now ?? new Date();
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const tidy = p.tidy;
  const toggle = (id: number) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const runningNow = tidy?.running === true || p.starting;
  return (
    <div className={styles.tidy}>
      {tidy === undefined ? (
        <p className={styles.hint}>{t('memory.loading')}</p>
      ) : (
        <>
          <div className={styles.tidyHead}>
            <Checkbox label={t('memory.tidy.enable')} checked={tidy.enabled} disabled={p.busy} data-memory-tidy-enabled onChange={(e) => p.onToggle(e.target.checked)} />
            <Button disabled={runningNow || p.busy} busy={runningNow} data-memory-tidy-now onClick={p.onTidyNow}>
              {runningNow ? t('memory.tidy.running') : t('memory.tidy.now')}
            </Button>
          </div>
          <p className={styles.last} data-memory-last>
            {tidyLastText(tidy, now, lang, t)}
          </p>
          {tidyOffByFailures(tidy) && (
            <p className={botStyles.warn} data-memory-off-by-failures>
              {t('memory.tidy.offAfterFailures')}
            </p>
          )}
        </>
      )}
      {p.error !== null && (
        <p className={botStyles.warn} role="alert" data-memory-error>
          {p.error}
        </p>
      )}
      {p.restored !== null && (
        <p className={styles.restored} role="status" data-memory-restored>
          {t('memory.restored')}
          {p.restored.skipped.length > 0 && `${t('memory.join')}${t('memory.restored.skipped', { paths: p.restored.skipped.join(t('memory.list.sep')) })}`}
        </p>
      )}
      <h3 className={styles.historyHead}>{t('memory.history')}</h3>
      {p.versionsError !== null && (
        <p className={botStyles.warn} role="alert">
          {p.versionsError}
        </p>
      )}
      {p.versions === undefined ? (
        p.versionsError === null && <p className={styles.hint}>{t('memory.loading')}</p>
      ) : p.versions.length === 0 ? (
        <p className={styles.hint}>{t('memory.history.empty')}</p>
      ) : (
        <ul className={styles.history}>
          {p.versions.map((v) => {
            const when = checkedAtText(v.at, now, lang);
            const kind = t(`memory.kind.${v.kind}`);
            const expanded = open.has(v.id);
            return (
              <li key={v.id} className={styles.version} data-memory-version={v.id}>
                <div className={styles.versionLine}>
                  <span className={styles.when}>{when}</span>
                  <span className={styles.kind}>{kind}</span>
                  <span className={styles.detail} data-memory-detail>
                    {versionDetail(v, t)}
                  </span>
                  {v.kind === 'tidy' && v.removed.length > 0 && (
                    <Button size="xs" aria-expanded={expanded} onClick={() => toggle(v.id)}>
                      {t('memory.removed.toggle')}
                    </Button>
                  )}
                  <Button size="xs" disabled={p.busy} onClick={() => p.onRestoreAsk(v.id)}>
                    {t('memory.restore')}
                  </Button>
                </div>
                {expanded && (
                  <ul className={styles.removed} data-memory-removed>
                    {v.removed.map((r, i) => (
                      <li key={i}>
                        <span className={styles.reason}>{t(`memory.reasonName.${reasonKey(r.reason)}`)}</span>
                        <span className={styles.removedText}>{r.text}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {p.confirmingId === v.id && (
                  <div className={styles.band} role="group" aria-label={t('memory.restore')} data-memory-restore-confirm>
                    <span>
                      {t('memory.restore.confirm', { when, kind })}
                      {v.changed_since && `${t('memory.join')}${t('memory.restore.changedSince')}`}
                    </span>
                    <Button size="xs" variant="primary" tone="danger" disabled={p.busy} onClick={() => p.onRestoreConfirm(v)}>
                      {t('memory.restore')}
                    </Button>
                    <Button size="xs" autoFocus disabled={p.busy} onClick={p.onRestoreCancel}>
                      {t('common.cancel')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
