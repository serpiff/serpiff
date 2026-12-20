import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

import { useAbout } from '../../api/queries';
import { useT } from '../../i18n';
import { feedbackUrl } from '../../lib/feedbackUrl';
import type { FeedbackKind } from '../../lib/feedbackUrl';
import { followExternalLink } from '../../lib/externalLinkClick';
import { modalPortalRoot } from '../../lib/modalPortalRoot';
import { isApp } from '../../lib/tauri';
import { useCan } from '../../lib/useCan';
import { FeedbackIcon } from '../Icons/FeedbackIcon';
import { Popover } from '../Popover/Popover';
import railStyles from '../Sidebar/SidebarRail.module.css';
import styles from './FeedbackButton.module.css';

/**
 * The "send feedback" button (Issue #1476, docs/design.md §13 「レールと 1 区画ずつの表示」): at the bottom of the
 * Review screen's left rail, above the phone button, and at the bottom left of Develop's worktree list, to the left of
 * the phone button (Develop has no left rail). Not a panel: no `aria-pressed`, no open mark. It opens a two-row menu to its right (「不具合を報告」 /
 * 「機能をリクエスト」); a row opens GitHub's issue form in the browser with the version, the macOS version and how serpiff
 * was launched filled in (`feedbackUrl`, `GET /api/about`), nothing else. Not offered from outside or on the narrow screen
 * (`useCan('feedback')`). The button works while the versions are unknown: the fields are then left empty.
 *
 * The menu is drawn into the page's modal portal root (`lib/modalPortalRoot.ts`): the rail is its own stacking context and
 * scrolls, so a menu inside it would be drawn under the panel and clipped.
 */
export function FeedbackButton() {
  // Split in two so `GET /api/about` is not asked where the button is not offered (from outside the outward listener refuses it).
  return useCan('feedback') ? <FeedbackMenuButton /> : null;
}

function FeedbackMenuButton() {
  const t = useT();
  const about = useAbout();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // The menu is drawn at the end of the DOM, so a Tab out of it would land far from the button: close it and give the focus back instead when a Tab leaves it.
  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    // Only a Tab that leaves the menu (past the last row, or back from the first); between the rows the browser moves the focus.
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const leaving = e.shiftKey ? e.target === rows[0] : e.target === rows[rows.length - 1];
    if (!leaving) return;
    e.preventDefault();
    setOpen(false);
    buttonRef.current?.focus();
  };

  const item = (kind: FeedbackKind, label: string, close: () => void, first: boolean) => (
    <button
      type="button"
      role="menuitem"
      className={styles.menuItem}
      autoFocus={first}
      data-feedback-kind={kind}
      onClick={() => {
        close();
        followExternalLink(feedbackUrl(kind, { version: about.data?.version, os: about.data?.os_version, app: isApp() }));
      }}
    >
      {label}
    </button>
  );

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={railStyles.railButton}
        aria-label={t('feedback.title')}
        title={t('feedback.title')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-rail-action="feedback"
        onClick={() => setOpen((v) => !v)}
      >
        <FeedbackIcon size={16} />
      </button>
      {open &&
        createPortal(
          <Popover anchorRef={buttonRef} role="menu" aria-label={t('feedback.menu')} width="fit" padding="menu" side="right" onClose={() => setOpen(false)} onKeyDown={onMenuKeyDown}>
            {(close) => (
              <>
                {item('bug', t('feedback.bug'), close, true)}
                {item('feature', t('feedback.feature'), close, false)}
              </>
            )}
          </Popover>,
          modalPortalRoot(),
        )}
    </>
  );
}
