import { Fragment, useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { useClaudeUsage } from '../../api/queries';
import { useT } from '../../i18n';
import { formatRemaining, usageLevel, usagePercent, usageWindowName } from '../../lib/claudeUsage';
import { relativeTime } from '../../lib/relativeTime';
import { useCan } from '../../lib/useCan';
import { useAppStore } from '../../store';
import { Footer } from '../DiffView/Footer';
import { TerminalToggle } from '../DiffView/TerminalToggle';
import { KeepAwakeToggle } from './KeepAwakeToggle';
import { UsageMeter } from './UsageMeter';
import styles from './UsageFooter.module.css';

/** How often the remaining times are drawn again (the values themselves are read every 2 seconds). */
const REDRAW_MS = 30_000;

/**
 * The Develop mode's footer (docs/design.md §60 「画面」): the Claude plan's usage windows, in the
 * footer's frame (§38). Read only while it is mounted, which is only while the Develop mode is shown.
 * `terminal`: the terminal's open / close button (§59 「ターミナル」), at the right like Review's footer.
 * `reviewChip`: the review-request chip (§34 「チップ」, Issue #1138), left of the terminal button, which
 * stays at the right end. `App.tsx` builds it from its one review-request query and passes it down, so this does not query. Absent: none.
 * The keep-awake button (§86) is always between them.
 */
export function UsageFooter({ terminal = false, reviewChip }: { terminal?: boolean; reviewChip?: ReactNode }) {
  const t = useT();
  const lang = useAppStore((s) => s.language);
  // The plan's usage (`usageFooter`) and the keep-awake button (`keepAwake`) are the Mac's: neither is offered on the narrow screen or from outside (§98), where the footer keeps the review chip and nothing else.
  const canUsage = useCan('usageFooter');
  const canKeepAwake = useCan('keepAwake');
  const canTerminal = useCan('developTerminal');
  const query = useClaudeUsage(canUsage);
  const usage = query.data;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), REDRAW_MS);
    return () => clearInterval(id);
  }, []);

  // A window whose `resets_at` cannot be read as a time is not drawn.
  const windows = (usage?.windows ?? []).filter((w) => !Number.isNaN(new Date(w.resets_at).getTime()));
  const received = usage?.received_at ?? null;
  const receivedRel = received === null ? '' : relativeTime(received, t, now);

  return (
    <Footer
      right={
        <>
          {reviewChip}
          {canKeepAwake && <KeepAwakeToggle />}
          {terminal && canTerminal && <TerminalToggle scope="develop" />}
        </>
      }
      left={
        canUsage ? (
          <div className={styles.usage}>
            {windows.length === 0 ? (
              <span title={query.isError && usage === undefined ? t('usage.error') : t('usage.none')}>{t('usage.empty')}</span>
            ) : (
              <>
                <span>{t('usage.label')}</span>
                {windows.map((w, i) => {
                  const resetMs = new Date(w.resets_at).getTime() - now.getTime();
                  const reset = resetMs < 0;
                  const percent = reset ? 0 : usagePercent(w.utilization);
                  const level = reset ? 'normal' : usageLevel(percent, w.status);
                  const name = usageWindowName(w.key, t);
                  const title = reset
                    ? t('usage.titleReset')
                    : t('usage.title', { reset: new Date(w.resets_at).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }), received: receivedRel });
                  const numberClass = level === 'normal' ? undefined : styles[level];
                  return (
                    <Fragment key={w.key}>
                      {i > 0 && <span className={styles.sep}>·</span>}
                      <span className={styles.window} title={title}>
                        <span>{name}</span>
                        <UsageMeter label={t('usage.meter', { name })} percent={percent} level={level} valueText={reset ? t('usage.reset') : undefined} />
                        <span className={numberClass}>{reset ? '—' : `${percent}%`}</span>
                        {!reset && <span>{formatRemaining(resetMs)}</span>}
                      </span>
                    </Fragment>
                  );
                })}
              </>
            )}
          </div>
        ) : undefined
      }
    />
  );
}
