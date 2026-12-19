import type { ReactNode } from 'react';

import { useT } from '../../i18n';
import { FileDiffIcon } from '../Icons/FileDiffIcon';
import { MoreIcon } from '../Icons/MoreIcon';
import { NARROW_CHAT_CONTROLS_ID } from '../ClaudeChat/ChatControls';
import styles from './NarrowDevelopHeader.module.css';

interface Props {
  /** The worktree's name (clipped); `null`: no row is open. */
  name: string | null;
  /** The worktree's path, for the name's `title`. */
  title?: string;
  /** The PR badge, right of the name (a link to GitHub, `BranchPrBadge`). */
  pr?: ReactNode;
  /** `chat`: the button is Changes; `changes`: it is Chat. */
  view: 'chat' | 'changes';
  /** The files of the range now shown (the Changes button's number); none until a snapshot is taken. */
  changesCount?: number;
  /** No Changes / Chat button: no worktree is open (a standalone chat, a row being made). */
  canToggle: boolean;
  onBack: () => void;
  onToggle: () => void;
  /** The "⋯" menu (§98), the chat's: the conversations' list (with a new conversation) and ending the chat. Stop is in the message box. Not drawn over the changes. */
  menuOpen: boolean;
  onMenu: () => void;
}

/**
 * The narrow Develop's header (docs/design.md §98), one row of 44px controls like Review's (`NarrowHeaderBar`, §92): `←` (the list),
 * the worktree's name (clipped) and its PR badge, `Changes` / `Chat`, and "⋯". It is drawn inside the screen's own full-screen
 * frame, so the safe area (§95) is that frame's padding.
 */
export function NarrowDevelopHeader({ name, title, pr, view, changesCount, canToggle, onBack, onToggle, menuOpen, onMenu }: Props) {
  const t = useT();
  return (
    <div className={styles.bar} data-narrow-develop-header>
      <button type="button" className={`${styles.tap} ${styles.back}`} aria-label={t('narrow.develop.back')} title={t('narrow.develop.back')} onClick={onBack}>
        <span aria-hidden="true">←</span>
      </button>
      <span className={styles.name} title={title ?? name ?? undefined}>
        {name}
      </span>
      {pr !== undefined && <span className={styles.pr}>{pr}</span>}
      <span className={styles.spacer} />
      {canToggle && (
        <button type="button" className={`${styles.tap} ${styles.toggle}`} onClick={onToggle} data-narrow-develop-toggle={view === 'chat' ? 'changes' : 'chat'}>
          {view === 'chat' ? (
            <>
              <FileDiffIcon size={14} />
              <span>{t('develop.changes.title')}</span>
              {changesCount !== undefined && <span className={styles.count}>{changesCount}</span>}
            </>
          ) : (
            <span>{t('narrow.develop.chat')}</span>
          )}
        </button>
      )}
      {canToggle && view === 'chat' && (
        <button
          type="button"
          className={`${styles.tap} ${styles.more}`}
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? NARROW_CHAT_CONTROLS_ID : undefined}
          aria-label={t('narrow.develop.menu')}
          title={t('narrow.develop.menu')}
          onClick={onMenu}
        >
          <MoreIcon size={14} />
        </button>
      )}
    </div>
  );
}
