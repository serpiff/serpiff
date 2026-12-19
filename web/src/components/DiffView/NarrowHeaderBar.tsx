import { useEffect, useRef, useState } from 'react';

import { useSessions } from '../../api/queries';
import type { SessionInfo } from '../../api/types';
import { useT } from '../../i18n';
import { heaviestNoticeTone, noticesLabel } from '../../lib/headerNotices';
import { isRemoteMode } from '../../lib/remoteAccess';
import { reviewBadge } from '../../lib/reviewBadge';
import { sessionKindLabel, sessionTitle } from '../../lib/sessionLabel';
import { useAppStore } from '../../store';
import { useAppMenuItems } from '../AppMenu/useAppMenuItems';
import { Caret } from '../Chevron/Caret';
import { EyeIcon } from '../Icons/EyeIcon';
import { MoreIcon } from '../Icons/MoreIcon';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { ReviewIcon } from '../Icons/ReviewIcon';
import { ReviewApprovedIcon } from '../Icons/ReviewApprovedIcon';
import { ReviewChangesRequestedIcon } from '../Icons/ReviewChangesRequestedIcon';
import { ReviewCommentedIcon } from '../Icons/ReviewCommentedIcon';
import { SessionPanelInline } from '../SessionList/SessionList';
import { Synced } from './DiffFooterLeft';
import type { NoticesChipProps } from './DiffFooter';
import { useNoticesWiring } from './useNoticesWiring';
import { HeaderOverflowMenu } from './HeaderOverflowMenu';
import { NoticeRows } from './NoticesOverflowChip';
import type { OverflowMenuItemContent } from './HeaderOverflowMenu';
import diffStyles from './DiffView.module.css';
import styles from './NarrowHeaderBar.module.css';

export interface NarrowHeaderBarProps {
  sessionId: number;
  info: SessionInfo;
  totalCount: number;
  viewedCount: number;
  commentCount: number;
  onRefresh: () => void;
  refreshPending: boolean;
  /** What the footer's `⚠ N` chip is given: the narrow screen has no footer, so the notices are a dot on "⋯" and rows in its menu. */
  noticesProps: NoticesChipProps;
}

/**
 * The header bar of the narrow screen (docs/design.md §92, Issue #1439): one row, `[≡] session name (clipped) ⚠N [Review N] [⋯]`,
 * every control 44px tall. The "⋯" menu holds Refresh, hide / show Viewed (`h`) and switching the session (the list of sessions
 * only: no New session, no repository management). Everything else of `HeaderBar` (the mode toggle, Merge, the layout
 * switch, settings, Open in Develop, Viewed patterns, the stack chip, progress, the toggles) is not drawn, and the overflow
 * walk of `lib/headerOverflow.ts` is not used: nothing in this row can run out of room but the name, which is clipped.
 */
export function NarrowHeaderBar({ sessionId, info, totalCount, viewedCount, commentCount, onRefresh, refreshPending, noticesProps }: NarrowHeaderBarProps) {
  const t = useT();
  const listOpen = useAppStore((s) => s.narrowListOpen);
  const setListOpen = useAppStore((s) => s.setNarrowListOpen);
  const setReviewOpen = useAppStore((s) => s.setReviewOpen);
  const hideViewed = useAppStore((s) => s.hideViewed);
  const setHideViewed = useAppStore((s) => s.setHideViewed);
  const record = useSessions().data?.find((s) => s.id === sessionId);
  const name = record ? sessionTitle(record) : sessionKindLabel(info.kind);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // The notices (docs/design.md §92): a dot on "⋯" (danger, or warn; an info-only list asks for no attention, as the chip does not jump), and
  // their rows in the menu. A request to open the language server trust row (`CallsTree`'s `Turn on…`) opens the menu.
  const notices = noticesProps.notices;
  const wiring = useNoticesWiring(sessionId, notices);
  const noticeTone = heaviestNoticeTone(notices);
  const dotTone = notices.length > 0 && noticeTone !== 'info' ? noticeTone : null;
  const noticeLabel = notices.length > 0 ? noticesLabel(notices, t) : null;
  if (wiring.trustOpenRequested && !menuOpen) setMenuOpen(true);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [sessionsOpen, setSessionsOpen] = useState(false);
  useEffect(() => {
    if (!sessionsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSessionsOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [sessionsOpen]);

  const { notifications } = useAppMenuItems();
  const items: OverflowMenuItemContent[] = [
    {
      icon: <RefreshIcon size={14} />,
      label: t('diff.header.refresh'),
      disabled: refreshPending,
      onSelect: onRefresh,
      closesMenu: true,
    },
    {
      icon: <EyeIcon size={14} closed={hideViewed} />,
      label: hideViewed ? t('diff.header.showViewed') : t('diff.header.hideViewed'),
      onSelect: () => setHideViewed(!hideViewed),
      closesMenu: true,
    },
    // 「通知…」 (docs/design.md §97): over remote access only.
    ...(isRemoteMode() ? [notifications] : []),
  ];

  // The last review the viewer sent is told by the Review button itself (docs/design.md §92, decided in stage 4: the row is short): its icon
  // and colour change, and the state's name joins its label. Changes requested is red even when everything is viewed; Approved is the
  // green of "all viewed"; Commented and none leave the button as it is.
  const badge = reviewBadge(info.review_state, t);
  const done = badge?.icon === 'approved' || (badge?.icon !== 'changes_requested' && totalCount > 0 && viewedCount === totalCount);
  const stateName = badge ? t(`common.reviewState.${info.review_state as 'approved' | 'changes_requested' | 'commented'}`) : null;
  const reviewLabel = commentCount > 0 ? t('diff.header.reviewPending', { n: commentCount }) : t('diff.header.review');
  const reviewName = stateName === null ? reviewLabel : t('narrow.header.reviewWithState', { label: reviewLabel, state: stateName });
  return (
    <div className={styles.bar} data-narrow-header>
      <button
        type="button"
        className={listOpen ? `${styles.tap} ${styles.listButton} ${styles.listButtonOpen}` : `${styles.tap} ${styles.listButton}`}
        aria-pressed={listOpen}
        aria-label={t('narrow.list.open')}
        title={t('narrow.list.open')}
        onClick={() => setListOpen(!listOpen)}
      >
        <span aria-hidden="true">≡</span>
      </button>
      {/* The session name opens the sessions sheet (docs/design.md §92, decided in stage 4): the one way to switch. */}
      <button
        type="button"
        className={`${styles.tap} ${styles.name}`}
        aria-haspopup="dialog"
        aria-expanded={sessionsOpen}
        data-narrow-session-title
        aria-label={t('narrow.header.switchSessionNamed', { name })}
        title={name}
        onClick={() => setSessionsOpen(true)}
      >
        <span className={styles.nameText}>{name}</span>
        <Caret size={12} className={styles.nameCaret} />
      </button>
      {info.kind.type === 'pull_request' && (
        <>
          <button
            type="button"
            className={[
              diffStyles.reviewButton,
              done ? diffStyles.reviewButtonDone : '',
              badge?.icon === 'changes_requested' ? styles.reviewChanges : '',
              styles.tap,
              styles.reviewTap,
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={() => setReviewOpen(true)}
            aria-label={reviewName}
            title={reviewName}
            data-review-state={badge?.icon}
          >
            {badge?.icon === 'approved' ? (
              <ReviewApprovedIcon size={14} />
            ) : badge?.icon === 'changes_requested' ? (
              <ReviewChangesRequestedIcon size={14} />
            ) : badge?.icon === 'commented' ? (
              <ReviewCommentedIcon size={14} />
            ) : (
              <ReviewIcon size={14} />
            )}
            {commentCount > 0 ? <span className={diffStyles.reviewCount}>{commentCount}</span> : <span>{t('diff.header.review')}</span>}
          </button>
        </>
      )}
      <button
        ref={moreRef}
        type="button"
        className={`${styles.tap} ${styles.more}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={noticeLabel === null ? t('narrow.header.more') : t('narrow.header.moreNotices', { label: noticeLabel })}
        title={noticeLabel === null ? t('narrow.header.more') : t('narrow.header.moreNotices', { label: noticeLabel })}
        onClick={() => setMenuOpen(!menuOpen)}
      >
        <MoreIcon size={14} />
        {dotTone !== null && <span className={dotTone === 'danger' ? `${styles.dot} ${styles.dotDanger}` : `${styles.dot} ${styles.dotWarn}`} data-notice-dot={dotTone} aria-hidden="true" />}
      </button>
      {menuOpen && (
        <HeaderOverflowMenu
          anchorRef={moreRef}
          keys={[]}
          extraItems={items}
          header={
            <>
              <Synced info={info} />
              {notices.length > 0 && (
                <div className={styles.notices} data-narrow-notices>
                  <NoticeRows
                    {...noticesProps}
                    onOpenSetupLog={noticesProps.onOpenSetupLog}
                    onRefresh={noticesProps.onRefresh}
                    refreshPending={noticesProps.refreshPending ?? false}
                    trustOpenRequested={wiring.trustOpenRequested}
                    onTrustOpenHandled={wiring.onTrustOpenHandled}
                    onKeepOffLspTrust={wiring.onKeepOffLspTrust}
                    onClose={() => setMenuOpen(false)}
                    listCloseRef={closeRef}
                    onAnnounce={setAnnouncement}
                  />
                  <div className={styles.srOnly} aria-live="polite">
                    {announcement}
                  </div>
                </div>
              )}
            </>
          }
          onClose={() => setMenuOpen(false)}
        />
      )}
      {sessionsOpen && (
        <div className={styles.sheet} role="dialog" aria-label={t('narrow.header.sessionLabel')}>
          <div className={styles.sheetHead}>
            <span className={styles.sheetTitle}>{t('narrow.header.switchSession')}</span>
            <button type="button" className={`${styles.tap} ${styles.more}`} aria-label={t('common.close')} onClick={() => setSessionsOpen(false)}>
              <span aria-hidden="true">×</span>
            </button>
          </div>
          <div className={styles.sheetBody}>
            <SessionPanelInline onSelected={() => setSessionsOpen(false)} />
          </div>
        </div>
      )}
    </div>
  );
}
