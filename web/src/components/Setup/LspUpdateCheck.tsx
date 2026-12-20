// The `Check for updates` button of the Setup screen's "Language servers" section and the line under it
// (Issue #1033, docs/design.md §8 「入っている言語サーバーの更新」 → 画面): `Checking…` while a check runs (at
// least `CHECKING_MIN_MS`, like the Check again of §8 「Check again の表示」), else `Checked <when>`.
// The check is the server's (`POST /api/lsp/updates/check`), also when the setting is off: pressing it is an
// explicit act. The rows read the result through `useLspUpdates` themselves.

import { useEffect, useState } from 'react';

import { useCheckLspUpdates, useLspUpdates } from '../../api/queries';
import type { LspUpdatesOutcome } from '../../api/types';
import { useT } from '../../i18n';
import { relativeTime } from '../../lib/relativeTime';
import { CHECKING_MIN_MS, useMinDuration } from '../../lib/useMinDuration';
import { Button } from '../Button/Button';
import styles from './LspUpdateCheck.module.css';

/** How often "Checked 2m ago" is recomputed while the screen stays open. */
const TICK_MS = 30_000;

/** What the last press left, valid for the `checked_at` it was pressed against: a different `checked_at`
 * means somebody else's check has superseded it. */
interface Problem {
  kind: 'failed' | 'unreachable' | 'nothing';
  at: string | null;
}

/** How the last own check ended, for the hidden live region only (the visible line has its own rules). */
type OwnResult = Problem['kind'] | 'checked' | 'withheld';

function outcomeKind(outcome: LspUpdatesOutcome): OwnResult {
  switch (outcome) {
    case 'unreachable':
      return 'unreachable';
    case 'nothing_to_check':
      return 'nothing';
    case 'withheld':
      return 'withheld';
    default:
      return 'checked';
  }
}

export function LspUpdateCheck() {
  const t = useT();
  const updates = useLspUpdates();
  const check = useCheckLspUpdates();
  // A check somebody else started (the automatic one, another window) reads as Checking… too.
  const checking = useMinDuration(check.isPending || updates.data?.checking === true, CHECKING_MIN_MS);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const checkedAt = updates.data?.checked_at ?? null;
  const [problem, setProblem] = useState<Problem | null>(null);
  // How the reader's own press ended, read off the mutation itself (it is in the same render in which the
  // check stops being pending). `ownSpent`: the live region has announced it already.
  const [ownSpent, setOwnSpent] = useState(true);
  const own: OwnResult | null = ownSpent ? null : check.isError ? 'failed' : check.data ? outcomeKind(check.data.outcome) : null;
  function press() {
    if (checking) return;
    const before = checkedAt;
    setProblem(null);
    setOwnSpent(false);
    setCheckedAtThen(before);
    check.mutate(undefined, {
      // What the server says about how it ended: not guessed from `checked_at`, which has a one-second
      // resolution and does not move for a check that reached nothing.
      onSuccess: (data) => {
        const kind = outcomeKind(data.outcome);
        setProblem(kind === 'unreachable' || kind === 'nothing' ? { kind, at: before } : null);
      },
      onError: () => {
        setProblem({ kind: 'failed', at: before });
      },
    });
  }
  const shown = problem !== null && problem.at === checkedAt ? problem : null;
  const problemText = (kind: Problem['kind']) =>
    kind === 'failed' ? t('setup.couldNotCheck') : kind === 'unreachable' ? t('setup.lsp.registriesUnreachable') : t('setup.lsp.nothingToCheck');

  let status = '';
  if (checking) status = t('setup.checking');
  else if (shown !== null) status = problemText(shown.kind);
  else if (checkedAt !== null) status = t('setup.lsp.checkedAt', { when: relativeTime(checkedAt, t, new Date(now)) });

  // The visible line is not a live region (it changes every minute, and a region mounted with its text is
  // often not read). The hidden one below is always mounted and gets a sentence only when a check ends,
  // built once and held until the next one (§8 「Check again の表示」): for the reader's own press, what the
  // server said; for somebody else's check, only when it succeeded (`checked_at` moved).
  const [announcement, setAnnouncement] = useState('');
  const [wasChecking, setWasChecking] = useState(false);
  const [checkedAtThen, setCheckedAtThen] = useState<string | null>(null);
  if (checking !== wasChecking) {
    setWasChecking(checking);
    if (checking) {
      setCheckedAtThen(checkedAt);
      setAnnouncement('');
    } else {
      const justNow = t('setup.lsp.checkedAt', { when: t('time.justNow') });
      setAnnouncement(
        own === 'failed' || own === 'unreachable' || own === 'nothing'
          ? problemText(own)
          : // `checked` also covers a call that only waited for another check's end (which may have failed
            // offline), so "just now" needs `checked_at` to have moved since the press / the start.
            (own === 'checked' || own === null) && checkedAt !== null && checkedAt !== checkedAtThen
              ? justNow
              : '',
      );
      setOwnSpent(true);
    }
  }

  return (
    <div className={styles.root}>
      {/* `aria-disabled`, not `disabled`: a disabled button drops focus in some browsers (§8, Retry). */}
      <Button size="sm" aria-disabled={checking} onClick={press}>
        {t('setup.lsp.checkForUpdates')}
      </Button>
      <span className={shown !== null && !checking ? styles.error : styles.status}>{status}</span>
      <span className={styles.srOnly} aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}
