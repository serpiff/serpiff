// What DiffView shows while the session has no data yet (Issue #191,
// docs/design.md §7「セッション情報の取得の失敗」): still loading, or the very
// first fetch failed. `HeaderBar` needs a `SessionInfo`, so a small header —
// `SessionSwitcher`, with the same `.headerBar` class so the bar's height and look match the real one
// and the diff pane doesn't jump when the data arrives — stands in, and the
// body says what is going on. With the switcher still there, the reader is
// never stuck on a session that won't load; `Close session` goes back to the
// no-selection screen (the browser has no ⌘W menu item).

import { useRef, useState } from 'react';

import { useRepos, useSessions } from '../../api/queries';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { selectIsNarrow, useAppStore } from '../../store';
import { coveredProps } from '../../lib/useCoveredFocusGuard';
import { Footer } from './Footer';
import { HeaderModeToggle } from '../AppModeToggle/HeaderModeToggle';
import { InHeaderSlot } from './HeaderSlot';
import { KeepAwakeToggle } from '../Develop/KeepAwakeToggle';
import { DevelopBellChip } from './DevelopBellChip';
import { SuggestionsFinishedChip } from './SuggestionsFinishedChip';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { RelocateCloneDialog } from '../RelocateCloneDialog/RelocateCloneDialog';
import { SessionSwitcher } from '../SessionList/SessionList';
import diffViewStyles from './DiffView.module.css';
import styles from './SessionUnavailable.module.css';

interface Props {
  /** The first fetch's error message; `null` while still loading. */
  error: string | null;
  /** The session being opened (names the repo in the `clone_missing` text). */
  sessionId: number;
  /** A `409 clone_missing` error (docs/design.md §1「clone が見つからないとき」):
   * the body says where the clone was and what to do, instead of the raw
   * error. `error` is still set then. `displayPath` is its `display_path`;
   * the path line is left out when it is missing. */
  cloneMissing?: { displayPath?: string } | null;
  onRetry: () => void;
  onClose: () => void;
  /** Same as `DiffView`'s own prop: the whole pane is covered by a pop-out (`data-covered`, `aria-hidden`). */
  covered?: boolean;
}

export function SessionUnavailable({ error, sessionId, cloneMissing = null, onRetry, onClose, covered = false }: Props) {
  const t = useT();
  const narrow = useAppStore(selectIsNarrow);
  const canLocateClone = useCan('locateClone');
  // Not on the narrow screen or from outside (§94): the keep-awake button.
  const canKeepAwake = useCan('keepAwake');
  const sessions = useSessions();
  const repos = useRepos();
  // The repo's name comes from the lists the sidebar already loaded.
  const repoId = sessions.data?.find((s) => s.id === sessionId)?.repo_id;
  const repo = repos.data?.find((r) => r.id === repoId);
  const [locating, setLocating] = useState(false);
  // Where focus goes when the `✦ N` chip empties under it (there is no diff pane here).
  const paneRef = useRef<HTMLDivElement>(null);
  const repoLabel = repo ? `${repo.owner}/${repo.name}` : t('diff.session.thisRepository');

  return (
    <div className={`${diffViewStyles.root} ${styles.root}`} ref={paneRef} tabIndex={-1} {...coveredProps(covered)}>
      <InHeaderSlot>
      <div className={diffViewStyles.headerBar}>
        {/* No mode toggle on the narrow screen (docs/design.md §92). */}
        {!narrow && <HeaderModeToggle />}
        <SessionSwitcher />
      </div>
      </InHeaderSlot>
      {/* §38: nothing on the left; on the right the keep-awake "☕" (§86, Issue #1486), the "🔔 N" (§59, Issue #1331) and "✦ N"; there is no session, so no "⚠ N". */}
      <Footer
        right={
          <>
            {canKeepAwake && <KeepAwakeToggle />}
            <DevelopBellChip diffPaneRef={paneRef} />
            <SuggestionsFinishedChip diffPaneRef={paneRef} />
          </>
        }
      />
      {error === null ? (
        <div className={diffViewStyles.loading}>{t('common.loadingSession')}</div>
      ) : (
        <div className={styles.failure}>
          <div className={diffViewStyles.error} role="alert">
            {cloneMissing === null ? (
              <>{t('diff.session.loadFailed', { message: error })}</>
            ) : (
              <>
                <div>{t('diff.session.cloneMissing', { repo: repoLabel })}</div>
                {cloneMissing.displayPath && <div className={styles.clonePath}>{cloneMissing.displayPath}</div>}
                <div>{t(canLocateClone ? 'diff.session.cloneMissingHint' : 'diff.session.cloneMissingHintMac')}</div>
              </>
            )}
          </div>
          <ButtonRow>
            <Button size="sm" onClick={onRetry}>
              {t('common.retry')}
            </Button>
            <Button size="sm" onClick={onClose}>
              {t('common.closeSession')}
            </Button>
            {/* Issue #356: the same dialog as the list's `Clone missing` mark; on
                success it refetches this session, which then opens. */}
            {cloneMissing !== null && repo && canLocateClone && (
              <Button size="sm" onClick={() => setLocating(true)}>
                {t('diff.session.locateClone')}
              </Button>
            )}
          </ButtonRow>
        </div>
      )}
      {locating && repo && <RelocateCloneDialog repo={repo} onClose={() => setLocating(false)} />}
    </div>
  );
}
