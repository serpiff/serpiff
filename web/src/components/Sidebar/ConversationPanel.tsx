// The sidebar's third panel (M4 段階 5, #41, docs/design.md §16
// "Conversation" and §13 "サイドバー"): the PR's own description, its
// reviews/issue-comments timeline (read-only), and a small composer fixed
// below both, docs/design.md §16 "Conversation" "投稿欄". Mounted only
// while `SidebarPanels.tsx` has decided this is a `pull_request` session
// (`lib/conversation.ts`'s `isConversationPanelVisible`) — never for
// `local_branch`. Also reused verbatim (M4 段階 5 追補) as
// `ConversationDialog`'s own content — see this file's own bottom export
// doc for why sharing this one component, rather than each maintaining
// its own copy, is what keeps a single composer draft in sync between the
// sidebar and the dialog.

import { useIsMutating, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  useAddConversationComment,
  useConversation,
  useDeleteConversationComment,
  useFiles,
  useSession,
  useThreads,
  useUpdateConversationItem,
} from '../../api/queries';
import type { ConversationItem, ConversationReviewState, DiffRow, Thread } from '../../api/types';
import { useDevelopScope } from '../../lib/developScope';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { isMac } from '../../lib/platform';
import {
  canSubmitConversationComment,
  conversationDeleteErrorMessage,
  conversationEditErrorMessage,
  conversationEntries,
  conversationPostErrorMessage,
  conversationThreadLabel,
  conversationReviewStateLabel,
  conversationReviewStateTone,
  type ConversationReviewTone,
  defaultConversationThreadFolded,
  hasConversationItem,
  isConversationSubmitKeydown,
  isEmptyConversationBody,
} from '../../lib/conversation';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { relativeTime } from '../../lib/relativeTime';
import { draftLostHint } from '../../lib/draftHints';
import { draftPositionLabel, filePositionLabel } from '../../lib/comments';
import { lostDraftKind } from '../../lib/lostDraft';
import { isThreadOffDiff, threadItemTitle } from '../../lib/threadsPanel';
import { useJumpToThread } from '../../lib/useJumpToThread';
import { confirmAction } from '../../lib/tauri';
import { useTheme, type Theme } from '../../lib/theme';
import { conversationDeleteKey, useAppStore } from '../../store';
import { Avatar } from '../Avatar/Avatar';
import { CommentEditor } from '../DiffView/CommentEditor';
import { ThreadCard } from '../DiffView/ThreadCard';
import { useEmojiCompletion } from '../EmojiCompletion/useEmojiCompletion';
import { EditIcon } from '../Icons/EditIcon';
import { ReviewApprovedIcon } from '../Icons/ReviewApprovedIcon';
import { ReviewChangesRequestedIcon } from '../Icons/ReviewChangesRequestedIcon';
import { ReviewCommentedIcon } from '../Icons/ReviewCommentedIcon';
import { TrashIcon } from '../Icons/TrashIcon';
import { Markdown } from '../Markdown/Markdown';
import { IconButton } from '../IconButton/IconButton';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextArea } from '../Field/TextArea';
import { Badge } from '../Badge/Badge';
import styles from './ConversationPanel.module.css';

interface Props {
  sessionId: number;
}

/** The review card's state icon (docs/design.md §16 "Conversation" "区画"): the same ringed
 * glyphs as the header's and the session list's review-state mark; Dismissed uses the speech
 * bubble. Decorative (`aria-hidden`) — the state word sits right beside it. */
function ReviewStateGlyph({ state }: { state: ConversationReviewState }) {
  switch (state) {
    case 'approved':
      return <ReviewApprovedIcon size={13} />;
    case 'changes_requested':
      return <ReviewChangesRequestedIcon size={13} />;
    case 'commented':
    case 'dismissed':
      return <ReviewCommentedIcon size={13} />;
  }
}

/** A review card's left band, by `conversationReviewStateTone` (docs/design.md §16 "Conversation" "区画"). */
const BAND_CLASS: Record<ConversationReviewTone, string | undefined> = {
  ok: styles.bandOk,
  removed: styles.bandRemoved,
  default: styles.bandDefault,
};

/** One review or comment card — docs/design.md §16 "Conversation" "区画":
 * a review shows its state as a short colored word ahead of the author;
 * a comment just shows the author. Both then show the relative time and,
 * if there's anything to show (a review's body can be empty — a
 * `COMMENTED` review with an empty body is kept by the server and shown only when it started a
 * thread, `lib/conversation.ts`'s `conversationEntries`), the body via
 * `<Markdown>` — same component `ThreadCard.tsx`'s own comment bodies use,
 * so links follow the same §17 "外部リンク" handling.
 *
 * `registerRef`, when given, wires this card's own root node into
 * `ConversationScroll`'s `itemRefs` map (its own doc has why) — omitted
 * (`undefined`) is a plain no-op `ref`, not a conditional one, so this
 * stays a single, simple component regardless of caller.
 *
 * `threads` (a review only) are the line / file threads the review started (Issue #1019),
 * drawn under the body. */
function ConversationItemCard({
  sessionId,
  item,
  threads,
  threadEnv,
  theme,
  registerRef,
}: {
  sessionId: number;
  item: ConversationItem;
  threads: Thread[];
  threadEnv: ThreadEnv;
  theme: Theme;
  registerRef?: (el: HTMLDivElement | null) => void;
}) {
  const bodyEmpty = isEmptyConversationBody(item.body);
  const t = useT();
  // Not from outside (§94): the outward listener does not serve the delete.
  const canDeleteComment = useCan('deleteComment');
  const when = relativeTime(item.type === 'review' ? item.submitted_at : item.created_at, t);
  const openConversationEdit = useAppStore((s) => s.openConversationEdit);
  const editing = useAppStore((s) => {
    const e = s.conversationEdits[sessionId];
    return e !== undefined && e.itemType === item.type && e.itemId === item.id;
  });
  // Deleting your own comment (Issue #232, docs/design.md §16 "自分のコメントの削除"): already
  // visible to others and not restorable, so it asks first. The error is kept in the store (Issue #1594).
  const qc = useQueryClient();
  const del = useDeleteConversationComment(sessionId);
  // Every comment's trash is disabled while any delete is in flight (not just this card's own),
  // so two deletes never overlap their `setQueryData` + invalidate.
  const deleteInFlight = useIsMutating({ mutationKey: ['conversationDelete', sessionId] }) > 0;
  // A failure is the hook's to keep (`onError` writes it to the store, per item), so a card unmounted mid-request still has it.
  const deleteKey = conversationDeleteKey(sessionId, item.id);
  const hasDeleteError = useAppStore((s) => deleteKey in s.conversationDeleteErrors);
  const deleteError = useAppStore((s) => s.conversationDeleteErrors[deleteKey]);
  async function deleteComment() {
    if (!(await confirmAction(t('common.confirmDeletePublished')))) return;
    // The confirm is async: another delete may have started meanwhile (the trash is disabled only from the next render).
    if (qc.isMutating({ mutationKey: ['conversationDelete', sessionId] }) > 0) return;
    del.mutate({ itemId: item.id });
  }
  const tone = item.type === 'review' ? conversationReviewStateTone(item.state) : null;
  // A blank COMMENTED review is shown only for the threads it started (#1019); there is no body
  // to rewrite and nobody adds one to a review of line comments (docs/design.md §16 "自分の項目の編集").
  const canEdit = item.mine && !(item.type === 'review' && item.state === 'commented' && bodyEmpty);
  return (
    <div
      className={`${styles.item} ${tone === null ? '' : BAND_CLASS[tone]}`}
      ref={registerRef}
    >
      <div className={styles.itemHead}>
        {item.type === 'review' && tone !== null && (
          <>
            <span className={`${styles.stateIcon} ${styles[tone]}`}>
              <ReviewStateGlyph state={item.state} />
            </span>
            <span className={`${styles.state} ${styles[tone]}`}>{conversationReviewStateLabel(item.state, t)}</span>
          </>
        )}
        <span className={styles.author}>
          <Avatar author={item.author} />
          {item.author.login}
          {item.author.bot && <Badge look="outline" tone="faint">{t('common.bot')}</Badge>}
        </span>
        <span className={styles.when}>{`${t('common.dotSeparator').trimStart()}${when}`}</span>
        {canEdit && (
          <IconButton
            size={20}
            className={styles.actions}
            onClick={() => openConversationEdit(sessionId, item.type, item.id, item.body)}
            label={t('common.edit')}
          >
            <EditIcon />
          </IconButton>
        )}
        {item.type === 'comment' && item.mine && canDeleteComment && (
          <IconButton
            size={20}
            tone="danger"
            className={styles.actions}
            onClick={() => void deleteComment()}
            disabled={deleteInFlight}
            label={t('common.delete')}
          >
            <TrashIcon />
          </IconButton>
        )}
      </div>
      {hasDeleteError && (
        <div className={`${styles.eline} ${styles.elineDanger}`}>{conversationDeleteErrorMessage(deleteError, t)}</div>
      )}
      {editing && canEdit ? (
        <ConversationItemEditor sessionId={sessionId} />
      ) : (
        !bodyEmpty && (
          <div className={styles.itemBody}>
            <Markdown rendered={item.body_rendered} theme={theme} />
          </div>
        )
      )}
      {threads.length > 0 && (
        <div className={styles.threads}>
          {threads.map((thread) => (
            <ConversationThread key={thread.id} sessionId={sessionId} thread={thread} env={threadEnv} />
          ))}
        </div>
      )}
    </div>
  );
}

/** What every thread under the reviews shares (read once by `ConversationScroll`). */
interface ThreadEnv {
  boundary: string | null;
  headMatches: boolean;
  /** Paths of the diff's files; `null` until they load (nothing is known to be missing). */
  filePaths: ReadonlySet<string> | null;
  jump: (thread: Thread, boundary: string | null) => Promise<void>;
  /** The Develop screen: read-only threads, the label links to the comment on GitHub (§68). */
  develop: boolean;
}

/** Every `commentDraft.openedNonce` a Conversation thread has already opened and scrolled to (module
 * level, like `CommentEditor`'s `lastFocusedNonce`: a remount, sidebar <-> pop-out, must not redo it). */
const revealedDraftNonces = new Set<number>();

/** A thread has no diff rows to read a suggestion's original lines from here. */
const NO_ROWS: readonly DiffRow[] = [];

/** One thread a review started (Issue #1019, docs/design.md §16 "Conversation" "行コメントと
 * スレッド"): `path:line` above the diff's own `ThreadCard`. The label goes to the thread in the
 * diff when pressed; a thread on a path the diff lacks has nowhere to go, so it is plain text. */
function ConversationThread({ sessionId, thread, env }: { sessionId: number; thread: Thread; env: ThreadEnv }) {
  const t = useT();
  const foldedChoice = useAppStore((s) => s.conversationThreadFolds.get(thread.id));
  const setFolded = useAppStore((s) => s.setConversationThreadFolded);
  const defaultFolded = defaultConversationThreadFolded(thread);
  const folded = foldedChoice ?? defaultFolded;
  // The default is the state the thread first appeared in, kept from then on: a reply sent or
  // arriving later must not fold a thread the reader has open (the store is written in an effect,
  // not while rendering).
  const unrecorded = foldedChoice === undefined;
  // The reply / edit editor of this thread was just asked for from the Conversation side (a Reply
  // or Edit here, or a diff "+" / Reply refused for it, which also shows this panel): the card must
  // be open and the editor in sight, whatever the fold and the scroll were. `null` when the open
  // draft is not a Conversation one on this thread.
  const editorNonce = useAppStore((s) => {
    const d = s.commentDraft;
    if (!d || d.origin !== 'conversation') return null;
    const mine = d.replyToThreadId === thread.id || (d.commentId !== null && thread.comments.some((c) => c.id === d.commentId));
    return mine ? d.openedNonce : null;
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollPending = useRef(false);
  useEffect(() => {
    if (editorNonce === null || revealedDraftNonces.has(editorNonce)) return;
    revealedDraftNonces.add(editorNonce);
    scrollPending.current = true;
    if (folded) setFolded(thread.id, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new request counts, not the fold it changes.
  }, [editorNonce]);
  useEffect(() => {
    if (!scrollPending.current || folded) return;
    scrollPending.current = false;
    const target = rootRef.current?.querySelector<HTMLElement>('[data-comment-editor]') ?? rootRef.current;
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [folded, editorNonce]);
  useEffect(() => {
    if (unrecorded) setFolded(thread.id, defaultFolded);
  }, [unrecorded, thread.id, defaultFolded, setFolded]);
  // Nothing is known to be missing until the files load, and then the jump would send a thread it
  // takes for off-diff to the Threads panel: not pressable yet.
  const openingUrl = thread.comments[0]?.url ?? '';
  const offDiff = env.filePaths === null || isThreadOffDiff(thread, env.filePaths);
  const label = conversationThreadLabel(thread);
  return (
    <div className={styles.thread} ref={rootRef}>
      {env.develop ? (
        // No diff to go to: the comment's page on GitHub (an empty URL, which a response without one gives, is plain text).
        openingUrl === '' ? (
          <span className={styles.threadLabel}>{label}</span>
        ) : (
          <a
            className={`${styles.threadLabel} ${styles.threadLink}`}
            href={openingUrl}
            title={t('common.openOnGitHub')}
            {...externalLinkClickHandlers(openingUrl)}
          >
            {label}
            <span aria-hidden="true"> ↗</span>
          </a>
        )
      ) : offDiff ? (
        <span className={styles.threadLabel} title={env.filePaths === null ? undefined : threadItemTitle(thread, true, t)}>
          {label}
        </span>
      ) : (
        <button
          type="button"
          className={`${styles.threadLabel} ${styles.threadLink}`}
          title={threadItemTitle(thread, false, t)}
          onClick={() => {
            // The pop-out covers the diff (covered under its backdrop): close it, then go.
            const store = useAppStore.getState();
            if (store.conversationDialogOpen) store.setConversationDialogOpen(false);
            void env.jump(thread, env.boundary);
          }}
        >
          {label}
          <span aria-hidden="true"> ↗</span>
        </button>
      )}
      <ThreadCard
        sessionId={sessionId}
        thread={thread}
        headMatches={env.headMatches}
        folded={folded}
        onToggleFold={() => setFolded(thread.id, !folded)}
        rows={NO_ROWS}
        side="conversation"
        showReplyCount
        readOnly={env.develop}
      />
    </div>
  );
}

/**
 * The editor of a reply / edit started in this panel whose thread (comment) is gone from the last read of the threads (docs/design.md
 * §16 "送り先が消えた下書き", Issue #1580): there is no thread card to hold it, so it is at the end of the panel, Submit off, Cancel
 * working. Drawn in every state of the panel (empty, failed to load), which is why it is its own component. A "+" / Reply pressed
 * elsewhere that keeps the draft scrolls it into view (the focus moves with it, `CommentEditor`).
 */
function LostConversationDraft({ sessionId, threads }: { sessionId: number; threads: readonly Thread[] | undefined }) {
  const t = useT();
  const draft = useAppStore((s) => (s.commentDraft?.origin === 'conversation' ? s.commentDraft : null));
  const rootRef = useRef<HTMLDivElement>(null);
  const kind = lostDraftKind(draft, threads);
  if (!draft || kind === null) return null;
  const position = draft.subject === 'file' ? `${draft.path} · ${filePositionLabel(t)}` : `${draft.path} · ${draftPositionLabel(draft.side, draft.line, draft.startLine)}`;
  return (
    <div className={styles.lostDraft} ref={rootRef} data-lost-draft="">
      <CommentEditor
        sessionId={sessionId}
        position={position}
        disabledHint={draftLostHint(kind, t)}
        onOpen={() => rootRef.current?.scrollIntoView?.({ block: 'nearest' })}
        bare
      />
    </div>
  );
}

/** Every `ConversationEdit.openedNonce` this module has already moved focus to (module-level
 * for the same reason as `CommentEditor`'s `lastFocusedNonce`: a remount — sidebar ↔ dialog —
 * must not refocus unless the reader asked again). The nonce is one store-wide counter, so
 * values never repeat across boxes, and the Set only grows by one number per Edit press. */
const focusedEditNonces = new Set<number>();

/** The edit box that replaces an item's body while it is being edited (Issue #43, docs/design.md
 * §16 "Conversation" "自分の項目の編集"). Text and target live in the store
 * (`conversationEdits`) so a sidebar ↔ dialog swap keeps what was typed, and so does a failed
 * send's error (`submitError`, written by the hook's `onError`; docs/design.md §16 "送信の失敗", Issue #1594). The in-flight
 * guard is the mutation cache's. */
function ConversationItemEditor({ sessionId }: { sessionId: number }) {
  const t = useT();
  const edit = useAppStore((s) => s.conversationEdits[sessionId]);
  const setText = useAppStore((s) => s.setConversationEditText);
  const close = useAppStore((s) => s.closeConversationEdit);
  const update = useUpdateConversationItem(sessionId);
  const otherInFlight = useIsMutating({ mutationKey: ['conversationEdit', sessionId] }) > 0;
  const qc = useQueryClient();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const emoji = useEmojiCompletion(textareaRef, edit?.text ?? '');
  const nonce = edit?.openedNonce;
  useEffect(() => {
    if (nonce === undefined || focusedEditNonces.has(nonce)) return;
    focusedEditNonces.add(nonce);
    textareaRef.current?.focus({ preventScroll: true });
  }, [nonce]);
  if (!edit) return null;
  const canSubmit = canSubmitConversationComment(edit.text, update.isPending || otherInFlight);

  function submit() {
    if (!edit || !canSubmit) return;
    // The mutation cache knows a send the moment `.mutate()` is called, before any render (a second click in the same tick).
    if (qc.isMutating({ mutationKey: ['conversationEdit', sessionId] }) > 0) return;
    // Closing on success and keeping a failure on the edit are the hook's (`useUpdateConversationItem`).
    update.mutate({ itemType: edit.itemType, itemId: edit.itemId, body: edit.text });
  }

  return (
    <div className={styles.editBox}>
      <TextArea
        ref={textareaRef}
        className={styles.textarea}
        value={edit.text}
        {...emoji.textareaProps}
        onChange={(e) => setText(sessionId, e.target.value)}
        onKeyDown={(e) => {
          if (emoji.onKeyDown(e)) return;
          if (e.repeat) return;
          if (isConversationSubmitKeydown({ ...e, isComposing: e.nativeEvent.isComposing })) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {emoji.popup}
      {'submitError' in edit && (
        <div className={`${styles.eline} ${styles.elineDanger}`}>{conversationEditErrorMessage(edit.submitError, edit.itemType, t)}</div>
      )}
      <ButtonRow
        className={styles.bar}
        start={<span className={styles.barHint}>{t('common.hintSubmit', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}
      >
        <Button size="sm" onClick={() => close(sessionId)}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" size="sm" disabled={!canSubmit} onClick={submit}>
          {t('common.submit')}
        </Button>
      </ButtonRow>
    </div>
  );
}

interface ScrollProps extends Props {
  /** The just-posted comment's own `id` (the POST's response, threaded
   * down from `ConversationPanel`'s local state) while a scroll-to-it is
   * still pending, `null` once it either happened, was given up on, or
   * there's nothing to do. Owned by the PARENT, not this component,
   * because it's set by `ConversationComposer` — a sibling, not a
   * descendant, of this one (see `ConversationPanel`'s own render). */
  scrollToId: string | null;
  /** Clears `scrollToId` back to `null` — passed straight through as
   * `ConversationPanel`'s own `useState` setter (a stable reference
   * across renders), NOT a fresh `() => setScrollToId(null)` arrow: this
   * effect's dependency array would otherwise treat a new closure
   * identity as "something changed" on every single render, re-running
   * for no reason. */
  onScrolled: (id: string | null) => void;
}

/** The scrollable content — description + timeline, or the loading/error
 * status in their place — AND the scroll container itself (`.scroll`,
 * `.root`'s one `flex: 1; min-height: 0; overflow-y: auto` child):
 * split out from `ConversationPanel` so this owns the container's own DOM
 * ref, which the scroll-to-just-posted-comment effect below needs to read
 * real geometry off of (`.composer` is a second, fixed-height sibling of
 * `.scroll` inside `.root`, staying visible while this keeps scrolling
 * underneath — same shape `Comment.module.css`'s editor bar already uses
 * next to a scrolling thread list).
 *
 * Shows already-loaded data even if the triggering refetch itself errored
 * (`query.isError` while `query.data` is still the last good read) —
 * react-query keeps serving the last success until a NEW one replaces it,
 * so there's no reason to blank out a working panel over a refetch that
 * failed; the loading/error text only ever stands in for missing data.
 *
 * **Scroll-to-comment** (docs/design.md §16 "投稿欄"): once a successful
 * post's `scrollToId` shows up in the refetched `items` (checked via
 * `hasConversationItem`), this nudges `.scroll`'s own `scrollTop` by the
 * plain rect-delta between the item's own top and the container's — same
 * manual-geometry convention `SplitDiff.tsx`/`RenderedDiff.tsx` already
 * use elsewhere in this app, deliberately NOT `scrollIntoView` (which has
 * no way to promise it will only ever scroll THIS ONE container — it
 * walks up scrolling ancestors, and could as easily move the sidebar
 * itself, or the page).
 *
 * **Giving up**: a refetch still IN FLIGHT (`query.isFetching`) is a
 * no-op either way — nothing to check yet. Once one actually SETTLES
 * (`isFetching` goes back to `false`, success or failure alike) without
 * the id showing up, this gives up and clears `scrollToId` rather than
 * leaving it to hang on some LATER, unrelated refetch that might
 * coincidentally contain it. `sawFetchRef` is what tells that apart from
 * this effect's very first run for a freshly-set `scrollToId` — the
 * post's own invalidate-triggered refetch may not have started yet the
 * instant `scrollToId` lands (still reading the stale, pre-post `data`
 * with `isFetching` still `false`), and giving up THEN would kill the
 * scroll before it ever had a chance. */
function ConversationScroll({ sessionId, scrollToId, onScrolled }: ScrollProps) {
  const t = useT();
  const theme = useTheme();
  const query = useConversation(sessionId, true);
  // The threads each review started (Issue #1019): the diff's own `useThreads` cache, so this
  // fetches nothing the diff does not and polls nothing. The panel is mounted for PR sessions only.
  // The Develop screen has no diff (docs/design.md §68): it reads the threads (read-only, the PR's own, a branch
  // session's too) but has no file list to tell a missing path by and no jumping; each thread links to GitHub.
  const develop = useDevelopScope();
  const threadsQuery = useThreads(sessionId, true);
  const filesQuery = useFiles(develop ? undefined : sessionId, { refetchOnMount: false });
  const jump = useJumpToThread(develop ? undefined : sessionId);
  const sessionHead = useSession(sessionId).data?.head_sha;
  const threadsData = threadsQuery.data;
  // The same test the diff's cards use to place a thread.
  // Develop places no thread on a diff: nothing to compare (a branch session's head is the worktree's, not the PR's).
  const headMatches = !develop && threadsData?.head_sha !== undefined && sessionHead !== undefined ? threadsData.head_sha === sessionHead : true;
  const filePaths = useMemo(() => (filesQuery.data ? new Set(filesQuery.data.map((f) => f.path)) : null), [filesQuery.data]);
  const boundary = threadsData?.last_review_at ?? null;
  const threadEnv = useMemo<ThreadEnv>(
    () => ({ boundary, headMatches, filePaths, jump, develop }),
    [boundary, headMatches, filePaths, jump, develop],
  );
  const loadedItems = query.data?.items;
  const entries = useMemo(() => conversationEntries(loadedItems ?? [], threadsData?.threads), [loadedItems, threadsData]);
  const containerRef = useRef<HTMLDivElement>(null);
  // An edit box whose item vanished (deleted on GitHub) or stopped being yours after a refetch
  // would otherwise stay open on nothing and block every other Edit (`openConversationEdit`
  // keeps a changed box) — close it.
  // Primitives only, so typing into the box (a new `edit` object each keystroke) does not rescan.
  const editType = useAppStore((s) => s.conversationEdits[sessionId]?.itemType);
  const editId = useAppStore((s) => s.conversationEdits[sessionId]?.itemId);
  const closeConversationEdit = useAppStore((s) => s.closeConversationEdit);
  useEffect(() => {
    if (editType === undefined || !loadedItems) return;
    if (!loadedItems.some((it) => it.type === editType && it.id === editId && it.mine)) {
      closeConversationEdit(sessionId);
    }
  }, [editType, editId, loadedItems, sessionId, closeConversationEdit]);
  const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const sawFetchRef = useRef(false);
  // `query.data`/`query.isFetching` themselves (stable until an actual
  // fetch state change), not a freshly-derived `items` array — `query
  // .data?.items ?? []` would build a brand new `[]` on every render
  // whenever `data` is still `undefined`, which this effect would then
  // see as "changed" on every single render, not just on an actual data
  // change.
  useEffect(() => {
    if (scrollToId === null) {
      sawFetchRef.current = false;
      return;
    }
    if (query.isFetching) {
      sawFetchRef.current = true;
      return;
    }
    const items = query.data?.items ?? [];
    if (hasConversationItem(items, scrollToId)) {
      const container = containerRef.current;
      const item = itemRefs.current.get(scrollToId);
      if (!container || !item) return; // DOM not painted yet — try again next render
      const containerRect = container.getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      container.scrollTop += itemRect.top - containerRect.top;
      onScrolled(null);
      return;
    }
    if (sawFetchRef.current) onScrolled(null);
  }, [scrollToId, query.data, query.isFetching, onScrolled]);

  if (!query.data) {
    return (
      <div className={styles.scroll} ref={containerRef}>
        <div className={styles.status}>
          {query.isError ? t('sidebar.conversation.loadFailed', { message: query.error.message }) : t('sidebar.conversation.loading')}
        </div>
        {!develop && <LostConversationDraft sessionId={sessionId} threads={threadsData?.threads} />}
      </div>
    );
  }

  const { description } = query.data;
  const descriptionEmpty = isEmptyConversationBody(description.body);

  return (
    <div className={styles.scroll} ref={containerRef}>
      <div className={styles.description}>
        {descriptionEmpty ? (
          <p className={styles.empty}>{t('sidebar.conversation.noDescription')}</p>
        ) : (
          <Markdown rendered={description.body_rendered} theme={theme} />
        )}
      </div>
      {entries.length > 0 && (
        <div className={styles.items}>
          {entries.map(({ item, threads }) => (
            <ConversationItemCard
              key={item.id}
              sessionId={sessionId}
              item={item}
              threads={threads}
              threadEnv={threadEnv}
              theme={theme}
              registerRef={(el) => {
                if (el) itemRefs.current.set(item.id, el);
                else itemRefs.current.delete(item.id);
              }}
            />
          ))}
        </div>
      )}
      {!develop && <LostConversationDraft sessionId={sessionId} threads={threadsData?.threads} />}
    </div>
  );
}

interface ComposerProps extends Props {
  /** Called with the newly posted comment's own `id` right after a
   * successful POST — `ConversationPanel` forwards it straight into
   * `ConversationScroll`'s `scrollToId`. */
  onPosted: (id: string) => void;
}

/**
 * The composer, always visible below `.scroll` — even while the list above
 * it is still loading or failed to load (docs/design.md §16 "投稿欄": "常に
 * 見える", implied by it being a fixed footer rather than part of the
 * scrollable content `ConversationScroll` renders). The textarea is a
 * `TextArea` (docs/design.md §52); the bar looks like `Comment.module.css`'s
 * via this panel's own `ConversationPanel.module.css` classes rather than
 * importing that module directly — same "each CSS module stays self-contained, duplicate the
 * rule instead of reaching into another component's module" convention
 * that module's own `.searchMatchMark` comment already documents.
 *
 * The textarea is a FIXED height range (`min-height`/`max-height` in the
 * CSS, manually resizable like `CommentEditor`'s own), not JS auto-grow:
 * this is a small sidebar panel, not the main diff column, so an
 * auto-growing textarea could push the composer to swallow most of the
 * panel's height on a long draft — a capped, scrollable box (same
 * `resize: vertical` escape hatch `CommentEditor` already gives) keeps the
 * timeline above it always at least partly visible. The "no public-
 * immediately hint text" decision itself lives in docs/design.md §16
 * "投稿欄" now, not here.
 *
 * The typed-but-unsent TEXT itself is `store.ts`'s `conversationDrafts`,
 * keyed by `sessionId` — NOT local `useState` (the send's error is the
 * store's too, `conversationPostErrors`, and the in-flight guard the mutation cache's — docs/design.md §16 "送信の失敗", Issue #1594):
 * this composer mounts twice over — once in the sidebar panel, once in
 * `ConversationDialog` — and a reader can open the dialog mid-draft. Only
 * one of the two is ever actually MOUNTED at a time (the sidebar shows a
 * "Shown in the dialog" line in its place while the dialog is open — see
 * `SidebarPanels.tsx`), so lifting just the text to the store is enough to
 * carry it across that swap without ever having two composers diverge —
 * deliberately NOT reusing `commentDraft`, which is `CommentEditor.tsx`'s
 * own single app-wide draft anchored to a diff line/thread and doesn't fit
 * a standing composer that's always mounted and anchored to nothing
 * (docs/design.md §16 "投稿欄": "`CommentEditor` は `commentDraft` と結合して
 * いるので使い回さず").
 *
 * `sessionId` is also this component's React `key` (`ConversationPanel`
 * below): switching sessions must remount this outright, not just
 * re-render it with a new prop — otherwise the previous session's
 * in-flight `addComment` mutation would leak into the new session's box.
 * (The text and the error need no remount: both are scoped by their
 * session-id record keys in the store.)
 */
function ConversationComposer({ sessionId, onPosted }: ComposerProps) {
  const t = useT();
  const text = useAppStore((s) => s.conversationDrafts[sessionId] ?? '');
  const setConversationDraft = useAppStore((s) => s.setConversationDraft);
  const hasError = useAppStore((s) => sessionId in s.conversationPostErrors);
  const error = useAppStore((s) => s.conversationPostErrors[sessionId]);
  const qc = useQueryClient();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const emoji = useEmojiCompletion(textareaRef, text);
  const addComment = useAddConversationComment(sessionId);
  // `addComment.isPending` alone only knows about a request THIS instance
  // itself started — `useIsMutating` reads the shared mutation cache by
  // `mutationKey` (`useAddConversationComment`'s own doc), so it also
  // catches a post still in flight from a DIFFERENT (now-unmounted)
  // composer instance for the same session — the sidebar panel's own
  // composer remounting fresh right after the reader opens
  // `ConversationDialog` mid-request, most commonly.
  const otherPostInFlight = useIsMutating({ mutationKey: ['conversationPost', sessionId] }) > 0;
  const canSubmit = canSubmitConversationComment(text, addComment.isPending || otherPostInFlight);

  function submit() {
    if (!canSubmit) return;
    // `canSubmit`'s counts only update on the NEXT render, so a key repeat or a fast double-click could slip a second
    // `.mutate()` through first; the mutation cache knows a send the moment `.mutate()` is called.
    if (qc.isMutating({ mutationKey: ['conversationPost', sessionId] }) > 0) return;
    addComment.mutate(
      { body: text },
      {
        // Clearing the draft and playing Party Snake both happen at the
        // MUTATION's own hook-level `onSuccess` (`useAddConversationComment`
        // in `api/queries.ts`), not here — see that hook's own doc for why
        // (this component can unmount mid-request now that the dialog
        // exists). `onPosted` is the one thing that DOES stay here: it's
        // this render's own local `scrollToId` hand-off, nothing the store
        // could own on its behalf. A failure is the hook's `onError` too (it writes
        // `conversationPostErrors`; docs/design.md §16 "送信の失敗", Issue #1594).
        onSuccess: (comment) => onPosted(comment.id),
      },
    );
  }

  return (
    <div className={styles.composer}>
      <TextArea
        ref={textareaRef}
        className={styles.textarea}
        value={text}
        placeholder={t('sidebar.conversation.placeholder')}
        {...emoji.textareaProps}
        onChange={(e) => setConversationDraft(sessionId, e.target.value)}
        onKeyDown={(e) => {
          if (emoji.onKeyDown(e)) return;
          // Holding Ctrl/Cmd+Enter down repeats this event (`e.repeat`) —
          // only the first one should submit, not one `.mutate()` call per
          // repeat while the key stays held.
          if (e.repeat) return;
          // React's synthetic `KeyboardEvent` has no `isComposing` field of
          // its own — only `e.nativeEvent` (the real DOM event) carries it
          // (`SearchBar.tsx`'s own `onInputKeyDown` does the same thing).
          // `keyCode` IS on the synthetic type already.
          if (isConversationSubmitKeydown({ ...e, isComposing: e.nativeEvent.isComposing })) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {emoji.popup}
      {hasError && (
        <div className={`${styles.eline} ${styles.elineDanger}`}>{conversationPostErrorMessage(error, t)}</div>
      )}
      <ButtonRow
        className={styles.bar}
        start={<span className={styles.barHint}>{t('common.hintSubmit', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}
      >
        <Button variant="primary" size="sm" disabled={!canSubmit} onClick={submit}>
          {t('sidebar.conversation.post')}
        </Button>
      </ButtonRow>
    </div>
  );
}

/**
 * `.root`: description + timeline (`ConversationScroll`) above, the
 * composer (`ConversationComposer`) fixed below — the sidebar panel's own
 * body, and (M4 段階 5 追補, #41, docs/design.md §16 "Conversation"
 * "ポップアウト") `ConversationDialog`'s content too, unchanged: both
 * callers just render `<ConversationPanel sessionId={id} />` inside
 * whatever frame (the sidebar's `.pbody`, or the dialog's own box) they
 * each provide, and this component neither knows nor cares which one it's
 * in this time.
 *
 * `scrollToId` (the pending scroll-to-just-posted-comment target) is local
 * `useState` here, not the store — it's purely a hand-off between this
 * render's OWN `ConversationScroll`/`ConversationComposer` siblings, never
 * read anywhere else, so there's no reason to give it the cross-mount
 * survival `conversationDrafts` needs. `setScrollToId` itself (not a
 * wrapping arrow) is passed straight through as both `onPosted` and
 * `onScrolled` — see `ScrollProps.onScrolled`'s own doc for why a stable
 * reference matters there.
 *
 * Both callers (`SidebarPanels.tsx`, `ConversationDialog.tsx`) key this
 * whole component by `sessionId` — a scroll target left pending from the
 * PREVIOUS session must never carry into the new session's (unrelated)
 * conversation, and a plain remount (a fresh `scrollToId` for free) is
 * simpler than an effect that resets it by hand.
 */
export function ConversationPanel({ sessionId }: Props) {
  const [scrollToId, setScrollToId] = useState<string | null>(null);
  return (
    <div className={styles.root}>
      <ConversationScroll sessionId={sessionId} scrollToId={scrollToId} onScrolled={setScrollToId} />
      <ConversationComposer key={sessionId} sessionId={sessionId} onPosted={setScrollToId} />
    </div>
  );
}
