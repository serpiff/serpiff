// The Conversation panel's pop-out dialog (M4 段階 5 追補, #41, docs/
// design.md §16 "Conversation" "ポップアウト") — the sidebar panel's own
// pop-out button (`SidebarPanels.tsx`) opens this to read/post to the
// conversation at a larger size, over the diff area specifically (not the
// sidebar, not the whole window — `App.tsx` mounts this INSIDE `.diffArea`
// (in its always-present `.popoutHost`, docs/design.md §48「ポップアウトを
// 閉じる速さ」), which has `position: relative` for exactly this). Content
// is `<ConversationPanel>` itself, unchanged — see that component's own doc
// for why sharing it (not a second copy) is what keeps the composer's
// draft from diverging between the sidebar and this dialog.
//
// NOT truly modal — the sidebar (Files/Calls, the rest of this same
// Conversation panel's header) stays fully usable while this is open (when it is docked beside the
// diff; as a card over the diff it is covered and dimmed, docs/design.md §48「ポップアウトと
// サイドバーのカード」), so
// `role="dialog"` carries no `aria-modal` (a screen reader must not treat
// everything else on the page as unreachable, because it isn't). What
// IS blocked off is just the one thing genuinely hidden underneath this
// dialog's own backdrop — the diff pane — which `App.tsx` handles by
// passing `covered` to `<DiffView>` for as long as this stays open (`data-covered`
// and `aria-hidden`, not `inert`: docs/design.md §48「覆われた側に `inert` を使わない」), with
// `useCoveredFocusGuard` keeping Tab and focus out of its now-covered controls
// without pretending the whole app is modal.

import { useEffect, useRef } from 'react';

import { useConversation, useSession, useThreads } from '../../api/queries';
import { useT } from '../../i18n';
import { useDevelopScope } from '../../lib/developScope';
import { conversationEntries, isCommentEditorTarget, isConversationDialogVisible, isConversationPanelVisible } from '../../lib/conversation';
import { useFocusReturn } from '../../lib/focusReturn';
import { isModalDialogOpen } from '../../lib/searchBar';
import { POPOUT_ATTR } from '../../lib/useCoveredFocusGuard';
import { isTerminalTarget } from '../../lib/typingTarget';
import { isFrontDialogOpen, useAppStore } from '../../store';
import { isEmojiCompletionOpen } from '../EmojiCompletion/isEmojiCompletionOpen';
import { CloseButton } from '../IconButton/CloseButton';
import { ConversationPanel } from './ConversationPanel';
import styles from './ConversationDialog.module.css';

const TITLE_ID = 'conversation-dialog-title';

interface Props {
  sessionId: number;
}

/**
 * Same mount/focus/Escape shape as `HelpOverlay` (its own doc has the
 * fuller reasoning) — `App.tsx` renders this unconditionally whenever a
 * session is selected, and it renders `null` itself while closed.
 * `isConversationDialogVisible` (not just the store's own
 * `conversationDialogOpen`) is what actually decides that: a session that
 * stops being a PR (most commonly, a session switch — `setSelectedSessionId`
 * already resets `conversationDialogOpen` to `false` on every one, but this
 * is the second line of defense docs/design.md §16 "Conversation"
 * describes) must never leave a stale dialog open over a `local_branch`
 * session's diff.
 */
export function ConversationDialog({ sessionId }: Props) {
  const t = useT();
  const open = useAppStore((s) => s.conversationDialogOpen);
  const setOpen = useAppStore((s) => s.setConversationDialogOpen);

  const sessionQuery = useSession(sessionId);
  // The Develop screen mounts this for a session that has a pull request, a branch session's included (docs/design.md §68).
  const develop = useDevelopScope();
  const isPullRequest = develop || (sessionQuery.data !== undefined && isConversationPanelVisible(sessionQuery.data.kind));
  const visible = isConversationDialogVisible(open, isPullRequest);

  // Same query `SidebarPanels.tsx`'s own header count reads — TanStack
  // Query dedupes the identical key into one shared subscription, so this
  // costs nothing extra over what `ConversationPanel` itself (mounted
  // below, once this is open) already fetches.
  const conversationQuery = useConversation(sessionId, visible);
  const threadsQuery = useThreads(sessionId, visible);
  const count = conversationEntries(conversationQuery.data?.items ?? [], threadsQuery.data?.threads).length;

  const dialogRef = useRef<HTMLDivElement>(null);

  // Focus the dialog itself on open (not the composer's textarea — see
  // this component's own doc: this is a `HelpOverlay`-shaped modal, not a
  // `ReviewDialog`-shaped editor-first one). On close `useFocusReturn` hands
  // focus back to the pop-out button that opened this (it focuses itself on
  // click, `SidebarPanels.tsx`), but only if focus fell to <body>: focus the
  // user moved outside the dialog (terminal, an input) is left alone.
  const remember = useFocusReturn(visible, dialogRef);
  useEffect(() => {
    if (!visible) return;
    remember();
    dialogRef.current?.focus();
  }, [visible, remember]);

  useEffect(() => {
    if (!visible) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (isFrontDialogOpen()) return; // a front-most dialog (see selectFrontDialogOpen) is open
      // An aria-modal dialog the store does not list (Request reviewers, ...) is above this pane and takes
      // this Esc, and an Esc during IME composition, which that dialog lets through, is not this pane's
      // either: docs/design.md §48 「ポップアウトの Escape」.
      if (isModalDialogOpen()) return;
      if (e.key !== 'Escape') return;
      // The emoji candidates take this Esc (they close, the dialog stays; docs/design.md §19).
      if (isEmojiCompletionOpen(e.target)) return;
      // A thread's reply / edit editor takes its own Esc (it closes the draft, the dialog stays).
      if (isCommentEditorTarget(e.target)) return;
      // The terminal panel is not under this dialog (it covers the diff area
      // only) and Esc is the shell's key there.
      if (isTerminalTarget(e.target)) return;
      // Capture phase + stopImmediatePropagation, same reasoning as
      // `HelpOverlay`'s own Escape handler — keeps this from also closing
      // (or being closed alongside) some other Escape-handled overlay on
      // the same keypress.
      e.stopImmediatePropagation();
      e.preventDefault();
      setOpen(false);
    }
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [visible, setOpen]);

  if (!visible) return null;

  return (
    <div className={styles.backdrop} onClick={() => setOpen(false)}>
      <div
        className={styles.dialog}
        role="dialog"
        {...{ [POPOUT_ATTR]: '' }}
        aria-labelledby={TITLE_ID}
        tabIndex={-1}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <h2 id={TITLE_ID} className={styles.title}>
            {t('sidebar.conversation.title')}
          </h2>
          <span className={styles.count}>{count}</span>
          <span className={styles.spacer} />
          <CloseButton onClick={() => setOpen(false)} title={t('common.withKey', { label: t('common.close'), key: 'Esc' })} />
        </div>
        <div className={styles.body}>
          {/* key={sessionId}: see SidebarPanels.tsx's own copy of this comment. */}
          <ConversationPanel key={sessionId} sessionId={sessionId} />
        </div>
      </div>
    </div>
  );
}
