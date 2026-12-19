// Go to one review thread from a list outside the diff (the Threads panel's item; the `t` /
// `Shift+T` keys, Issue #807, docs/design.md §16 "Threads 区画と New の印" "ジャンプ"): make the
// thread visible first, then land on it the way a search landing on a comment does (the
// `{ kind: 'thread' }` anchor). A search never opens what is folded (§20 "範囲"), so this does it
// before the landing: the thread's fold, the tail / Outdated block it sits in, `c` (hideComments),
// and the folded declaration (`unfold: true`). In Rendered (Markdown) an inline thread only goes to its line
// (`useJumpToRow`; opening the popover is #800's); a tail / Outdated one lands like in raw. A file-level
// thread (#801) lands on the "File comments" section by the anchor, in raw and Rendered alike.
// A thread on a path missing from the diff (Issue #818) has nowhere to land: the Threads panel
// opens its card under the item and asks the panel to focus that item (`threadItemFocus`).

import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { fileDiffQueryOptions, sessionFilesQueryOptions, useSession, useThreads } from '../api/queries';
import type { Thread } from '../api/types';
import { selectIsNarrow, selectRendered, useAppStore } from '../store';
import { isPublishedOutdated, placeThreads } from './comments';
import { isConversationPanelVisible } from './conversation';
import { unitAtRow } from './decls';
import { isMarkdownPath } from './paths';
import { defaultThreadsFilter, isThreadOffDiff, jumpTargetComment, matchesThreadsFilter, threadLine } from './threadsPanel';
import { useJumpTo } from './useJumpTo';
import { useJumpToRow } from './useJumpToRow';

/** `jump(thread, boundary)`; resolves once the selection is made. `boundary` is
 * `ThreadsInfo.last_review_at` (the landing comment is the first New one). */
export function useJumpToThread(sessionId: number | undefined): (thread: Thread, boundary: string | null) => Promise<void> {
  const qc = useQueryClient();
  const selectDecl = useAppStore((s) => s.selectDecl);
  const { reveal } = useJumpTo(sessionId);
  const jumpToRow = useJumpToRow(sessionId);
  const session = useSession(sessionId).data;
  const sessionHead = session?.head_sha;
  // Only a pull request session has threads (`local_branch` answers 404).
  const isPullRequest = session !== undefined && isConversationPanelVisible(session.kind);
  const threadsHead = useThreads(sessionId, isPullRequest).data?.head_sha;
  // The same test the diff's cards use to place a thread inline (`FileDiffSection`).
  const headMatches = threadsHead !== undefined && sessionHead !== undefined ? threadsHead === sessionHead : true;
  return useCallback(
    async (thread, boundary) => {
      if (sessionId === undefined) return;
      const store = useAppStore.getState();
      store.setLastThreadId(thread.id);
      // The files may not have loaded yet (a key pressed right after opening the session).
      let filePaths: Set<string> | null = null;
      try {
        filePaths = new Set((await qc.ensureQueryData(sessionFilesQueryOptions(sessionId))).map((f) => f.path));
      } catch {
        // No file list: nothing is known to be missing, so go to the diff as before.
      }
      if (isThreadOffDiff(thread, filePaths)) {
        // Show the item itself: the left sidebar on the Threads panel (switching away from the open
        // one, §13「レールと 1 区画ずつの表示」), a filter that does not hide it.
        // The narrow screen has no sidebar: the list's Threads tab is opened, and the saved panel stays (docs/design.md §92).
        if (selectIsNarrow(store)) {
          store.setNarrowListTab('threads');
          store.setNarrowListOpen(true);
        } else {
          store.openSidebarPanel('threads');
        }
        if (!matchesThreadsFilter(thread, store.threadsFilter ?? defaultThreadsFilter(boundary), boundary)) {
          store.setThreadsFilter('new');
        }
        store.setThreadFolded(thread.id, false);
        store.setThreadPanelOpen(thread.id, true);
        store.requestThreadItemFocus(thread.id);
        return;
      }
      // Folded, hidden or collapsed: the reader asked to see it.
      store.setThreadFolded(thread.id, false);
      if (store.hideComments) store.setHideComments(false);
      const commentId = jumpTargetComment(thread, boundary)?.id;
      const anchor = commentId ? ({ kind: 'thread', threadId: thread.id, commentId } as const) : null;
      if (thread.subject === 'file') {
        // A file-level thread (Issue #801) sits in the "File comments" section under the file's
        // header: no row, no tail / Outdated block, so nothing to place. Rendered shows the section
        // too, so it lands on the anchor there as well.
        reveal(thread.path, null);
        selectDecl(thread.path, null, { unfold: true, anchor, flash: true });
        return;
      }
      let decl: string | null = null;
      let inline = false;
      let tooLarge = false;
      try {
        const diff = await qc.fetchQuery(fileDiffQueryOptions(sessionId, thread.path));
        tooLarge = diff.too_large;
        const placed = placeThreads([thread], diff.rows, headMatches);
        if (placed.outdated.length > 0) {
          store.setOutdatedOpen(thread.path, true);
        } else if (placed.tail.length > 0) {
          store.setTailFolded(thread.path, false);
        } else {
          inline = true;
          const [rowIndex] = [...placed.inline.keys()];
          if (rowIndex !== undefined && diff.decls) decl = unitAtRow(diff.decls, rowIndex)?.key ?? null;
        }
      } catch {
        // No diff to place against: open the block it would sit in, if it is a published outdated one.
        if (isPublishedOutdated(thread)) store.setOutdatedOpen(thread.path, true);
      }
      // Rendered shows an inline thread by its line; one in the tail / Outdated block lands on that
      // block like in raw (same test as `FileDiffSection`'s `inRenderedMode`).
      if (inline && isMarkdownPath(thread.path) && selectRendered(useAppStore.getState()) && !tooLarge) {
        await jumpToRow(thread.path, thread.side, threadLine(thread));
        return;
      }
      reveal(thread.path, decl);
      selectDecl(thread.path, decl, { unfold: true, anchor, flash: true });
    },
    [qc, sessionId, headMatches, reveal, selectDecl, jumpToRow],
  );
}
