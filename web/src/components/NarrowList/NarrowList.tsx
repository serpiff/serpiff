import { useEffect, useLayoutEffect, useRef } from 'react';

import { useFiles, useSession, useThreads } from '../../api/queries';
import { useT } from '../../i18n';
import { isConversationPanelVisible } from '../../lib/conversation';
import { DevelopScopeProvider } from '../../lib/developScope';
import type { DevelopPanelContext } from '../../lib/developPanel';
import { useCan } from '../../lib/useCan';
import { HeaderModeToggle } from '../AppModeToggle/HeaderModeToggle';
import { useSidebarCardEscape } from '../../lib/sidebarCard';
import { threadsCounts } from '../../lib/threadsPanel';
import { useAppStore } from '../../store';
import { CloseIcon } from '../Icons/CloseIcon';
import { SidebarPanels } from '../Sidebar/SidebarPanels';
import styles from './NarrowList.module.css';

/** The rail's panels the narrow Develop's Files sheet draws (§98): the changes' Files, no pull request panels. */
const DEVELOP_FILES: DevelopPanelContext = { diff: true, pr: false };

/**
 * The narrow screen's list (docs/design.md §92, Issue #1439): a full-screen sheet over the diff, under the header bar, with the
 * tabs Files and Threads (Threads for a pull request session only, as in the sidebar) and a close button. The bodies are
 * `SidebarPanels`' own (`narrowPanel`), so they are the sidebar's Files tree and Threads list. Choosing a file, a declaration
 * or a thread is the same click as on the desktop (`jumpTo` and the like make a new selection, `selection.nonce`), after which
 * the list closes. It is always mounted while a session is on screen and only hidden when closed, so the tree keeps its state;
 * the diff under it is not hidden either, so a jump scrolls it while the list is still up. Open / tab are not saved.
 * Above the tabs sits the Review | Develop toggle (§98, `developMode`), the narrow screen's way into Develop.
 * `develop` (§98): the narrow Develop's Files sheet over a worktree's changes: Files only, from the snapshot the screen's `DiffSourceProvider` gives (no counts, no Threads).
 */
export function NarrowList({ sessionId, develop = false }: { sessionId: number; develop?: boolean }) {
  const t = useT();
  const open = useAppStore((s) => s.narrowListOpen);
  const tab = useAppStore((s) => s.narrowListTab);
  const setOpen = useAppStore((s) => s.setNarrowListOpen);
  const setTab = useAppStore((s) => s.setNarrowListTab);
  const session = useSession(sessionId).data;
  const hasThreads = !develop && session !== undefined && isConversationPanelVisible(session.kind);
  const canToggleMode = useCan('developMode');
  const shownTab = tab === 'threads' && hasThreads ? 'threads' : 'files';

  // The counts the sidebar's headings have at their right end (`SidebarPanels`): viewed/total, and Threads' New (none until a
  // review has been submitted).
  const filesQuery = useFiles(develop ? undefined : sessionId);
  const threadsQuery = useThreads(sessionId, hasThreads);
  const counts = {
    files: filesQuery.data ? `${filesQuery.data.filter((f) => f.viewed).length}/${filesQuery.data.length}` : null,
    threads: threadsQuery.data && threadsQuery.data.last_review_at !== null ? String(threadsCounts(threadsQuery.data.threads, threadsQuery.data.last_review_at).new) : null,
  };

  // Esc closes it, the same way as the desktop card (§13「カードの閉じ方」): dialogs and menus in front of it have the key first.
  useSidebarCardEscape(open, () => setOpen(false));
  // Opening puts the focus on the shown tab; closing, if it was in the list, gives it back to the diff.
  const rootRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    const before = wasOpen.current;
    wasOpen.current = open;
    if (open === before) return;
    if (open) {
      rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
      return;
    }
    const active = document.activeElement;
    if (active === null || active === document.body || rootRef.current?.contains(active)) {
      document.querySelector<HTMLElement>('[data-diff-scroll]')?.focus({ preventScroll: true });
    }
  }, [open]);

  // A new selection made while the list is open (a file, a declaration or a thread chosen) closes it.
  const nonce = useAppStore((s) => s.selection.nonce);
  const seenNonce = useRef(nonce);
  useEffect(() => {
    const before = seenNonce.current;
    seenNonce.current = nonce;
    if (open && before !== nonce) setOpen(false);
  }, [nonce, open, setOpen]);

  const tabs = (['files', ...(hasThreads ? (['threads'] as const) : [])] as const).map((id) => (
    <button
      key={id}
      type="button"
      role="tab"
      id={`narrow-list-tab-${id}`}
      aria-selected={shownTab === id}
      className={shownTab === id ? `${styles.tab} ${styles.tabActive}` : styles.tab}
      onClick={() => setTab(id)}
    >
      {t(`narrow.list.tab.${id}`)}
      {counts[id] !== null && <span className={styles.count}>{counts[id]}</span>}
    </button>
  ));

  return (
    <div ref={rootRef} className={open ? styles.root : `${styles.root} ${styles.hidden}`} data-narrow-list data-open={open} aria-label={t('narrow.list.label')} role="region">
      {!develop && canToggleMode && (
        <div className={styles.modeRow}>
          <HeaderModeToggle />
        </div>
      )}
      <div className={styles.head}>
        <div className={styles.tabs} role="tablist">
          {tabs}
        </div>
        {/* A plain button, not `CloseButton`: the shared icon buttons never change their size (§51), and this one is 44px (§92). */}
        <button type="button" className={styles.close} aria-label={t('narrow.list.close')} title={t('narrow.list.close')} onClick={() => setOpen(false)}>
          <CloseIcon size={14} />
        </button>
      </div>
      <div className={styles.body} role="tabpanel" aria-labelledby={`narrow-list-tab-${shownTab}`}>
        {develop ? (
          <DevelopScopeProvider value>
            <SidebarPanels sessionId={sessionId} narrowPanel="files" developContext={DEVELOP_FILES} />
          </DevelopScopeProvider>
        ) : (
          <SidebarPanels sessionId={sessionId} narrowPanel={shownTab} />
        )}
      </div>
    </div>
  );
}
