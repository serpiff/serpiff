// The "✦ N" chip (Issue #380, docs/design.md §24 「ほかの
// セッションの実行の状態」): how many other sessions have a Suggestions run
// going (that the reader has not seen) or finished while they were not being
// viewed. Looks and moves like the
// "⚠ N" chip (`NoticesOverflowChip.tsx` — whose CSS module it shares, so the
// jump animation and the popover shell stay one definition) with
// `SuggestionsIcon`; left of it in the footer's right area (Issue #743, §38),
// and always there: at 0 it is the grey, still `✦ 0` that opens nothing.

import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { useSessions } from '../../api/queries';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { sessionTitle } from '../../lib/sessionLabel';
import { isReviewOnly } from '../../lib/reviewOnly';
import { isDevelopBranchSession, openSessionInItsMode } from '../../lib/sessionMode';
import { chipRows, finishedRunLabel } from '../../lib/suggestionRunWatch';
import type { ChipRow } from '../../lib/suggestionRunWatch';
import { useAppStore } from '../../store';
import { CloseButton } from '../IconButton/CloseButton';
import { CloseIcon } from '../Icons/CloseIcon';
import { NoticeRowButton } from './NoticeRow';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { SuggestionsIcon } from '../Icons/SuggestionsIcon';
import diffViewStyles from './DiffView.module.css';
import { Popover } from '../Popover/Popover';
import chipStyles from './NoticesOverflowChip.module.css';
import styles from './SuggestionsFinishedChip.module.css';

interface Props {
  /** The diff pane — where focus goes if this chip disappears (the last row
   * was picked) while focus was inside it, as in `NoticesOverflowChip`. */
  diffPaneRef: RefObject<HTMLElement | null>;
}

/** The sessions behind the count: not the viewed one; a run going that the
 * reader has not seen, or a finished one they have not opened (`chipRows`). */
function useChipRows(): ChipRow[] {
  const sessions = useSessions().data;
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const unseen = useAppStore((s) => s.suggestionRunUnseen);
  const seenRunning = useAppStore((s) => s.suggestionRunSeenRunning);
  return chipRows(sessions ?? [], selectedSessionId, unseen, seenRunning);
}

/** Not drawn from outside (§94): Suggestions' runs are the Mac's. Asked here, so every place that shows the chip agrees. */
export function SuggestionsFinishedChip(props: Props) {
  const offered = useCan('suggestionsQuestions');
  return offered ? <SuggestionsFinishedChipBody {...props} /> : null;
}

function SuggestionsFinishedChipBody({ diffPaneRef }: Props) {
  const t = useT();
  const rows = useChipRows();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const empty = rows.length === 0;
  // The last row went away (picked or dismissed): the chip stays as the grey `✦ 0`, so the list
  // closes (render-time, like `NoticesOverflowChip`).
  if (empty && open) setOpen(false);

  // Same focus hand-off as `NoticesOverflowChip`: when the count reaches 0 with focus on the
  // chip, it goes to the diff pane (the list popover does the same when it unmounts, below).
  useLayoutEffect(() => {
    if (empty && wrapperRef.current?.contains(document.activeElement)) diffPaneRef.current?.focus();
  }, [empty, diffPaneRef]);
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    return () => {
      // `diffPaneRef.current` is null when `SessionUnavailable` hands over to `DiffView` (the
      // pane is not mounted yet): nothing is focused then and focus falls to `<body>`; accepted.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (wrapper && wrapper.contains(document.activeElement)) diffPaneRef.current?.focus();
    };
  }, [diffPaneRef]);

  const label = empty ? t('diff.suggestionsChip.none') : t('diff.suggestionsChip.some', { n: rows.length });

  return (
    <span className={chipStyles.anchor} ref={wrapperRef}>
      {empty ? (
        // docs/design.md §38: shown at 0 too, grey and still; it opens nothing but keeps its hover text.
        <button
          type="button"
          ref={anchorRef}
          className={`${diffViewStyles.notice} ${styles.chip} ${chipStyles.chipEmpty}`}
          aria-disabled="true"
          aria-label={label}
          title={label}
        >
          <SuggestionsIcon size={10} />0
        </button>
      ) : (
        <button
          type="button"
          ref={anchorRef}
          className={`${diffViewStyles.notice} ${styles.chip} ${chipStyles.chipJump}`}
          onClick={() => setOpen((o) => !o)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label}
          title={label}
        >
          <SuggestionsIcon size={10} />
          {rows.length}
        </button>
      )}
      {open && (
        <FinishedListPopover
          anchorRef={anchorRef}
          positionRef={wrapperRef}
          diffPaneRef={diffPaneRef}
          rows={rows}
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  );
}

interface PopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  positionRef: RefObject<HTMLElement | null>;
  diffPaneRef: RefObject<HTMLElement | null>;
  rows: ChipRow[];
  onClose: () => void;
}

/** One row per unseen session; a row switches to that session (which drops it
 * from the store's unseen set — `setSelectedSessionId`), and each has its own
 * Dismiss button. There is no "clear all". Closes on Escape or an outside pointerdown, like the "⚠ N" popover. */
function FinishedListPopover({ anchorRef, positionRef, diffPaneRef, rows, onClose }: PopoverProps) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const setSelectedSessionId = useAppStore((s) => s.setSelectedSessionId);
  const sessions = useSessions().data;
  const clearUnseen = useAppStore((s) => s.clearSuggestionRunUnseen);
  const markSeenRunning = useAppStore((s) => s.markSuggestionRunSeenRunning);
  // This panel going away with focus inside it (the last row was picked or dismissed) would drop
  // focus to `<body>`: hand it to the diff pane, as `NoticesOverflowChip`'s panel does.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (panel && panel.contains(document.activeElement)) diffPaneRef.current?.focus();
    };
  }, [diffPaneRef]);

  function pick(row: ChipRow) {
    const sessionId = row.session.id;
    // Not `close()`: the anchor may unmount with its last row. The clicked
    // row goes away (or this popover does), which would drop focus to
    // `<body>`, so hand it to the diff pane — the same place
    // `NoticesOverflowChip` sends it.
    onClose();
    // A Develop branch session is opened in Develop (docs/design.md §59, Issue #1168).
    const found = sessions?.find((x) => x.id === sessionId);
    if (found !== undefined && isDevelopBranchSession(found)) {
      // The Review-only page (§107) cannot open it: it is not seen, so the row stays; only the notice.
      if (isReviewOnly()) {
        useAppStore.getState().noteDevelopUnavailable();
        diffPaneRef.current?.focus();
        return;
      }
      // Not through `setSelectedSessionId`, which does the "seen" bookkeeping of opening a session: the same as Dismiss.
      if (row.kind === 'running') markSeenRunning(sessionId, row.runId);
      clearUnseen(sessionId);
      openSessionInItsMode(sessionId, sessions);
    } else setSelectedSessionId(sessionId);
    diffPaneRef.current?.focus();
  }

  // Dismiss: the same bookkeeping as opening the session (an unseen result
  // is dropped, a running run becomes "seen"), without going there. Focus
  // moves first, to a neighbouring row's Dismiss button or else the popover's Close;
  // when this was the last row the chip unmounts, and its own layout effect
  // hands focus (still inside it) to the diff pane.
  function dismiss(row: ChipRow, index: number) {
    // Each row's Dismiss is the sibling right after its row button.
    const rowButtons = bodyRef.current?.querySelectorAll('[data-testid="suggestions-finished-row"]');
    const dismissOf = (i: number) => rowButtons?.[i]?.nextElementSibling as HTMLElement | null | undefined;
    const neighbour = dismissOf(index + 1) ?? dismissOf(index - 1) ?? closeRef.current;
    neighbour?.focus();
    if (row.kind === 'running') markSeenRunning(row.session.id, row.runId);
    // Also for a running row: an older result still unseen goes with it.
    clearUnseen(row.session.id);
  }

  return (
    <Popover
      anchorRef={anchorRef}
      positionRef={positionRef}
      bodyRef={bodyRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('diff.suggestionsChip.heading')}
      onClose={onClose}
    >
      {(close) => (
        <>
          <div className={chipStyles.header}>
            <span className={chipStyles.heading}>{t('diff.suggestionsChip.heading')}</span>
            <CloseButton size={20} ref={closeRef} onClick={close} />
          </div>
          <div className={chipStyles.body} ref={bodyRef}>
            {rows.map((row, i) => (
              <Fragment key={row.session.id}>
                {i > 0 && <div className={chipStyles.divider} />}
                <div className={styles.rowWrap}>
                  <button
                    type="button"
                    className={styles.row}
                    data-testid="suggestions-finished-row"
                    onClick={() => pick(row)}
                    title={sessionTitle(row.session)}
                  >
                    <span className={styles.name}>{sessionTitle(row.session)}</span>
                    {row.kind === 'running' ? (
                      <span className={styles.status}>
                        <RunSpinner size={10} />
                        {t('common.running')}
                      </span>
                    ) : (
                      <span className={row.run.status === 'failed' ? styles.statusFailed : styles.status}>
                        {finishedRunLabel(row.run, t)}
                      </span>
                    )}
                  </button>
                  <NoticeRowButton label={t('common.dismiss')} ariaLabel={t('diff.suggestionsChip.dismissNamed', { name: sessionTitle(row.session) })} icon={<CloseIcon size={11} />} onClick={() => dismiss(row, i)} />
                </div>
              </Fragment>
            ))}
          </div>
        </>
      )}
    </Popover>
  );
}
