import { memo, useMemo, useState } from 'react';

import { useDeleteComment, useDeleteThreadComment, useSetThreadResolved, useThreadsBoundary } from '../../api/queries';
import type { DiffRow, RenderedMarkdown, Thread } from '../../api/types';
import { describePendingPosition, describeThreadPosition, pendingOf, quoteOf } from '../../lib/comments';
import { currentT, useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { failureMessage, failureText } from '../../lib/failureText';
import { relativeTime } from '../../lib/relativeTime';
import { isNewComment, isNewThread } from '../../lib/threadsPanel';
import { currentInComment, type CommentSearchMatch, type LineSearchMatches } from '../../lib/search';
import { suggestionContext, type SuggestionContext } from '../../lib/suggestedChange';
import { confirmAction } from '../../lib/tauri';
import { useTheme } from '../../lib/theme';
import type { UnifiedSideMark } from '../../lib/unified';
import { type CommentDraft, type CommentDraftOrigin, type PeekCardRef, sameCardRef, useAppStore } from '../../store';
import { useSearchContext } from '../Search/searchContextValue';
import { Avatar } from '../Avatar/Avatar';
import { Chevron } from '../Chevron/Chevron';
import { EditIcon } from '../Icons/EditIcon';
import { Markdown } from '../Markdown/Markdown';
import { TrashIcon } from '../Icons/TrashIcon';
import { CommentEditor } from './CommentEditor';
import { IconButton } from '../IconButton/IconButton';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Badge } from '../Badge/Badge';
import styles from './Comment.module.css';

const EMPTY_COMMENT_MATCHES: CommentSearchMatch[] = [];

/** Whether the open draft is one this card draws the editor of: started in the same list (`side`) and in the same card (or in none). */
function draftHere(draft: CommentDraft | null, side: CommentDraftOrigin, peekCard: PeekCardRef | undefined): boolean {
  return draft !== null && (draft.origin ?? 'diff') === side && sameCardRef(draft.card, peekCard);
}

/** The comment's `body_rendered` (server-rendered — M4 "Markdown" k1,
 * docs/design.md §19 "Markdown"), via the shared `<Markdown>` component.
 * `body` itself (raw Markdown) stays unused here — it's only for
 * `CommentEditor`'s textarea, when editing the viewer's own comment.
 *
 * docs/design.md §20 "検索" 段階 2a "b5": `matches` is this comment's own
 * search matches (`useSearchContext().commentMatchesFor(threadId,
 * commentId)`, gated on the bar being open the same way every other
 * highlight in this app is) — grouped by `segment` (`Markdown`'s own
 * `searchMatchesBySegment`) and resolved to "is this the current one" via
 * the STORE-read primitive `currentPacked` (`lib/search.ts`'s
 * `currentInComment`), not an object identity — same "primitive selector,
 * not a fresh array" perf rule `SplitDiff.tsx`'s `Row`/`RenderedDiff.tsx`'s
 * `RowItem` already follow for their own row highlighting. A FOLDED card
 * never mounts this at all (`ThreadCard`'s own `folded` branch renders only
 * the one-line summary), so a folded thread's matches are simply never
 * highlighted — "Folded summaries are not highlighted".
 */
function CommentBody({
  rendered,
  matches,
  currentPacked,
  suggestion,
}: {
  rendered: RenderedMarkdown;
  matches: CommentSearchMatch[];
  currentPacked: string | null;
  suggestion: SuggestionContext | undefined;
}) {
  const theme = useTheme();
  // n3 (2026-09-25 review): memoized on `[matches, currentPacked]` — both
  // `EMPTY_COMMENT_MATCHES`/`matchesByComment`'s own per-comment arrays and
  // `currentPacked` (a primitive) are STABLE across a re-render that doesn't
  // actually change either, so without this `bySegment` (and so every
  // `HtmlSegment`'s own `matches` prop) would get a fresh identity — and so
  // re-run its `useLayoutEffect` — on every unrelated re-render of this
  // card (e.g. another comment's own edit/delete state changing) instead of
  // only when this comment's own matches/current-ness genuinely did.
  const bySegment = useMemo(() => {
    if (matches.length === 0) return undefined;
    const map = new Map<number, LineSearchMatches>();
    for (const m of matches) {
      const arr = map.get(m.segment) ?? [];
      arr.push({ start: m.start, end: m.end, current: currentPacked === `${m.segment}\u0000${m.start}` });
      map.set(m.segment, arr);
    }
    return map;
  }, [matches, currentPacked]);
  return <Markdown rendered={rendered} theme={theme} searchMatchesBySegment={bySegment} suggestion={suggestion} />;
}

interface Props {
  sessionId: number;
  thread: Thread;
  /** Compared client-side against `SessionInfo.head_sha` by the caller
   * (`SplitDiff`/`FileDiffSection`), same convention stage 3b used for
   * `CommentsInfo.head_sha` — feeds `describeThreadPosition`'s position
   * label. */
  headMatches: boolean;
  /** Whether this card shows its one-line `.summary` instead of the full
   * `.comments` list — owned by the caller (`SplitDiff`/`FileDiffSection`),
   * not this component, because the SAME thread can be rendered from
   * either one depending on its current placement (see `store.ts`'s
   * `threadFolds` for why that ownership lives in the store rather than
   * here or in either caller's own local state). */
  folded: boolean;
  onToggleFold: () => void;
  /** Issue #229 (docs/design.md §2 "Unified 表示" "スレッドと「+」"): the
   * small `base`/`head` chip next to the position, for a card whose column
   * alone doesn't tell its side in the one-column layout (`lib/unified.ts`'s
   * `unifiedSideMarks`). Omitted — no chip — in Split and wherever the line
   * above already tells the side. */
  sideMark?: UnifiedSideMark;
  /** Issue #375 (docs/design.md §16 "Suggested changes"): the file's rows
   * (`FileDiff.rows`, or rendered mode's `diffRows`) a ```suggestion block's
   * original lines are read from. Pass a stable reference (the array
   * itself, not a copy) so this `memo`'d card isn't re-rendered for nothing. */
  rows: readonly DiffRow[];
  /** Issue #1019: which list draws this card. There is one `commentDraft`, and the same thread can
   * be drawn in the diff and in the Conversation panel, so a reply / edit editor shows only on
   * the side that started it (`CommentDraft.origin`). The Conversation panel passes
   * `'conversation'`; the diff and the Threads panel's cards are `'diff'` (the default). A
   * `'conversation'` card also ignores search matches: the diff's own card of the thread (the
   * Threads panel's card, for a thread whose path the diff lacks) carries the highlights and the
   * current match, and a second copy would double them. */
  side?: CommentDraftOrigin;
  /** Issue #1019: add "N replies" (comments after the first) to the folded summary; the
   * Conversation panel only. */
  showReplyCount?: boolean;
  /** The Develop screen's Conversations (docs/design.md §68): the thread is read-only there, as the server
   * refuses every thread write for a branch session. No Reply, Resolve / Unresolve, Edit or Delete. */
  readOnly?: boolean;
  /** A copy drawn inside this peek card (docs/design.md §10 "カードの行へのコメント"). The thread's own card in the diff (or the
   * Threads panel) carries the search highlights, so a copy draws none. The reply / edit editor shows only where the draft
   * was started: a copy's only for a draft with this card, a diff card's only for a draft with none (there is one
   * `commentDraft`, and a second editor would fight for the focus). A Reply / Edit pressed here starts its draft in this card. */
  peekCard?: PeekCardRef;
}

/**
 * One review thread (M4 段階 4b, docs/design.md §16 "スレッド") — replaces
 * stage 3's `CommentCard` for both inline and tail use. A thread's card
 * always has the same left margin (28px) for its fold chevron, absolutely
 * positioned so it stays in the same spot whether the card is showing its
 * one-line `.summary` (folded) or the full `.comments` list (expanded) —
 * see `Comment.module.css`'s own `.fold`/`.threadCard`.
 *
 * Resolving and deleting are self-contained here (this component calls
 * `useDeleteComment`/`useSetThreadResolved` itself, the same "no callback
 * props to coordinate" convention `CommentCard` already used) — only
 * folding (now, `folded`/`onToggleFold` props — see their own doc) and
 * replying/editing (the shared `commentDraft` mechanism, `store.ts`) come
 * from outside. Replying/editing render `CommentEditor` in place of the
 * foot's buttons (a reply) or of one comment's own header+body (an edit),
 * exactly the way the mock settled on (2026-09-21: "リンク案は不採用").
 *
 * `memo`'d — `thread`/`folded`/`onToggleFold` are the only props that
 * actually vary per card; the store selectors below are narrowed to just
 * the two primitives (`draftCommentId`/`draftReplyThreadId`) this component
 * reacts to, rather than the whole `commentDraft` object, so typing in one
 * thread's open editor doesn't re-render every OTHER mounted `ThreadCard`.
 */
export const ThreadCard = memo(function ThreadCard({
  sessionId,
  thread,
  headMatches,
  folded: foldedProp,
  onToggleFold,
  sideMark,
  rows,
  side = 'diff',
  showReplyCount = false,
  readOnly = false,
  peekCard,
}: Props) {
  const inPeek = peekCard !== undefined;
  // The error's own message (`''`: none), worded in `t` when drawn.
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<{ id: string; message: string } | null>(null);

  // Issue #375: what a ```suggestion block in any of this thread's comments
  // is drawn against — the same range for every block (docs/design.md §16
  // "Suggested changes"); `undefined` when no comment has one. `thread` is an
  // immutable query-cache object, so this only recomputes when the thread,
  // the file's rows or head match really change.
  const suggestion = useMemo(
    () => (thread.subject === 'line' ? suggestionContext(thread, rows, headMatches) : undefined),
    [thread, rows, headMatches],
  );

  // docs/design.md §20 "検索" 段階 2a "b5": `open` gated explicitly, same
  // "a disabled bar keeps answering off the last fetched diff" reasoning
  // `FileDiffSection.tsx`'s own `matchCount` doc explains.
  const search = useSearchContext();

  // Only the side that started the draft shows its editor (`side` above).
  const draftCommentId = useAppStore((s) => (draftHere(s.commentDraft, side, peekCard) ? s.commentDraft!.commentId : null));
  const draftReplyThreadId = useAppStore((s) => (draftHere(s.commentDraft, side, peekCard) ? s.commentDraft!.replyToThreadId : null));
  // The place that holds this thread's editor shows it open whatever the fold says: the folds are shared with the other
  // copy of the thread (card <-> diff), so a fold or a Resolve there must not hide the text being written here.
  const editingHere = draftReplyThreadId === thread.id || (draftCommentId !== null && thread.comments.some((c) => c.id === draftCommentId));
  const folded = foldedProp && !editingHere;
  const openCommentDraft = useAppStore((s) => s.openCommentDraft);
  const openReplyDraft = useAppStore((s) => s.openReplyDraft);
  const openFileCommentDraft = useAppStore((s) => s.openFileCommentDraft);
  const openFileReplyDraft = useAppStore((s) => s.openFileReplyDraft);
  // Not from outside (§94): the outward listener does not serve a comment's delete.
  const canDeleteComment = useCan('deleteComment');
  const deleteMutation = useDeleteComment(sessionId);
  const deletePublishedMutation = useDeleteThreadComment(sessionId);
  const resolveMutation = useSetThreadResolved(sessionId);

  // docs/design.md §20 "検索" 段階 2a "b5": every comment's own matches, up
  // front (a plain lookup per comment, not a hook — `search.commentMatchesFor`
  // is a stable-per-column function, not a subscription) — a Map, not a
  // per-comment `useAppStore` call, since hooks can't run inside this card's
  // OWN comment loop below (a variable count, depending on `thread.comments`).
  // `currentPacked` is the ONE subscription for the whole card: a packed
  // `${commentId}\u0000${segment}\u0000${start}` string (or `null`) — folding
  // every comment's own "is it current" check into a SINGLE primitive-valued
  // selector is what keeps this `memo`'d card from re-rendering just because
  // some OTHER thread's comment became current elsewhere in the session (the
  // same perf rule `Row`/`RowItem`'s own `currentInRow` already follows).
  const matchesByComment = new Map<string, CommentSearchMatch[]>();
  if (search.open && side === 'diff' && !inPeek) {
    for (const c of thread.comments) {
      const m = search.commentMatchesFor(thread.id, c.id);
      if (m.length > 0) matchesByComment.set(c.id, m);
    }
  }
  const currentPacked = useAppStore((s) => {
    for (const [commentId, matches] of matchesByComment) {
      const packed = currentInComment(matches, s.searchCurrent);
      if (packed !== null) return `${commentId}\u0000${packed}`;
    }
    return null;
  });

  // The New boundary, from the `useThreads` cache (no fetch of its own).
  const boundary = useThreadsBoundary(sessionId);
  const t = useT();

  // Defensive: the server always sends at least one comment per thread (the
  // opening one), but nothing here should crash if that ever doesn't hold.
  if (thread.comments.length === 0) return null;

  const opener = thread.comments[0];
  const hasPublished = thread.comments.some((c) => !c.pending);
  const position = describeThreadPosition(thread, headMatches, t);
  const outdatedMark =
    thread.subject === 'file' && thread.outdated ? <Badge look="outline" tone="changed">{t('common.outdated')}</Badge> : null;
  // The line an Edit/Reply on a line thread carries on `commentDraft` is
  // `thread.line ?? thread.original_line`. It is used for `ReviewDialog`'s
  // "unsaved comment" warning, the draft's own "same target" dedup, and
  // `useAddReply`'s Comments-tab switch after a reply — but never for
  // re-placing the thread (that stays wherever `placeThreads` put it), and
  // not for the tab switch when the thread isn't placed on its line
  // (outdated, no line, other head), where it may be another card's line.
  // A file thread (Issue #801) has none: its drafts are `subject: 'file'`.
  // Edit / Reply on this thread: a line draft carries the thread's anchor, a file draft only the path.
  const openEdit = (opts: { commentId: string; editThreadId?: string; text: string }) =>
    thread.subject === 'file'
      ? openFileCommentDraft(thread.path, { ...opts, origin: side })
      : openCommentDraft(thread.path, thread.side, thread.line ?? thread.original_line, { ...opts, origin: side, card: peekCard });
  const openReply = () =>
    thread.subject === 'file'
      ? openFileReplyDraft(thread.id, thread.path, side)
      : openReplyDraft(thread.id, thread.path, thread.side, thread.line ?? thread.original_line, side, peekCard);
  // Whether a reply editor is open on this thread. Card placement (inline row or
  // a tail block) doesn't matter: every card offers the same actions
  // (docs/design.md §16 "スレッド", #823), and an open editor keeps rendering
  // even if the thread later lands in a tail block.
  const replying = draftReplyThreadId === thread.id;

  function toggleResolve() {
    setResolveError(null);
    resolveMutation.mutate(
      { threadId: thread.id, resolved: !thread.resolved },
      { onError: (err) => setResolveError(failureMessage(err)) },
    );
  }

  function deleteComment(commentId: string) {
    setDeleteError(null);
    deleteMutation.mutate(commentId, {
      onError: (err) =>
        setDeleteError({ id: commentId, message: failureMessage(err) }),
    });
  }

  // One of the viewer's own PUBLISHED comments (docs/design.md §16
  // "スレッド"): unlike a pending one this is already visible to everyone
  // and can't be brought back, so — like deleting a session — a plain
  // `confirmAction()` stands between the click and the request. The server
  // re-checks `mine` before deleting.
  async function deletePublishedComment(commentId: string) {
    if (!(await confirmAction(currentT()('common.confirmDeletePublished')))) return;
    setDeleteError(null);
    deletePublishedMutation.mutate(
      { threadId: thread.id, commentId },
      {
        onError: (err) =>
          setDeleteError({ id: commentId, message: failureMessage(err) }),
      },
    );
  }

  return (
    <div className={`${styles.card} ${styles.threadCard}`} data-thread-id={thread.id}>
      <button
        type="button"
        className={styles.fold}
        // While its editor is open here the thread stays open: a press must not leave a fold in the store that closes it
        // the moment the draft is sent.
        onClick={editingHere ? undefined : onToggleFold}
        aria-label={folded ? t('diff.thread.expand') : t('diff.thread.collapse')}
        title={folded ? t('diff.expand') : t('diff.collapse')}
      >
        <Chevron open={!folded} size={12} />
      </button>

      {folded ? (
        <div className={styles.summary}>
          {thread.resolved && <span className={styles.resolvedBy}>{t('diff.thread.resolvedBy', { name: thread.resolved_by ?? '' })}</span>}
          <span className={styles.quote}>
            {thread.resolved ? '· ' : ''}
            {opener.author.login}: {quoteOf(opener.body)}
          </span>
          {opener.pending && <Badge look="outline" tone="changed">{t('common.pending')}</Badge>}
          {isNewThread(thread, boundary) && <Badge look="outline" tone="accent">{t('common.new')}</Badge>}
          {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
          <span className={styles.pos}>{position}</span>
          {outdatedMark}
          {showReplyCount && thread.comments.length > 1 && (
            <span className={styles.replyCount}>{thread.comments.length === 2 ? t('diff.thread.replyCountOne') : t('diff.thread.replyCount', { n: thread.comments.length - 1 })}</span>
          )}
          {!readOnly && thread.resolved && thread.can_resolve && (
            <Button tone="muted" size="sm" onClick={toggleResolve} disabled={resolveMutation.isPending}>
              {t('diff.thread.unresolve')}
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className={styles.comments}>
            {thread.comments.map((comment, i) => {
              if (!readOnly && draftCommentId === comment.id) {
                const pending = pendingOf([thread]).find((p) => p.id === comment.id);
                return (
                  <div className={styles.comment} key={comment.id}>
                    <CommentEditor
                      sessionId={sessionId}
                      position={pending ? describePendingPosition(pending, headMatches, t) : position}
                      bare
                      rows={rows}
                      threadPosition={thread.subject === 'line' ? thread : undefined}
                      headMatches={headMatches}
                    />
                  </div>
                );
              }
              return (
                <div className={styles.comment} key={comment.id} data-comment-id={comment.id}>
                  <div className={styles.threadChead}>
                    <span className={styles.author}>
                      <Avatar author={comment.author} />
                      {comment.author.login}
                      {comment.author.bot && <Badge look="outline" tone="faint">{t('common.bot')}</Badge>}
                      <span className={styles.when}>· {relativeTime(comment.created_at, t)}</span>
                    </span>
                    {comment.pending && <Badge look="outline" tone="changed">{t('common.pending')}</Badge>}
                    {isNewComment(comment, boundary) && <Badge look="outline" tone="accent">{t('common.new')}</Badge>}
                    {i === 0 && thread.resolved && (
                      <span className={styles.resolvedBy}>{t('diff.thread.resolvedBy', { name: thread.resolved_by ?? '' })}</span>
                    )}
                    {i === 0 && sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
                    {i === 0 && <span className={styles.pos}>{position}</span>}
                    {i === 0 && outdatedMark}
                    {!readOnly && comment.pending && (
                      <span className={styles.cact}>
                        <IconButton
                          size={20}
                          onClick={() => openEdit({ commentId: comment.id, text: comment.body })}
                          label={t('common.edit')}
                        >
                          <EditIcon />
                        </IconButton>
                        {canDeleteComment && (
                          <IconButton
                            size={20}
                            tone="danger"
                            onClick={() => deleteComment(comment.id)}
                            disabled={deleteMutation.isPending}
                            label={t('common.delete')}
                          >
                            <TrashIcon />
                          </IconButton>
                        )}
                      </span>
                    )}
                    {!readOnly && !comment.pending && comment.mine && (
                      <span className={styles.cact}>
                        <IconButton
                          size={20}
                          onClick={() => openEdit({ commentId: comment.id, editThreadId: thread.id, text: comment.body })}
                          label={t('common.edit')}
                        >
                          <EditIcon />
                        </IconButton>
                        {canDeleteComment && (
                          <IconButton
                            size={20}
                            tone="danger"
                            onClick={() => deletePublishedComment(comment.id)}
                            disabled={deletePublishedMutation.isPending}
                            label={t('common.delete')}
                            title={t('diff.thread.deletePublished')}
                          >
                            <TrashIcon />
                          </IconButton>
                        )}
                      </span>
                    )}
                  </div>
                  <CommentBody
                    suggestion={suggestion}
                    rendered={comment.body_rendered}
                    matches={matchesByComment.get(comment.id) ?? EMPTY_COMMENT_MATCHES}
                    currentPacked={
                      currentPacked && currentPacked.startsWith(`${comment.id}\u0000`)
                        ? currentPacked.slice(comment.id.length + 1)
                        : null
                    }
                  />
                  {deleteError?.id === comment.id && (
                    <div className={`${styles.eline} ${styles.elineDanger}`}>
                      {failureText(t, deleteError.message, 'diff.thread.deleteFailed', 'diff.thread.deleteFailedPlain')}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* The foot shows whenever a reply is open, or the thread has at least
              one published comment (a thread made only of the viewer's own
              still-pending comments has no foot: no Resolve for a pending
              thread, no replying to yourself). Same on inline and tail cards. */}
          {!readOnly && (replying || hasPublished) && (
            <div className={styles.tfoot}>
              {replying ? (
                <CommentEditor sessionId={sessionId} bare rows={rows} threadPosition={thread.subject === 'line' ? thread : undefined} headMatches={headMatches} />
              ) : (
                <ButtonRow className={styles.tfootButtons}>
                  {thread.can_resolve && (
                    <Button tone="muted" size="sm" onClick={toggleResolve} disabled={resolveMutation.isPending}>
                      {thread.resolved ? t('diff.thread.unresolve') : t('diff.thread.resolve')}
                    </Button>
                  )}
                  <Button variant="primary" size="sm" onClick={openReply}>
                    {t('common.reply')}
                  </Button>
                </ButtonRow>
              )}
            </div>
          )}
          {resolveError !== null && (
            <div className={`${styles.eline} ${styles.elineDanger}`}>
              {failureText(t, resolveError, 'diff.thread.updateFailed', 'diff.thread.updateFailedPlain')}
            </div>
          )}
        </>
      )}
    </div>
  );
});
