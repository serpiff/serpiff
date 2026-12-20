// The "⚠ N" notice chip (Issue #160 stage 2; since Issue #262,
// docs/design.md §7 "通知は常に ⚠ N にまとめる") — the ONLY way the
// session shows its notices; there are no individual notice chips any more.
// Since Issue #743 it lives in the footer's right area (§38「右: 通知のチップ」)
// and is always mounted: with no notice it is a grey `⚠ 0` that does not jump
// and opens nothing.

import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { SessionEventsStatus } from '../../api/events';
import type { SessionInfo } from '../../api/types';
import { usePrepareWorktree, useRetryLanguageServer } from '../../api/queries';
import { useT } from '../../i18n';
import { langDisplayName } from '../../lib/callsTree';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { heaviestNoticeTone, isKotlinLspExpired, noticeId, noticesLabel } from '../../lib/headerNotices';
import type { LspFailedNotice, LspUpdateNotice, Notice, NoticeTone } from '../../lib/headerNotices';
import { KOTLIN_LSP_RELEASES_URL, lspFailedNoticeCommands, lspFailedNoticeTitle, lspWarningNoticeTitle, noticeTitle } from '../../lib/headerNoticeTitles';
import type { LspSetupNoticeLanguage } from '../../lib/lspSetupNotice';
import type { LspTrustNoticeLanguage } from '../../lib/lspTrustNotice';
import type { LspUpdateNoticeLanguage } from '../../lib/lspUpdateNotice';
import { useAppStore } from '../../store';
import { CloseButton } from '../IconButton/CloseButton';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { TerminalIcon } from '../Icons/TerminalIcon';
import { WarningIcon } from '../Icons/WarningIcon';
import diffViewStyles from './DiffView.module.css';
import { CommandRow, LspSetupNoticeRow } from './LspSetupNotice';
import { LspTrustNoticeRow } from './LspTrustNotice';
import { LspUpdateNoticeRow } from './LspUpdateNotice';
import { NoticeRow, NoticeRowButton } from './NoticeRow';
import { PrPromoteNoticeRow } from './PrPromoteNotice';
import { Popover } from '../Popover/Popover';
import styles from './NoticesOverflowChip.module.css';

interface Props {
  /** Every current notice, as `DiffView.tsx` builds it: `headerNotices()`'s
   * order, then `sortNoticesBySeverity` (errors first) — the count behind
   * "⚠ N" and the list popover's own row order. */
  notices: Notice[];
  info: SessionInfo;
  connectionStatus: SessionEventsStatus;
  commentsErrorMessage: string | null;
  /** The session query's error message while it still has data (the
   * `'session'` notice's description; Issue #191). */
  sessionErrorMessage: string | null;
  /** The `'session'` row's Retry: refetches the session query. */
  onRetrySession: () => Promise<unknown>;
  missingLanguages: LspSetupNoticeLanguage[];
  untrustedLanguages: LspTrustNoticeLanguage[];
  /** The languages behind the `'lspUpdate'` rows (Issue #1033). */
  updateLanguages: LspUpdateNoticeLanguage[];
  sessionId: number;
  lspTrustAuthorValue: string | null;
  onDismissLspLanguage: (id: string) => void;
  onCheckAgainLsp: () => Promise<boolean>;
  onKeepOffLspTrust: () => void;
  /** Issue #293: `HeaderBar` got a request to open the trust popover
   * (`store.ts`'s `lspTrustOpenRequest`) — opens this list and, inside it,
   * the trust row's popover (`LspTrustNoticeRow`'s `openRequested`). */
  trustOpenRequested?: boolean;
  /** The trust row took the request (it is open); `HeaderBar` stops asking. */
  onTrustOpenHandled?: () => void;
  /** The diff pane (`DiffView.tsx`'s `tabIndex={-1}` scroll container) —
   * where focus goes when this chip disappears while focus was inside it
   * (see the effects below). */
  diffPaneRef: RefObject<HTMLElement | null>;
  /** Opens the setup script's log dialog (docs/design.md §39): the `View log` button of the
   * `'setupFailed'` row. Without it the row has no button. */
  onOpenSetupLog?: () => void;
  /** The `'newCommits'` row's `Refresh` (Issue #1417): the header's own manual Refresh (`DiffView`'s
   * `handleRefresh`). Without it the row has no button. */
  onRefresh?: () => void;
  /** The Refresh request is in flight: the row's button is busy. */
  refreshPending?: boolean;
}

export function NoticesOverflowChip({
  notices,
  info,
  connectionStatus,
  commentsErrorMessage,
  sessionErrorMessage,
  onRetrySession,
  missingLanguages,
  untrustedLanguages,
  updateLanguages,
  sessionId,
  lspTrustAuthorValue,
  onDismissLspLanguage,
  onCheckAgainLsp,
  onKeepOffLspTrust,
  trustOpenRequested = false,
  onTrustOpenHandled,
  diffPaneRef,
  onOpenSetupLog,
  onRefresh,
  refreshPending = false,
}: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const wrapperRef = useRef<HTMLSpanElement>(null);

  // Switching sessions (`DiffView` isn't keyed by session, so this chip can
  // stay mounted across the switch) closes the list popover — and with it
  // any nested LSP popover, which lives inside it — rather than leaving the
  // previous session's rows open (render-time adjustment, the same shape as
  // the other auto-closes in this file).
  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  if (sessionId !== prevSessionId) {
    setPrevSessionId(sessionId);
    setOpen(false);
  }
  // Same render-time shape: a request to open the trust popover opens the
  // list it lives in (the row takes it from there).
  const count = notices.length;
  const empty = count === 0;
  // The last notice went away (Issue #743, §38): the chip stays as the grey `⚠ 0`, so the list
  // closes with it (render-time, like the session switch above). The popover's own unmount hands
  // focus over (`NoticesListPopover`); the effect below covers focus on the chip itself.
  if (empty && open) setOpen(false);
  if (trustOpenRequested && !open && !empty) setOpen(true);

  // Focus on the chip when it turns into the `⚠ 0` one would otherwise stay on a button that does
  // nothing; hand it to the diff pane like a vanished chip (the same place closing the search bar
  // sends it). Also when this whole chip unmounts (the footer going away) with focus inside it: a
  // layout-effect cleanup runs during the deletion commit BEFORE React removes this subtree's DOM,
  // so `contains(document.activeElement)` still sees where focus was.
  useLayoutEffect(() => {
    if (empty && wrapperRef.current?.contains(document.activeElement)) diffPaneRef.current?.focus();
  }, [empty, diffPaneRef]);
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    return () => {
      // Reads `diffPaneRef.current` at cleanup time on purpose: the pane
      // element that exists NOW is the one to focus, not whichever one
      // existed when this chip mounted. When there is none (`SessionUnavailable`
      // handing over to `DiffView`, whose pane is not mounted yet) nothing is
      // focused and focus falls to `<body>`; accepted, it is a moment of loading.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (wrapper && wrapper.contains(document.activeElement)) diffPaneRef.current?.focus();
    };
  }, [diffPaneRef]);

  const tone = heaviestNoticeTone(notices);
  const toneClass =
    tone === 'danger' ? diffViewStyles.noticeDanger : tone === 'info' ? diffViewStyles.noticeInfo : diffViewStyles.noticeWarn;
  const label = noticesLabel(notices, t);

  return (
    // `.anchor` (not the button inside it) is the actual flex child of
    // the footer's right area, and what the list popover is placed against.
    <span className={styles.anchor} ref={wrapperRef}>
      {empty ? (
        // §38: shown at 0 too, in the grey of `ReviewRequestsChip`'s `chipEmpty`; not a button that
        // opens anything, but the hover text stays.
        <button
          type="button"
          ref={anchorRef}
          className={`${diffViewStyles.notice} ${styles.chip} ${styles.chipEmpty}`}
          aria-disabled="true"
          aria-label={label}
          title={label}
        >
          <WarningIcon />
          {count}
        </button>
      ) : (
        <button
          type="button"
          ref={anchorRef}
          // The jump asks for attention; an info-only list (newer language servers, a worktree ahead of head) is not asking for any.
          className={`${diffViewStyles.notice} ${toneClass} ${styles.chip} ${tone === 'info' ? '' : styles.chipJump}`}
          onClick={() => setOpen((o) => !o)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label}
          title={label}
        >
          <WarningIcon />
          {count}
        </button>
      )}
      {open && (
        <NoticesListPopover
          anchorRef={anchorRef}
          positionRef={wrapperRef}
          notices={notices}
          info={info}
          connectionStatus={connectionStatus}
          commentsErrorMessage={commentsErrorMessage}
          sessionErrorMessage={sessionErrorMessage}
          onRetrySession={onRetrySession}
          missingLanguages={missingLanguages}
          untrustedLanguages={untrustedLanguages}
          updateLanguages={updateLanguages}
          sessionId={sessionId}
          lspTrustAuthorValue={lspTrustAuthorValue}
          onDismissLspLanguage={onDismissLspLanguage}
          onCheckAgainLsp={onCheckAgainLsp}
          onKeepOffLspTrust={onKeepOffLspTrust}
          trustOpenRequested={trustOpenRequested}
          onTrustOpenHandled={onTrustOpenHandled}
          diffPaneRef={diffPaneRef}
          onOpenSetupLog={onOpenSetupLog}
          onRefresh={onRefresh}
          refreshPending={refreshPending}
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  );
}

interface PopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  /** What the popover is placed under: the chip's wrapper, not the chip
   * button itself — the button jumps (`.chipJump`'s `transform`), and a
   * measurement mid-jump would put the popover up to 5px too high. */
  positionRef: RefObject<HTMLElement | null>;
  notices: Notice[];
  info: SessionInfo;
  connectionStatus: SessionEventsStatus;
  commentsErrorMessage: string | null;
  sessionErrorMessage: string | null;
  onRetrySession: () => Promise<unknown>;
  missingLanguages: LspSetupNoticeLanguage[];
  untrustedLanguages: LspTrustNoticeLanguage[];
  updateLanguages: LspUpdateNoticeLanguage[];
  sessionId: number;
  lspTrustAuthorValue: string | null;
  onDismissLspLanguage: (id: string) => void;
  onCheckAgainLsp: () => Promise<boolean>;
  onKeepOffLspTrust: () => void;
  trustOpenRequested: boolean;
  onTrustOpenHandled: (() => void) | undefined;
  diffPaneRef: RefObject<HTMLElement | null>;
  onOpenSetupLog: (() => void) | undefined;
  onRefresh: (() => void) | undefined;
  refreshPending: boolean;
  onClose: () => void;
}

/**
 * The "⚠ N" chip's own list popover — one row per current notice, in the
 * order it's given (errors first, `sortNoticesBySeverity`). A plain
 * notice's row is its text plus its `noticeTitle` description
 * (docs/design.md §7: "各行は通知の文言 + その説明"); `'lsp'`/`'lspTrust'`
 * are each a button instead (`LspSetupNoticeRow`/`LspTrustNoticeRow`) that
 * opens their own popover right here, nested (dismiss/check-again/trust/
 * keep-off); `'lspFailed'` (one per failed language) is its text, the
 * failure reason, and a `Retry` button (`LspFailedNoticeRow`); `'lspWarning'`
 * (one per language) is its text plus the `lspWarningNoticeTitle`
 * description only, with no button.
 *
 * When a row goes away while this stays open (a Retry that cleared the
 * failure, a dismissed LSP row) and focus was on something inside that
 * row, the browser drops focus to `<body>`; the layout effect below hands
 * it to this panel's Close button instead. It only acts when a row
 * actually went away (some notice id from the previous render is gone —
 * NOT merely a new `notices` array, which `DiffView` builds on every
 * render: Safari/WKWebView leaves focus on `<body>` after a click, so
 * reacting to every re-render, a poll say, would pull focus to Close while
 * the reader is just looking), focus is actually lost (`<body>`/`null`),
 * and this panel is still in the document,
 * so it never fights the hand-off to the diff pane when the LAST notice
 * goes: the chip stays (as the grey `⚠ 0`, Issue #743) and closes this
 * panel with `setOpen(false)`, so the panel unmounts without re-rendering,
 * and its own unmount cleanup (below) moves focus to the diff pane.
 *
 * Closes on Escape or an outside pointerdown through `Popover`
 * (`usePopoverDismiss`, docs/design.md §49). A NESTED LSP popover inside
 * this panel takes the first Escape (the shared registry decides by the DOM),
 * and a second one, once it is gone, closes this one.
 */
function NoticesListPopover({
  anchorRef,
  positionRef,
  notices,
  info,
  connectionStatus,
  commentsErrorMessage,
  sessionErrorMessage,
  onRetrySession,
  missingLanguages,
  untrustedLanguages,
  updateLanguages,
  sessionId,
  lspTrustAuthorValue,
  onDismissLspLanguage,
  onCheckAgainLsp,
  onKeepOffLspTrust,
  trustOpenRequested,
  onTrustOpenHandled,
  diffPaneRef,
  onOpenSetupLog,
  onRefresh,
  refreshPending,
  onClose,
}: PopoverProps) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // This panel going away with focus inside it (the last notice vanished, a session switch) would
  // drop focus to `<body>`: hand it to the diff pane instead. A cleanup of a layout effect runs
  // before React removes the DOM, so the focus is still readable. Closing the panel by hand moves
  // focus to the chip first (`close`), so this does not fire then.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (panel && panel.contains(document.activeElement)) diffPaneRef.current?.focus();
    };
  }, [diffPaneRef]);
  // What the always-mounted live region below reads: a Retry that failed again
  // (`LspFailedNoticeRow`, Issue #291). Emptied when the next Retry starts so
  // the same sentence is read again.
  const [announcement, setAnnouncement] = useState('');

  // See this component's own doc: acts only when an id from the previous
  // render is missing now (a row went away). Starts from the ids the
  // popover opened with, so opening it never counts as a removal.
  const prevNoticeIdsRef = useRef(notices.map(noticeId));
  useLayoutEffect(() => {
    const ids = notices.map(noticeId);
    const rowRemoved = prevNoticeIdsRef.current.some((id) => !ids.includes(id));
    prevNoticeIdsRef.current = ids;
    if (!rowRemoved) return;
    const active = document.activeElement;
    if (panelRef.current?.isConnected && (active === null || active === document.body)) {
      closeRef.current?.focus();
    }
  }, [notices]);

  return (
    <Popover
      anchorRef={anchorRef}
      positionRef={positionRef}
      bodyRef={bodyRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('diff.notice.list')}
      onClose={onClose}
    >
      {(close) => (
        <>
          <div className={styles.header}>
            <span className={styles.heading}>{noticesLabel(notices, t)}</span>
            <CloseButton size={20} ref={closeRef} onClick={close} />
          </div>
          {/* The rows scroll here once the popover reaches the viewport's
              bottom margin (`usePopoverPlacement`'s `max-height`); the header
              above stays put. */}
          <div className={styles.body} ref={bodyRef}>
            <NoticeRows
              notices={notices}
              info={info}
              connectionStatus={connectionStatus}
              commentsErrorMessage={commentsErrorMessage}
              sessionErrorMessage={sessionErrorMessage}
              onRetrySession={onRetrySession}
              missingLanguages={missingLanguages}
              untrustedLanguages={untrustedLanguages}
              updateLanguages={updateLanguages}
              sessionId={sessionId}
              lspTrustAuthorValue={lspTrustAuthorValue}
              onDismissLspLanguage={onDismissLspLanguage}
              onCheckAgainLsp={onCheckAgainLsp}
              onKeepOffLspTrust={onKeepOffLspTrust}
              trustOpenRequested={trustOpenRequested}
              onTrustOpenHandled={onTrustOpenHandled}
              diffPaneRef={diffPaneRef}
              onOpenSetupLog={onOpenSetupLog}
              onRefresh={onRefresh}
              refreshPending={refreshPending}
              onClose={onClose}
              listCloseRef={closeRef}
              onAnnounce={setAnnouncement}
            />
          </div>
          <div className={styles.srOnly} aria-live="polite">
            {announcement}
          </div>
        </>
      )}
    </Popover>
  );
}

type NoticeRowsProps = Omit<PopoverProps, 'anchorRef' | 'positionRef'> & {
  /** The list's close button, where focus goes when a row it held goes away; an unattached ref where the rows are not in a list popover. */
  listCloseRef: RefObject<HTMLButtonElement | null>;
  /** Says something to the list's live region (a Retry that failed again). */
  onAnnounce: (text: string) => void;
};

/**
 * The rows of the notices list (the text and description of each notice, with its own buttons: Refresh, Retry, View log, the language server
 * popovers, ...). The `⚠ N` chip's popover draws them, and so does the narrow screen's "⋯" menu (docs/design.md §92), so there is one list of
 * rows. `onClose` closes whatever holds them (a button that opens a dialog closes it first).
 */
export function NoticeRows({
  notices,
  info,
  connectionStatus,
  commentsErrorMessage,
  sessionErrorMessage,
  onRetrySession,
  missingLanguages,
  untrustedLanguages,
  updateLanguages,
  sessionId,
  lspTrustAuthorValue,
  onDismissLspLanguage,
  onCheckAgainLsp,
  onKeepOffLspTrust,
  trustOpenRequested,
  onTrustOpenHandled,
  diffPaneRef,
  onOpenSetupLog,
  onRefresh,
  refreshPending,
  onClose,
  listCloseRef: closeRef,
  onAnnounce: setAnnouncement,
}: NoticeRowsProps) {
  const t = useT();
  const setSelectedSessionId = useAppStore((s) => s.setSelectedSessionId);
  return (
    <>
            {notices.map((notice, i) => (
              <Fragment key={noticeId(notice)}>
                {i > 0 && <div className={styles.divider} />}
                {notice.key === 'lsp' ? (
                  <LspSetupNoticeRow
                    languages={missingLanguages}
                    onDismiss={onDismissLspLanguage}
                    onCheckAgain={onCheckAgainLsp}
                    tone={notice.tone}
                    listCloseRef={closeRef}
                  />
                ) : notice.key === 'lspTrust' ? (
                  <LspTrustNoticeRow
                    languages={untrustedLanguages}
                    sessionId={sessionId}
                    headSha={info.head_sha}
                    author={lspTrustAuthorValue}
                    onKeepOff={onKeepOffLspTrust}
                    tone={notice.tone}
                    listCloseRef={closeRef}
                    openRequested={trustOpenRequested}
                    onOpenHandled={onTrustOpenHandled}
                  />
                ) : notice.key === 'prPromote' && info.pr_candidate !== null ? (
                  <PrPromoteNoticeRow
                    candidate={info.pr_candidate}
                    sessionId={sessionId}
                    tone={notice.tone}
                    listCloseRef={closeRef}
                    onOpenSession={(id) => {
                      // Same hand-off as `SuggestionsFinishedChip`'s `pick`: not
                      // `close()` (the anchor may unmount with its last row), so
                      // focus goes to the diff pane.
                      onClose();
                      setSelectedSessionId(id);
                      diffPaneRef.current?.focus();
                    }}
                  />
                ) : notice.key === 'setupFailed' ? (
                  // docs/design.md §39: the reason as the description and `View log`, which opens the
                  // log dialog and the list closes (this row goes with it). The dialog takes focus and,
                  // on close, hands it to the diff pane (`SetupLogDialog`'s `fallbackFocusRef`).
                  <NoticeRow
                    tone={notice.tone}
                    text={notice.text}
                    description={noticeTitle(notice, info, commentsErrorMessage, connectionStatus, t)}
                  >
                    {onOpenSetupLog && (
                      <NoticeRowButton
                        label={t('diff.notice.viewLog')}
                        icon={<TerminalIcon size={13} />}
                        onClick={() => {
                          onClose();
                          onOpenSetupLog();
                        }}
                      />
                    )}
                  </NoticeRow>
                ) : notice.key === 'newCommits' ? (
                  // Issue #1417: the way back from a held head, on the spot — the same Refresh as the header's.
                  // The row stays (the description is unchanged); it goes when the refresh clears the hold.
                  <NoticeRow
                    tone={notice.tone}
                    text={notice.text}
                    description={noticeTitle(notice, info, commentsErrorMessage, connectionStatus, t)}
                  >
                    {onRefresh && (
                      <NoticeRowButton
                        label={refreshPending ? t('diff.header.refresh.refreshing') : t('diff.header.refresh')}
                        icon={<RefreshIcon size={13} />}
                        onClick={() => {
                          if (!refreshPending) onRefresh();
                        }}
                        busy={refreshPending}
                        spinning={refreshPending}
                      />
                    )}
                  </NoticeRow>
                ) : notice.key === 'lspFailed' ? (
                  <LspFailedNoticeRow notice={notice} sessionId={sessionId} onAnnounce={setAnnouncement} />
                ) : notice.key === 'lspUpdate' ? (
                  // Issue #1033: `Later` and `Update…`; the language is looked up by id (it is in the list
                  // as long as the notice is).
                  <LspUpdateRowFor notice={notice} languages={updateLanguages} listCloseRef={closeRef} />
                ) : notice.key === 'lspWarning' ? (
                  // Issue #316: text and description only — no Retry, no "Don't show".
                  <NoticeRow
                    tone={notice.tone}
                    text={notice.text}
                    description={lspWarningNoticeTitle(notice.lang, notice.warning, t)}
                  />
                ) : notice.key === 'worktreeUnassigned' ? (
                  <WorktreeUnassignedRow
                    tone={notice.tone}
                    text={notice.text}
                    description={noticeTitle(notice, info, commentsErrorMessage, connectionStatus, t)}
                    sessionId={sessionId}
                  />
                ) : notice.key === 'session' ? (
                  <SessionNoticeRow
                    tone={notice.tone}
                    text={notice.text}
                    description={noticeTitle(notice, info, commentsErrorMessage, connectionStatus, t, sessionErrorMessage)}
                    onRetry={onRetrySession}
                  />
                ) : (
                  <NoticeRow
                    tone={notice.tone}
                    text={notice.text}
                    description={noticeTitle(notice, info, commentsErrorMessage, connectionStatus, t)}
                  />
                )}
              </Fragment>
            ))}
    </>
  );
}

function LspUpdateRowFor({
  notice,
  languages,
  listCloseRef,
}: {
  notice: LspUpdateNotice;
  languages: LspUpdateNoticeLanguage[];
  listCloseRef: RefObject<HTMLButtonElement | null>;
}) {
  const language = languages.find((l) => l.id === notice.lang);
  return language ? <LspUpdateNoticeRow language={language} text={notice.text} tone={notice.tone} listCloseRef={listCloseRef} /> : null;
}

/**
 * The "Session info out of date" row (Issue #191, docs/design.md §7
 * 「セッション情報の取得の失敗」): the session query's error as the
 * description and a `Retry` button that refetches it. Same busy handling as
 * `LspFailedNoticeRow` (`aria-disabled`, spinning icon). A successful refetch
 * clears the notice and this row with it; a failed one leaves it, with the
 * new error.
 */
function SessionNoticeRow({
  tone,
  text,
  description,
  onRetry,
}: {
  tone: NoticeTone;
  text: string;
  description: string;
  onRetry: () => Promise<unknown>;
}) {
  const t = useT();
  const [retrying, setRetrying] = useState(false);

  function handleRetry() {
    if (retrying) return;
    setRetrying(true);
    void onRetry().finally(() => setRetrying(false));
  }

  return (
    <NoticeRow tone={tone} text={text} description={description}>
      <NoticeRowButton
        label={retrying ? t('common.retrying') : t('common.retry')}
        icon={<RefreshIcon size={13} />}
        onClick={handleRetry}
        busy={retrying}
        spinning={retrying}
      />
    </NoticeRow>
  );
}

/**
 * The `No worktree` row (docs/design.md §42): the session lost its slot (or its assignment failed),
 * and `Prepare worktree` is the touch that starts one again. The row goes when the answer says
 * `preparing`; a failed request shows a toast and the row stays.
 */
function WorktreeUnassignedRow({
  tone,
  text,
  description,
  sessionId,
}: {
  tone: NoticeTone;
  text: string;
  description: string;
  sessionId: number;
}) {
  const t = useT();
  const prepare = usePrepareWorktree(sessionId);
  const pushToast = useAppStore((s) => s.pushToast);
  const busy = prepare.isPending;

  function handlePrepare() {
    if (busy) return;
    prepare.mutate(undefined, {
      onError: (err) => pushToast(t('diff.notice.prepareFailed', { message: err instanceof Error ? err.message : String(err) }), 'danger'),
    });
  }

  return (
    <NoticeRow tone={tone} text={text} description={description}>
      <NoticeRowButton
        label={busy ? t('diff.notice.preparing') : t('diff.notice.prepareWorktree')}
        icon={<RefreshIcon size={13} />}
        onClick={handlePrepare}
        busy={busy}
        spinning={busy}
      />
    </NoticeRow>
  );
}

/**
 * A failed language server's row (2026-09-29, docs/design.md §7): its text,
 * the failure reason, and a `Retry` button. Retry sends `POST
 * /api/sessions/{id}/lsp/{lang}/retry` (`?commit=` while a commit is shown;
 * `useRetryLanguageServer`, Issue #291), which resets the failure and starts
 * the language server in place; meanwhile its icon spins and its label reads
 * `Retrying…`. When the answer is `failed` the row stays and says `Failed
 * again.` under its description (muted, not itself a live region: the list
 * popover's always-mounted live region reads `Language server failed again —
 * <language>: <reason>` through `onAnnounce`); the next press clears it. Any
 * other answer shows nothing here: the `lsp/status` refetch that follows
 * drops the row once the language is no longer `failed` (`starting` is then
 * the header's own `Starting …`). A failed POST shows a toast and the row
 * stays. The list popover stays open either way (the button is inside it, so
 * its outside-click close never fires). The note goes with the row when the
 * popover is closed.
 *
 * `aria-disabled`, not `disabled`, while retrying: some browsers drop focus
 * to `<body>` when the focused button becomes `disabled`. `handleRetry`
 * ignores presses in the meantime instead.
 */
function LspFailedNoticeRow({
  notice,
  sessionId,
  onAnnounce,
}: {
  notice: LspFailedNotice;
  sessionId: number;
  onAnnounce: (text: string) => void;
}) {
  const t = useT();
  const retry = useRetryLanguageServer(sessionId);
  const [retrying, setRetrying] = useState(false);
  const [failedAgain, setFailedAgain] = useState(false);

  function handleRetry() {
    if (retrying) return;
    setRetrying(true);
    setFailedAgain(false);
    onAnnounce('');
    void retry(notice.lang)
      .then((response) => {
        // TanStack Query hands observers their update through `setTimeout(0)`,
        // so for one tick after the `invalidateQueries` inside `retry` resolves
        // the row may show the old reason next to `Failed again.` (or, for
        // `ready`, a row back at `Retry` that then goes away; as since #262).
        // About a frame; the announcement uses the response's own reason.
        if (response?.state !== 'failed') return;
        setFailedAgain(true);
        const name = langDisplayName(notice.lang);
        onAnnounce(
          response.reason
            ? t('diff.notice.failedAgainAnnounceReason', { name, reason: response.reason })
            : t('diff.notice.failedAgainAnnounce', { name }),
        );
      })
      .finally(() => setRetrying(false));
  }

  const commands = lspFailedNoticeCommands(notice.lang, notice.code);

  return (
    <NoticeRow
      tone={notice.tone}
      text={notice.text}
      description={lspFailedNoticeTitle(notice.reason, notice.lang, notice.code, t)}
      extra={
        <>
          {failedAgain && <span className={styles.failedAgain}>{t('diff.notice.failedAgain')}</span>}
          {commands && (
            // docs/design.md §8 "C++" / "Swift": serpiff never runs these (each
            // runs the project's own code or changes the system); the buttons only copy.
            <div className={styles.commandList}>
              {commands.map((command) => (
                // `server` only names the default install-command label, which
                // `copyLabel` replaces; these commands aren't a server's.
                <CommandRow key={command} command={command} server="" copyLabel={t('lsp.setup.copyItem', { command })} />
              ))}
              {/* docs/design.md §8 "Kotlin" → "期限切れの知らせ": under the Homebrew command, the other way to update. */}
              {isKotlinLspExpired(notice.lang, notice.code) && (
                <span className={styles.otherwise}>
                  {t('diff.notice.kotlinExpiredOtherwiseBefore')}
                  <a href={KOTLIN_LSP_RELEASES_URL} className={styles.externalLink} {...externalLinkClickHandlers(KOTLIN_LSP_RELEASES_URL)}>
                    {KOTLIN_LSP_RELEASES_URL}
                  </a>
                  {t('diff.notice.kotlinExpiredOtherwiseAfter')}
                </span>
              )}
            </div>
          )}
        </>
      }
    >
      <NoticeRowButton
        label={retrying ? t('common.retrying') : t('common.retry')}
        icon={<RefreshIcon size={13} />}
        onClick={handleRetry}
        busy={retrying}
        spinning={retrying}
      />
    </NoticeRow>
  );
}
