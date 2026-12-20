import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { ApiError } from '../../api/client';
import { useT } from '../../i18n';
import { DEVELOP_RANGES, emptyText, snapshotFailureText, summaryText } from '../../lib/developChanges';
import type { DevelopRange } from '../../lib/developChanges';
import { developPositionKey } from '../../lib/diffPosition';
import { useFlash } from '../../lib/useFlash';
import { useLightUnshown, useNoteDraftReach } from '../../lib/useNoteDraftReach';
import type { UnshownNoteDraft } from '../../lib/useNoteDraftReach';
import { useJumpToNote, useNoteStates } from '../../lib/useWorktreeNoteStates';
import { WorktreeNotesContext } from '../../lib/worktreeNotesContext';
import { sendDevelopNotes } from '../../lib/worktreeNotesSend';
import { useNotes } from '../../lib/worktreeNotesStore';
import { selectIsNarrow, useAppStore } from '../../store';
import type { WorktreeChangesState } from '../../lib/useWorktreeChanges';
import { Button } from '../Button/Button';
import { CloseButton } from '../IconButton/CloseButton';
import { DiffView } from '../DiffView/DiffView';
import { DevelopFilesView } from './DevelopFilesView';
import { DevelopNoteJump } from './DevelopNoteJump';
import { DevelopNotes } from './DevelopNotes';
import { FullFileSplit } from '../FullFilePane/FullFileSplit';
import { IconButton } from '../IconButton/IconButton';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { SearchBar } from '../Search/SearchBar';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import type { SegmentedOption } from '../SegmentedControl/SegmentedControl';
import styles from './DevelopChanges.module.css';

interface Props {
  /** The worktree's session. */
  sessionId: number;
  /** The range shown (`effectiveRange`). */
  range: DevelopRange;
  /** The `Files` range is offered (§103): not on the narrow screen. */
  canFiles?: boolean;
  /** `Unpushed` can be chosen only with a pull request target (§69 「範囲」). */
  hasPrTarget: boolean;
  onRange: (range: DevelopRange) => void;
  /** The base branch's name: what `Branch`'s summary says it is ahead of. */
  baseName: string;
  /** The branch has no commits yet (`head_unborn`, §79): a thin line says so under the band's row, until the first commit is seen (`commits_ahead`). */
  headUnborn?: boolean;
  /** The snapshot (`useWorktreeChanges`). */
  changes: WorktreeChangesState;
  /** Claude is answering in this worktree (§69 「取り直し」). */
  busy: boolean;
  /** A pop-out covers this area (`data-covered` and the focus guard, §48). */
  covered: boolean;
  /** The diff's keys (`j k n p`, ...), made by the app for the worktree's session: only while the diff is up (§69 「キー」). */
  diffKeys?: (sessionId: number, positionKey: string) => ReactNode;
  /** The narrow screen's Files button (§98), at the band's right end: the Files sheet is its own and the rail is not drawn there. */
  filesButton?: ReactNode;
  /** The chat the notes are sent to, by name (`Send to Claude`'s title, §103). */
  chatName: string;
}

/** The band's line for a note draft that can't be shown (§103 「メモ」): `Show` where it can be drawn, `Discard` to close it; lit by a "+" that was kept by the draft. */
function UnshownNoteLine({ unshown, flashKey }: { unshown: UnshownNoteDraft; flashKey: number }) {
  const t = useT();
  const flash = useFlash(flashKey > 0, flashKey, 'develop-unshown-note');
  return (
    <p className={`${styles.notice} ${styles.unshown} ${flash ? styles.unshownFlash : ''}`} role="status" data-unshown-note data-flash={flash ? '' : undefined}>
      <span className={styles.unshownText}>{t('develop.notes.unshown', { place: unshown.place })}</span>
      {unshown.show !== null && (
        <Button size="sm" onClick={unshown.show}>
          {t('develop.notes.unshown.show')}
        </Button>
      )}
      <Button size="sm" onClick={unshown.discard}>
        {t('develop.notes.unshown.discard')}
      </Button>
    </p>
  );
}

/**
 * What the Develop screen's middle shows in place of the chat while the changes are on (docs/design.md §69 「画面」): the band
 * (the range, the summary, Refresh) and under it Review's diff pane read from the snapshot — `DiffView`'s `develop` variant,
 * which draws no header bar and reads no SSE. A failure of the snapshot is said in the middle with `Retry`.
 */
export function DevelopChanges({ sessionId, range, canFiles = true, hasPrTarget, onRange, baseName, headUnborn = false, changes, busy, covered, diffKeys, filesButton, chatName }: Props) {
  const t = useT();
  const { data, error, loading, refresh } = changes;
  const [bandEl, setBandEl] = useState<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // The diff pane's scroll element, found when asked (`DiffView` owns it): what the search bar measures and gives the focus back to.
  const scrollElRef = useMemo(
    () =>
      ({
        get current() {
          return bodyRef.current?.querySelector<HTMLDivElement>('[data-diff-scroll]') ?? null;
        },
      }) as RefObject<HTMLDivElement | null>,
    [],
  );

  const options = useMemo<SegmentedOption<DevelopRange>[]>(
    () =>
      DEVELOP_RANGES.filter((r) => r !== 'files' || canFiles).map((r) => ({
        value: r,
        label: t(r === 'branch' ? 'develop.changes.range.branch' : r === 'unpushed' ? 'develop.changes.range.unpushed' : 'develop.changes.range.files'),
        ...(r === 'unpushed' && !hasPrTarget ? { disabled: true, title: t('develop.changes.noPr') } : {}),
      })),
    [t, hasPrTarget, canFiles],
  );
  const onChange = useCallback((r: DevelopRange) => onRange(r), [onRange]);
  const files = range === 'files';
  const positionKey = developPositionKey(sessionId, range);

  // `no_pull_request` is answered by going back to Branch (the screen's), not by a message.
  // The focus was left on the box while the snapshot loaded: once the pane is there it goes to it.
  const boxRef = useRef<HTMLDivElement>(null);
  const paneUp = data !== null && !(error !== null && !loading);
  useEffect(() => {
    if (!paneUp) return;
    const box = boxRef.current;
    if (box !== null && document.activeElement === box) box.querySelector<HTMLElement>('[data-diff-scroll]')?.focus({ preventScroll: true });
  }, [paneUp]);

  // The notes for Claude (§103): not on the narrow screen (§98). Their count, and each one's lines as they read now, are the list's.
  const narrow = useAppStore(selectIsNarrow);
  const notes = useNotes(sessionId);
  const noteStates = useNoteStates(sessionId, notes, range);
  // A note draft with text that no surface on screen draws gets a line in the band (§103 「メモ」, Issue #1540); a "+" that was kept by it lights that line.
  const { reach, unshown } = useNoteDraftReach({ sessionId, range, hasPrTarget, changesRange: data?.range ?? null, enabled: !narrow, onRange });
  const { flashKey, reveal } = useLightUnshown(reach);
  const notesValue = useMemo(() => (narrow ? null : { chatName, range, reveal, unpushedGone: !hasPrTarget }), [narrow, chatName, range, reveal, hasPrTarget]);
  const jumpToNote = useJumpToNote({ sessionId, range, hasPrTarget, onRange });
  const sending = useAppStore((s) => s.developNoteSend?.sessionId === sessionId);
  const sendFailed = useAppStore((s) => s.developNoteSendFailed[sessionId]);
  const dismissSendFailed = useAppStore((s) => s.dismissDevelopNoteSendFailed);
  // A jump of the notes' list that waits for another range than the one chosen now is dropped (the reader moved on, or the pull request is gone: 409 `no_pull_request`).
  useEffect(() => {
    const jump = useAppStore.getState().developJump;
    if (jump !== null && jump.sessionId === sessionId && jump.range !== range) useAppStore.getState().clearDevelopJump(jump.nonce);
  }, [sessionId, range]);
  // A jump of the notes' list waits for this range (its diff lands it, and no remembered place is put back meanwhile).
  const jumpWaits = useAppStore((s) => s.developJump?.sessionId === sessionId && s.developJump.range === range);

  const failed = error !== null && !loading && !(error instanceof ApiError && error.code === 'no_pull_request');
  const failureMessage = failed ? snapshotFailureText(error instanceof ApiError ? error.code : undefined, error.message, t) : '';

  return (
    <WorktreeNotesContext.Provider value={notesValue}>
    <div className={styles.changes} tabIndex={-1} data-develop-changes ref={boxRef}>
      <div className={styles.band} ref={setBandEl}>
        <div className={styles.bandRow}>
          <SegmentedControl<DevelopRange>
            options={options}
            value={range}
            onChange={onChange}
            className={styles.range}
            aria-label={t('develop.changes.range')}
          />
          <span className={styles.summary}>{data !== null ? summaryText(data, baseName, t) : ''}</span>
          {notesValue !== null && notes.length > 0 && (
            <span className={styles.notes}>
              <DevelopNotes sessionId={sessionId} notes={notes} states={noteStates} onJump={jumpToNote} />
              <Button variant="primary" tone="ai" size="sm" disabled={sending} title={t('develop.notes.sendTitle', { chat: chatName })} onClick={() => sendDevelopNotes(sessionId)}>
                {t('develop.notes.send')}
              </Button>
            </span>
          )}
          {filesButton}
          <IconButton frame="outline" tone="neutral" onClick={refresh} disabled={loading} label={t('diff.header.refresh')}>
            <RefreshIcon size={14} className={loading ? styles.refreshSpinning : undefined} />
          </IconButton>
        </div>
        {headUnborn && !failed && (data === null || data.commits_ahead === 0) && <p className={styles.noCommits}>{t('develop.changes.noCommits')}</p>}
        {data !== null && data.pr_has_more && <p className={styles.notice}>{t('develop.changes.prHasMore')}</p>}
        {busy && <p className={styles.notice}>{t('develop.changes.busy')}</p>}
        {sendFailed !== undefined && (
          <p className={styles.notice} role="alert">
            <span>{t(sendFailed === 'no_chat' ? 'develop.notes.sendFailed.noChat' : 'develop.notes.sendFailed.disconnected')}</span>
            <CloseButton size={16} onClick={() => dismissSendFailed(sessionId)} />
          </p>
        )}
        {notesValue !== null && unshown !== null && <UnshownNoteLine unshown={unshown} flashKey={flashKey} />}
        {data !== null && !failed && !files && <SearchBar sessionId={sessionId} scrollElRef={scrollElRef} headerBarEl={bandEl} />}
      </div>
      <div className={styles.body} ref={bodyRef}>
        {failed ? (
          <div className={styles.message}>
            <p className={styles.messageError} role="alert">
              {failureMessage}
            </p>
            <Button onClick={refresh}>{t('common.retry')}</Button>
          </div>
        ) : data === null ? (
          <div className={styles.message} role="status">
            <p className={styles.messageText}>{t('develop.changes.loading')}</p>
          </div>
        ) : (
          <>
            {/* The diff's keys (j k n p) and the search are the diff's: not on `Files`, which has no declaration units (§103). */}
            {!files && diffKeys?.(sessionId, positionKey)}
            {/* A note's jump lands here once this range's diff is there (§103). */}
            {!files && data.range === range && (range === 'branch' || range === 'unpushed') && <DevelopNoteJump sessionId={sessionId} range={range} />}
            {/* §36: the full-file pane reads the worktree's file, which is the changes' right side (§69), so it is there too. */}
            <FullFileSplit sessionId={sessionId} jumpAsPush={files}>
              {files ? (
                <DevelopFilesView sessionId={sessionId} covered={covered} />
              ) : (
                <DiffView
                  sessionId={sessionId}
                  variant="develop"
                  covered={covered}
                  emptyText={emptyText(range, t)}
                  resetKey={`${sessionId}:${range}`}
                  // §103: where the reader was is kept per worktree and range (§70), so it is found again after `Files` or the other range.
                  positionKey={positionKey}
                  skipRestore={jumpWaits}
                />
              )}
            </FullFileSplit>
          </>
        )}
      </div>
    </div>
    </WorktreeNotesContext.Provider>
  );
}
