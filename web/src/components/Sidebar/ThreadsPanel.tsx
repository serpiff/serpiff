// The sidebar's Threads panel body (Issue #807, docs/design.md §16 "Threads 区画と New の印" and
// §13 "サイドバー"): the PR's review threads in the diff's file order then line order, filtered
// by New / Unresolved / All, with a mark for the New replies since the viewer's last submitted
// review. The header (the New count) lives in `SidebarPanels.tsx`; this is what's underneath it.
// An item makes its thread visible and goes there (`useJumpToThread`). The data is the diff's
// own `useThreads` cache: this panel never fetches or polls (§16 "他人のコメントの自動取得").
// A thread on a path missing from the diff has nowhere to go, so its item opens the `ThreadCard`
// right under it instead (`threadsPanelOpen`; Issue #818, §16 "ジャンプ"), like `QuestionsPanel`'s
// older threads.

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';

import { useFiles, useSession, useThreads } from '../../api/queries';
import type { DiffRow, Thread } from '../../api/types';
import { buildFileTree, flattenFiles } from '../../lib/fileTree';
import {
  defaultThreadsFilter,
  filterThreads,
  isThreadOffDiff,
  newCommentCount,
  sortThreads,
  threadItemLabel,
  threadItemPreview,
  threadHasEditor,
  threadItemTitle,
  threadsCounts,
  threadsEmptyText,
  THREAD_ITEM_ATTR,
  type ThreadsFilter,
} from '../../lib/threadsPanel';
import { registerThreadsPanelCard } from '../../lib/threadsPanelCards';
import { useJumpToThread } from '../../lib/useJumpToThread';
import { useT, type T } from '../../i18n';
import { diffDraftOf, useAppStore } from '../../store';
import { ThreadCard } from '../DiffView/ThreadCard';
import { EmptyMark } from './EmptyMark';
import { Badge } from '../Badge/Badge';
import styles from './ThreadsPanel.module.css';

interface Props {
  sessionId: number;
  /** Whether the panel is the one shown (`SidebarPanels` keeps every panel mounted and hides the others). A hidden panel draws no
   * off-diff card at all: an editor nobody can see would spend the focus of a press and hold a draft out of sight (`lib/threadsPanelCards.ts`). */
  active?: boolean;
}

/** An off-diff thread's open card: says it is on screen for as long as it is mounted (it is mounted only while the panel is shown). */
function PanelCard({ threadId, children }: { threadId: string; children: React.ReactNode }) {
  useLayoutEffect(() => registerThreadsPanelCard(threadId), [threadId]);
  return <div className={styles.card} id={`threads-card-${threadId}`}>{children}</div>;
}

/** A thread the diff does not have has no lines for a suggestion's original text. */
const NO_ROWS: readonly DiffRow[] = [];

function ItemMarks({ thread, boundary, offDiff, t }: { thread: Thread; boundary: string | null; offDiff: boolean; t: T }) {
  const news = newCommentCount(thread, boundary);
  const pending = thread.comments.some((c) => c.pending);
  return (
    <>
      {thread.subject === 'file' && <Badge look="outline" tone="faint">{t('common.file')}</Badge>}
      {news > 0 && <Badge look="outline" tone="accent">{t('sidebar.threads.newCount', { n: news })}</Badge>}
      {thread.resolved && <Badge look="outline" tone="faint">{t('sidebar.threads.resolved')}</Badge>}
      {offDiff && <Badge look="outline" tone="faint">{t('sidebar.threads.notInDiff')}</Badge>}
      {thread.outdated && <Badge look="outline" tone="faint">{t('common.outdated')}</Badge>}
      {pending && <Badge look="outline" tone="changed">{t('common.pending')}</Badge>}
    </>
  );
}

export function ThreadsPanel({ sessionId, active = true }: Props) {
  const tr = useT();
  const query = useThreads(sessionId, true);
  const filesQuery = useFiles(sessionId);
  const jumpToThread = useJumpToThread(sessionId);
  const chosen = useAppStore((s) => s.threadsFilter);
  const setFilter = useAppStore((s) => s.setThreadsFilter);

  const open = useAppStore((s) => s.threadsPanelOpen);
  const threadFolds = useAppStore((s) => s.threadFolds);
  // Only what `threadHasEditor` reads, so typing in an editor does not re-render the panel.
  const draftCommentId = useAppStore((s) => diffDraftOf(s.commentDraft)?.commentId ?? null);
  const draftReplyThreadId = useAppStore((s) => diffDraftOf(s.commentDraft)?.replyToThreadId ?? null);
  const draft = useMemo(
    () => (draftCommentId === null && draftReplyThreadId === null ? null : { commentId: draftCommentId, replyToThreadId: draftReplyThreadId }),
    [draftCommentId, draftReplyThreadId],
  );
  const focusRequest = useAppStore((s) => s.threadItemFocus);

  const rootRef = useRef<HTMLDivElement>(null);
  const data = query.data;
  const boundary = data?.last_review_at ?? null;
  // The same test `useJumpToThread` and the diff's cards use.
  const sessionHead = useSession(sessionId).data?.head_sha;
  const headMatches = data?.head_sha !== undefined && sessionHead !== undefined ? data.head_sha === sessionHead : true;
  const filter: ThreadsFilter = chosen ?? defaultThreadsFilter(boundary);
  const paths = useMemo(() => flattenFiles(buildFileTree(filesQuery.data ?? [])).map((f) => f.path), [filesQuery.data]);
  // `null` until the files load: nothing is known to be missing then.
  const filePaths = useMemo(() => (filesQuery.data ? new Set(filesQuery.data.map((f) => f.path)) : null), [filesQuery.data]);
  const sorted = useMemo(() => (data ? sortThreads(data.threads, paths) : []), [data, paths]);
  const counts = useMemo(() => threadsCounts(sorted, boundary), [sorted, boundary]);
  // A card with an editor open stays even when the filter no longer lists it, so the draft is not lost.
  const shown = useMemo(() => {
    const listed = new Set(filterThreads(sorted, filter, boundary).map((t) => t.id));
    return sorted.filter(
      (t) => listed.has(t.id) || (isThreadOffDiff(t, filePaths) && open.has(t.id) && threadHasEditor(t, draft)),
    );
  }, [sorted, filter, boundary, filePaths, open, draft]);

  // The `t` / `Shift+T` keys ask for the item to be shown: scroll to its row (the open card
  // included) and focus the button, once this render has put it on screen (the panel may only
  // just have been opened). The request is consumed in the store, so a panel mounted again later
  // (back from Commits) does not redo it; one whose item is not there once the data is in is dropped.
  const loaded = !query.isPending && !filesQuery.isPending;
  useEffect(() => {
    if (!focusRequest || !loaded) return;
    const button = rootRef.current?.querySelector<HTMLElement>(`[${THREAD_ITEM_ATTR}="${CSS.escape(focusRequest.threadId)}"]`);
    if (button) {
      (button.closest('li') ?? button).scrollIntoView({ block: 'nearest' });
      button.focus();
    }
    useAppStore.getState().consumeThreadItemFocus(focusRequest.nonce);
  }, [focusRequest, shown, loaded]);

  if (query.isPending) return <div className={styles.status0}>{tr('common.loading')}</div>;
  // Only with no list to show does a failure replace the panel; a failed re-read (a poll, say) keeps the last list under one line.
  if (!data) return <div className={styles.status0}>{query.error?.message ?? tr('sidebar.threads.loadFailed')}</div>;

  function choose(t: Thread) {
    const store = useAppStore.getState();
    store.setLastThreadId(t.id);
    // A card with an editor open stays: closing it would hide the draft (like the diff's forced card).
    if (store.threadsPanelOpen.has(t.id) && !threadHasEditor(t, diffDraftOf(store.commentDraft))) {
      store.setThreadPanelOpen(t.id, false);
      return;
    }
    store.setThreadFolded(t.id, false);
    store.setThreadPanelOpen(t.id, true);
  }

  const buttons: { id: ThreadsFilter; label: string; count: number }[] = [
    { id: 'new', label: tr('sidebar.threads.filter.new'), count: counts.new },
    { id: 'unresolved', label: tr('sidebar.threads.filter.unresolved'), count: counts.unresolved },
    { id: 'all', label: tr('sidebar.threads.filter.all'), count: counts.all },
  ];

  return (
    // `data-reveal-scroll`: the scroll element a reply's editor is brought into view in on the narrow screen's list (`lib/narrowKeyboard.ts`).
    <div className={styles.root} ref={rootRef} data-reveal-scroll>
      {query.isError && <div className={styles.lineError}>{tr('sidebar.threads.refreshFailed', { message: query.error.message })}</div>}
      <div className={styles.filters} role="group" aria-label={tr('sidebar.threads.filterLabel')}>
        {buttons.map((b) => (
          <button
            key={b.id}
            type="button"
            className={filter === b.id ? `${styles.filter} ${styles.filterOn}` : styles.filter}
            aria-pressed={filter === b.id}
            onClick={() => setFilter(b.id)}
          >
            {tr('sidebar.threads.filterButton', { label: b.label, n: b.count })}
          </button>
        ))}
      </div>
      {shown.length > 0 ? (
        <ul className={styles.list}>
          {shown.map((t) => {
            const preview = threadItemPreview(t, boundary, tr);
            const offDiff = isThreadOffDiff(t, filePaths);
            const isOpen = offDiff && open.has(t.id) && active;
            const folded = threadFolds.get(t.id) ?? t.resolved;
            return (
              <li key={t.id} className={styles.row}>
                <button
                  type="button"
                  className={styles.item}
                  title={threadItemTitle(t, offDiff, tr)}
                  aria-expanded={offDiff ? isOpen : undefined}
                  aria-controls={isOpen ? `threads-card-${t.id}` : undefined}
                  {...{ [THREAD_ITEM_ATTR]: t.id }}
                  onClick={() => (offDiff ? choose(t) : void jumpToThread(t, boundary))}
                >
                  <span className={styles.line1}>
                    <span className={styles.label}>{threadItemLabel(t)}</span>
                    <span className={styles.marks}>
                      <ItemMarks thread={t} boundary={boundary} offDiff={offDiff} t={tr} />
                    </span>
                  </span>
                  <span className={styles.line2}>
                    <span className={styles.preview}>{preview.text}</span>
                    <span className={styles.time}>{preview.time}</span>
                  </span>
                </button>
                {isOpen && (
                  <PanelCard threadId={t.id}>
                    <ThreadCard
                      sessionId={sessionId}
                      thread={t}
                      headMatches={headMatches}
                      folded={folded}
                      onToggleFold={() => useAppStore.getState().setThreadFolded(t.id, !folded)}
                      rows={NO_ROWS}
                    />
                  </PanelCard>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyMark text={threadsEmptyText(filter, boundary, tr)} />
      )}
    </div>
  );
}
