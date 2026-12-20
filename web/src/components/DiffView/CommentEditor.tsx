import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';

import { draftSendFilter, useAddComment, useDraftSending, useAddReply, useAskQuestion, useQuestions, useUpdateComment, useUpdateThreadComment } from '../../api/queries';
import type { DiffRow, DiffSide, LineThread } from '../../api/types';
import { useT } from '../../i18n';
import { COMMENT_EDITOR_ATTR } from '../../lib/conversation';
import { failureText } from '../../lib/failureText';
import { isMac } from '../../lib/platform';
import { useQuestionModel } from '../../lib/questionPrefs';
import {
  askDisabledReason,
  effectiveDraftMode,
  questionErrorMessage,
  questionRangeProblem,
  type CommentModes,
} from '../../lib/questions';
import { buildSuggestionInsert, suggestableLines } from '../../lib/suggestedChange';
import type { UnifiedSideMark } from '../../lib/unified';
import { scrollIntoViewAfterKeyboard } from '../../lib/narrowKeyboard';
import { selectIsNarrow, useAppStore } from '../../store';
import { useEmojiCompletion } from '../EmojiCompletion/useEmojiCompletion';
import { draftPlace, takePendingRefocus, rememberRefocus } from '../../lib/editorRefocus';
import { FileDiffIcon } from '../Icons/FileDiffIcon';
import { QuestionModelSelect } from './QuestionModelSelect';
import { IconButton } from '../IconButton/IconButton';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextArea } from '../Field/TextArea';
import { Tabs, TabsLabel } from '../Tabs/Tabs';
import { Badge } from '../Badge/Badge';
import { NoteEditor } from './NoteEditor';
import { useFocusOnOpen } from './useFocusOnOpen';
import styles from './Comment.module.css';

/**
 * Where the caret goes once the draft's text becomes `value` — set by the
 * "Suggest change" button, applied by a layout effect after the React commit
 * that follows the insert. Module-level like `lastFocusedNonce`: the editor's
 * node can remount between the insert and that commit. Setting the caret only
 * right after `execCommand` is not enough in a controlled textarea — the
 * `input` event runs `onChange` → the store → a re-render (and, in the
 * fallback, `setRangeText` has moved it too), and a WebKit textarea can keep
 * or restore its own selection and scroll through that.
 */
let pendingCaret: { value: string; pos: number } | null = null;

interface Props {
  sessionId: number;
  /** Precomputed position label for the header — `L8` for a new draft, or
   * `lib/comments.ts`'s `describePendingPosition` when editing an existing
   * comment (a multi-line one keeps its `L23–24` shape). The caller decides
   * this, not this component — it would need `rows`/`headMatches` to
   * compute this itself, which only the caller (`SplitDiff`/
   * `FileDiffSection`/`ThreadCard`) has. Omitted entirely (`undefined`) for
   * a REPLY: the reply editor renders inside its thread's own `ThreadCard`,
   * whose header above it already shows the position — a second one here
   * would just repeat it (docs/design.md §16 "スレッド", the mock's own
   * `.reply` has no header of its own). */
  position?: string;
  /** The draft's own side — picks the card's column/margin
   * (`Comment.module.css`) when this ISN'T `bare`. Unused (and omittable)
   * when `bare` — see that prop's own doc. */
  side?: DiffSide;
  /** `'inline'` (a `SplitDiff` `{ type: 'comments' }` item) or
   * `'tail'` (`FileDiffSection`'s outside-the-diff block — see
   * `disabledHint`/`infoHint`). Unused (and omittable) when `bare`. */
  placement?: 'inline' | 'tail';
  /** Non-`null` when the draft's line no longer exists in the diff at all
   * (a refresh moved or removed it) — Submit is disabled and this text
   * replaces the Ctrl+Enter hint. Mutually exclusive with `infoHint`. Never
   * set for a reply (a reply isn't anchored to a line at all). */
  disabledHint?: string;
  /** Non-`null` when the draft's line still exists but isn't currently
   * RENDERED (a collapsed declaration, or hidden by the `h` toggle) —
   * Submit stays enabled (the line is real, just not on screen right now),
   * only the hint text changes. Mutually exclusive with `disabledHint`.
   * Never set for a reply. */
  infoHint?: string;
  /** M4 段階 4b (docs/design.md §16 "スレッド"): shows the faint,
   * dashed "Drag the “+” or select line numbers to change the range" hint under the textarea —
   * only ever passed `true` for a plain NEW draft (`draft.commentId === null && draft.replyToThreadId ===
   * null`); the caller decides this rather than this component re-deriving
   * it, since only the caller knows which kind of draft it's rendering. */
  showRangeHint?: boolean;
  /** M4 段階 4b: `true` when the caller (`ThreadCard`) already provides its
   * own `.card` frame — renders just the (optional) position line, the
   * textarea, any hint/error, and the bottom bar, with no card/margin of
   * its own. Used for a REPLY (swapped into the thread's foot) and for
   * editing an existing comment IN PLACE (swapped into that one comment's
   * own slot within the thread card, `position` given so the position
   * label doesn't disappear while editing). `false` (the default) keeps
   * the stage-3 standalone-card rendering, still used for a brand-new
   * draft (`SplitDiff`'s `{ type: 'comments' }` item /
   * `FileDiffSection`'s tail). */
  bare?: boolean;
  /** Issue #229 (docs/design.md §2 "Unified 表示" "スレッドと「+」"): the
   * same `base`/`head` chip `ThreadCard.sideMark` shows, for a NEW draft's
   * card in the one-column layout. Shown in a `bare` editor's header too (the
   * new draft inside the card tabs); a reply/edit sits inside a `ThreadCard`,
   * which carries the chip itself, and passes none. */
  sideMark?: UnifiedSideMark;
  /** Issue #375 (docs/design.md §16 "Suggested changes" "書く"): the file's
   * rows (`FileDiff.rows`, or rendered mode's `diffRows`) the "Suggest
   * change" button reads the original lines from. Without it there is no
   * button. */
  rows?: readonly DiffRow[];
  /** A reply's or an edit's position — the THREAD's, not the draft's (the
   * draft's `side`/`line` for these are the anchor `ThreadCard` opened it
   * with; the thread's own range and `outdated` are what the button needs).
   * Omitted for a new draft, which uses the draft's own side/line/startLine
   * (the reader clicked those on today's `rows`). */
  threadPosition?: Pick<LineThread, 'side' | 'line' | 'start_line' | 'outdated'>;
  /** Whether the session's diff is at GitHub's head — with `threadPosition`,
   * `false` hides the button (the thread's line numbers are in another
   * space than `rows`). Ignored for a new draft. Defaults to `true`. */
  headMatches?: boolean;
  /** Issue #774 (docs/design.md §41 "表示（web）"): which tabs a NEW draft
   * offers — `Comment` and/or `✦ Question` — and the head Ask sends. Omitted
   * (and ignored for a reply and an edit) the editor is the plain comment
   * editor with no tabs. `rows` is also what Ask checks the range against
   * (one hunk). */
  modes?: CommentModes;
  /** Runs when the reader asks for this draft again (a "+" / Reply / file comment pressed elsewhere that keeps it: a new
   * `openedNonce`, the moment the editor takes the focus), never for an editor that only appears or remounts. The field of a draft
   * with no place of its own (docs/design.md §16 "送り先が消えた下書き") scrolls itself into view with it. */
  onOpen?: () => void;
  /** The nonce this editor mounts with counts as used (`useFocusOnOpen`): only a later press moves the focus / runs `onOpen`. */
  spendOnMount?: boolean;
}

/**
 * The draft/edit/reply editor (M4 段階 3b, widened to replies in 段階 4b) —
 * same card frame as a `ThreadCard`'s own comments for a draft/edit (in the
 * draft's own half), or a bare textarea+bar for a reply (inside its
 * thread's own card, replacing the foot's `[Resolve] [Reply]` buttons).
 * Reads and writes `store.ts`'s `commentDraft` directly (there is only ever
 * one, app-wide — see that field's own doc) rather than taking the text/
 * close callbacks as props, and calls `useAddComment`/`useUpdateComment`/
 * `useUpdateThreadComment`/`useAddReply` itself the same way `ThreadCard` calls
 * `useDeleteComment`/`useSetThreadResolved` itself: nothing here needs a
 * parent to coordinate beyond telling it WHERE it is (`position`) and
 * whether its target is currently reachable (`disabledHint`/`infoHint`).
 * Which of the four mutations applies is read straight off `draft` itself:
 * `replyToThreadId !== null` → reply, else `commentId !== null` with
 * `editThreadId !== null` → edit of a published comment (`PATCH
 * /threads/{id}/comments/{id}`), else `commentId !== null` → edit of a
 * pending comment (`PATCH /comments/{id}`), else a fresh new comment. The
 * button reads `[Cancel] [Submit]` in every case.
 *
 * The draft closes itself on a successful submit — but that happens from
 * the mutation's own hook-level `onSuccess` (`api/queries.ts`), not a
 * callback passed to `.mutate()` here: this component (and its row) can
 * unmount mid-request (the virtualizer scrolls it away, or the reader
 * switches files), and a callback attached to one particular `.mutate()`
 * call has no guarantee of still running once its caller is gone. The
 * hook-level `onSuccess` is tied to the mutation itself, not to this
 * component's lifetime, so it always runs.
 *
 * No × anymore (docs/design.md §16, "スレッド" — the stage 3 editor's own
 * × is retired here too): the bottom bar is left hint, right
 * `[Cancel] [Submit]`; Esc still closes (now via Cancel, not a dedicated
 * button).
 *
 * Renders `null` if there is no draft at all — defensive; a caller only
 * ever mounts this once it already knows `commentDraft` matches the row/
 * tail/reply slot it's rendering into.
 */
export function CommentEditor(props: Props) {
  // A note's draft (§103) has its own editor: it is Develop's, not a comment or a question.
  const note = useAppStore((s) => s.commentDraft?.subject === 'line' && s.commentDraft.noteSurface !== undefined);
  return note ? <NoteEditor sessionId={props.sessionId} rows={props.rows} disabledHint={props.disabledHint} infoHint={props.infoHint} placement={props.placement} side={props.side} sideMark={props.sideMark} bare={props.bare} /> : <PlainCommentEditor {...props} />;
}

function PlainCommentEditor({
  sessionId,
  position,
  side,
  placement,
  disabledHint,
  infoHint,
  showRangeHint,
  bare = false,
  sideMark,
  rows,
  threadPosition,
  headMatches = true,
  modes,
  onOpen,
  spendOnMount,
}: Props) {
  const t = useT();
  const draft = useAppStore((s) => s.commentDraft);
  const setText = useAppStore((s) => s.setCommentDraftText);
  const close = useAppStore((s) => s.closeCommentDraft);
  const setMode = useAppStore((s) => s.setCommentDraftMode);
  const addComment = useAddComment(sessionId);
  const updateComment = useUpdateComment(sessionId);
  const updateThreadComment = useUpdateThreadComment(sessionId);
  const addReply = useAddReply(sessionId);
  const askQuestion = useAskQuestion(sessionId);
  // A send of this draft is on its way (also one sent by an editor that has since been unmounted and made again, such as a Threads
  // card shown again): Submit stays off, so it is not sent twice. Other drafts are not held back by it. `submit()` asks the cache
  // itself, since the hooks' `isPending` reaches a render only with the observers' notification, later than a second click.
  const qc = useQueryClient();
  const sending = useDraftSending(sessionId, draft);
  // The server runs one question per session: while one is being answered Ask would get 409.
  const questionRunning = useQuestions(sessionId).data?.running_turn_id != null;
  const [model, setModel] = useQuestionModel();
  // What failed is the draft's own (`submitError`, Issue #1586): the hooks write it, so it survives this editor unmounting mid-send.
  const error = draft?.submitError ?? null;
  const setSubmitError = useAppStore((s) => s.setCommentDraftSubmitError);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const emoji = useEmojiCompletion(textareaRef, draft?.text ?? '');
  // The narrow screen (docs/design.md §92): the soft keyboard covers the editor unless the pane is scrolled once it is up
  // (`lib/narrowKeyboard.ts`). The listener goes on and off with the element, by a ref callback: a tab switch replaces the textarea,
  // and an effect keyed on the draft would leave the old element holding it (the emoji completion owns the React `onFocus`).
  const narrow = useAppStore(selectIsNarrow);
  const keyboardCleanup = useRef<(() => void) | null>(null);
  const setTextarea = useCallback(
    (el: HTMLTextAreaElement | null) => {
      textareaRef.current = el;
      keyboardCleanup.current?.();
      keyboardCleanup.current = null;
      if (!narrow || !el) return;
      let cancel: (() => void) | null = null;
      const onFocus = () => {
        cancel?.();
        cancel = scrollIntoViewAfterKeyboard(el);
      };
      el.addEventListener('focus', onFocus);
      keyboardCleanup.current = () => {
        cancel?.();
        el.removeEventListener('focus', onFocus);
      };
    },
    [narrow],
  );

  // Split out before the effect (rather than reading `draft.openedNonce`
  // inside it) so the effect's own dep array can name exactly this
  // primitive, not the whole `draft` object — which gets a fresh identity
  // on every keystroke (its `text` changing) and would otherwise refire
  // this on every keystroke too.
  const draftOpenedNonce = draft?.openedNonce;
  // Focuses only when the reader actually asked to (a fresh "+"/Edit/Reply,
  // or re-clicking the one already open — see `openedNonce`'s own doc), not
  // on every mount: without the nonce guard, a virtualizer remount (the
  // row scrolling back into the overscan window with no user action at
  // all) would steal focus back from wherever the reader had since moved
  // it. `preventScroll` since the row is already on screen (it's what's
  // being focused) — an unrelated scroll jump here would be surprising.
  useFocusOnOpen(textareaRef, draftOpenedNonce, onOpen, spendOnMount);

  // The lines "Suggest change" would put in (`null`: no button) — see
  // `suggestableLines`. Keyed on primitives so a keystroke (a new `draft`
  // object) doesn't rescan `rows`.
  // A file draft (Issue #801) has no line: no button.
  const lineDraft = draft?.subject === 'line' ? draft : null;
  const draftSide = lineDraft?.side;
  const draftLine = lineDraft?.line;
  const draftStartLine = lineDraft?.startLine ?? null;
  const tSide = threadPosition?.side;
  const tLine = threadPosition?.line;
  const tStart = threadPosition?.start_line;
  const tOutdated = threadPosition?.outdated;
  const suggestable = useMemo(() => {
    if (!rows || draftSide === undefined || draftLine === undefined) return null;
    const thread =
      tSide === undefined || tLine === undefined || tStart === undefined || tOutdated === undefined
        ? undefined
        : { side: tSide, line: tLine, start_line: tStart, outdated: tOutdated };
    return suggestableLines(rows, { side: draftSide, line: draftLine, startLine: draftStartLine }, thread, headMatches);
  }, [rows, draftSide, draftLine, draftStartLine, tSide, tLine, tStart, tOutdated, headMatches]);

  // Keeps the focus (and caret) across a remount of this editor (a new draft: §41; a reply / edit rebuilt elsewhere: §16
  // "フォーカスを引き継ぐ", Issue #1583), see `editorRefocus`; `placeRef` is the draft as last drawn, so the focus goes back to
  // an editor of that same draft only.
  const place = draftPlace(draft);
  const placeRef = useRef(place);
  useLayoutEffect(() => {
    placeRef.current = place;
  }, [place]);
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    // Takes it only when the place matches (§16 "フォーカスを引き継ぐ", Issue #1583): another draft's editor leaves it alone.
    const pending = takePendingRefocus(placeRef.current);
    // Never takes a focus that is already somewhere other than the body (another layout effect of the same commit, or
    // SidebarPanels sending it to the diff when the shown panel changed).
    const free = document.activeElement === null || document.activeElement === document.body;
    if (pending && ta && free) {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(pending.start, pending.end);
    }
    return () => {
      if (ta && document.activeElement === ta) rememberRefocus(placeRef.current, ta.selectionStart, ta.selectionEnd);
    };
  }, []);

  const draftText = draft?.text;
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!pendingCaret || !ta || draftText !== pendingCaret.value) return;
    const { pos } = pendingCaret;
    pendingCaret = null;
    if (document.activeElement !== ta) ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
    // The caret is at the end of the last code line, which is the last (or
    // second to last) line of the value: scroll to the bottom to show it.
    ta.scrollTop = ta.scrollHeight;
  }, [draftText]);

  if (!draft) return null;

  // Ask's error can be `null` ("not an error", `questionErrorMessage`): nothing is said then.
  const errorText =
    error === null
      ? null
      : 'askError' in error
        ? questionErrorMessage('ask', error.askError, t)
        : 'headMoved' in error
          ? t('diff.editor.headMoved')
          : failureText(t, error.message, 'diff.editor.submitFailed', 'diff.editor.submitFailedPlain');
  const isReply = draft.replyToThreadId !== null;
  // Tabs only for a plain NEW draft (docs/design.md §41): a reply and an edit
  // are always comments.
  // A file draft has no tabs either: a question is about lines (Issue #801).
  const isNewDraft = !isReply && draft.commentId === null && draft.subject === 'line';
  const tabModes = isNewDraft && modes?.question ? modes : undefined;
  const mode = isNewDraft ? effectiveDraftMode(modes, draft.mode) : 'comment';
  const asking = mode === 'question';
  const rangeProblem = asking && draft.subject === 'line' ? questionRangeProblem(rows, draft.side, draft.line, draft.startLine, t) : null;
  const askProblem = asking
    ? (rangeProblem ?? askDisabledReason(draft.text, t) ?? (questionRunning ? t('diff.question.alreadyRunning') : null))
    : null;
  const submitting = sending;
  const disabled = disabledHint !== undefined;
  // A comment-mode draft where comments aren't allowed (the head is held, say)
  // is not sent as anything — it is not turned into a question either.
  const commentBlocked = isNewDraft && !asking && modes !== undefined && modes.question && !modes.comment;
  // A NEW file draft (Issue #801) has no Question to switch to: held means closed.
  const fileCommentBlocked =
    draft.subject === 'file' && !isReply && draft.commentId === null && modes !== undefined && !modes.comment;
  const canSubmit = !disabled && !submitting && draft.text.trim().length > 0 && askProblem === null && !commentBlocked && !fileCommentBlocked;
  // M4 段階 4b review fix (N1): includes the current range (if any), so
  // the "still the line you meant" warning names the same `L24–25` the
  // header itself shows once a range-drag has set one, rather than always
  // just the range's end.
  const linePos =
    draft.subject === 'file'
      ? t('diff.editor.thisFile')
      : draft.startLine !== null
      ? draft.side === 'left'
        ? `L${draft.startLine}–${draft.line} (base)`
        : `L${draft.startLine}–${draft.line}`
      : draft.side === 'left'
        ? `L${draft.line} (base)`
        : `L${draft.line}`;
  const sideClass =
    !bare && placement && side
      ? placement === 'inline'
        ? side === 'left'
          ? styles.inlineLeft
          : styles.inlineRight
        : side === 'left'
          ? styles.tailLeft
          : styles.tailRight
      : '';

  function insertSuggestion() {
    const ta = textareaRef.current;
    if (!ta || !suggestable) return;
    // Always appended at the end of the body (like GitHub), wherever the
    // caret was: focus, put the caret at the end (`setSelectionRange` also
    // scrolls it into view), and `execCommand` then inserts there.
    ta.focus();
    const len = ta.value.length;
    ta.setSelectionRange(len, len);
    const { text, cursor } = buildSuggestionInsert(ta.value, suggestable);
    // `execCommand` keeps the browser's undo stack (⌘Z takes the block back
    // out); it fires a real `input` event, so React's `onChange` runs. It
    // can be missing, throw or return false — then `setRangeText` plus a
    // bubbling `input` event does the same job: React's value tracker hasn't
    // seen the new value (`setRangeText` bypasses the property setter it
    // wraps), so it treats the event as a change and calls `onChange`.
    pendingCaret = { value: ta.value + text, pos: len + cursor };
    let done = false;
    try {
      done = document.execCommand('insertText', false, text);
    } catch {
      done = false;
    }
    if (!done) {
      ta.setRangeText(text, len, len, 'end');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // Also directly, for the case where no re-render follows (the layout
    // effect above then re-applies it after the commit that does).
    ta.setSelectionRange(len + cursor, len + cursor);
    ta.scrollTop = ta.scrollHeight;
    if (ta.value !== pendingCaret?.value) pendingCaret = null;
  }

  function submit() {
    if (!canSubmit || !draft) return;
    if (qc.isMutating(draftSendFilter(sessionId, draft)) > 0) return;
    setSubmitError(null);
    const body = draft.text;
    if (asking && draft.subject === 'line') {
      // Closing the draft is the hook's job too (`useAskQuestion`'s `onSuccess`).
      // A failure is the hook's to tell too (`onError` writes the draft's `submitError`).
      askQuestion.mutate({
        path: draft.path,
        side: draft.side,
        line: draft.line,
        start_line: draft.startLine ?? undefined,
        question: body,
        model,
      });
      return;
    }
    // No `onSuccess` here — closing the draft on success is the
    // mutation-hook-level job (see this component's own doc comment).
    if (draft.replyToThreadId !== null) {
      addReply.mutate({ threadId: draft.replyToThreadId, body: { body } });
    } else if (draft.commentId !== null && draft.editThreadId !== null) {
      // Both ids set: an edit of a published comment (spelled out so TypeScript narrows them).
      updateThreadComment.mutate({ threadId: draft.editThreadId, commentId: draft.commentId, body });
    } else if (draft.commentId !== null) {
      updateComment.mutate({ commentId: draft.commentId, body });
    } else {
      addComment.mutate(
        draft.subject === 'file'
          ? { path: draft.path, subject: 'file', body, draftMode: draft.mode }
          : {
              path: draft.path,
              side: draft.side,
              line: draft.line,
              start_line: draft.startLine ?? undefined,
              body,
              // The tab the draft is on as it is sent: a failure is told only while it is still there.
              draftMode: draft.mode,
              // Taken now: the draft may be closed or replaced while the send is in flight.
              fromQuestionThreadId: draft.fromQuestionThreadId,
            },
      );
    }
  }

  // The "Suggest change" button: the right end of the header line, or — a
  // reply has no header — a small right-aligned row of its own above the
  // textarea (only when the button shows).
  const suggestButton = suggestable && !asking ? (
    <IconButton
      size={20}
      className={styles.suggestBtn}
      label={t('diff.editor.suggestChange')}
      // Keeps the textarea's focus and selection (a click would blur it).
      onMouseDown={(e) => e.preventDefault()}
      onClick={insertSuggestion}
    >
      <FileDiffIcon />
    </IconButton>
  ) : null;
  const suggestRow = suggestButton && <div className={styles.suggestRow}>{suggestButton}</div>;

  // Issue #774: the `Comment` / `✦ Question` tabs at the head of a NEW
  // draft's header; only `✦ Question` where comments aren't allowed (a
  // `local_branch` session, a held head). The text is shared, so switching
  // keeps it. `onMouseDown` keeps the textarea's focus. Choosing a tab (by key too) bumps the draft's
  // `openedNonce`, so the textarea above takes the focus back, also when the disabled Comment tab
  // goes and `TabsLabel` takes its place: the focus does not fall to the body.
  // Comment can be shown without being usable (a stored comment draft whose
  // head got held): then its tab stays, disabled, selected, with the reason.
  const showCommentTab = tabModes !== undefined && (tabModes.comment || !asking);
  const tabs = tabModes ? (
    showCommentTab ? (
      <Tabs
        size="sm"
        keepFocus
        aria-label={t('diff.editor.draftType')}
        items={[
          {
            id: 'comment',
            label: t('common.comment'),
            disabled: !tabModes.comment,
            title: tabModes.comment ? undefined : t(tabModes.held ? 'diff.editor.commentHeld' : 'diff.editor.commentBlocked'),
          },
          { id: 'question', label: t('diff.question.label'), mark: true },
        ]}
        value={asking ? 'question' : 'comment'}
        onChange={setMode}
      />
    ) : (
      // Question is all there is: a label, not a lone tab.
      <TabsLabel mark>{t('diff.question.label')}</TabsLabel>
    )
  ) : null;

  const body = (
    <>
      <TextArea
        ref={setTextarea}
        className={styles.textarea}
        {...{ [COMMENT_EDITOR_ATTR]: '' }}
        // A field that brings itself into view when asked for again (`onOpen`) is left alone by the diff's own reveal (Issue #1585).
        {...(onOpen ? { 'data-draft-self-reveal': '' } : {})}
        value={draft.text}
        placeholder={isReply ? t('diff.editor.placeholderReply') : asking ? t('diff.editor.placeholderQuestion') : t('diff.editor.placeholderComment')}
        {...emoji.textareaProps}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (emoji.onKeyDown(e)) return;
          if (e.key === 'Escape') {
            e.stopPropagation();
            close();
          } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            submit();
          }
        }}
      />
      {emoji.popup}
      {errorText !== null && <div className={`${styles.eline} ${styles.elineDanger}`}>{errorText}</div>}
      {/* Ask's own reason when it can't be sent (a range across hunks, an
          over-long question). */}
      {errorText === null && commentBlocked && (
        <div className={`${styles.eline} ${styles.elineWarn}`}>
          {t(modes?.held ? 'diff.editor.commentHeld' : 'diff.editor.commentBlocked')}
        </div>
      )}
      {errorText === null && fileCommentBlocked && (
        <div className={`${styles.eline} ${styles.elineWarn}`}>
          {t(modes?.held ? 'diff.editor.fileCommentHeld' : 'diff.editor.fileCommentBlocked')}
        </div>
      )}
      {errorText === null && askProblem !== null && (
        <div className={`${styles.eline} ${styles.elineWarn}`}>{askProblem}</div>
      )}
      {/* M4 段階 4b review fix (N1): a reply isn't anchored to a line at
          all (`replyToThreadId !== null`), and an edit (`commentId !== null`)
          keeps its comment's position, so a refresh moving the diff around
          has nothing for this warning to say about either: only a NEW draft. */}
      {errorText === null && !disabled && !isReply && draft.commentId === null && draft.subject === 'line' && draft.refreshedSinceOpened && (
        <div className={`${styles.eline} ${styles.elineWarn}`}>
          {t('diff.editor.refreshed', { pos: linePos })}
        </div>
      )}
      {errorText === null && showRangeHint && (
        <div className={styles.rangeHint}>{t('diff.editor.rangeHint')}</div>
      )}
      <ButtonRow
        className={styles.ebar}
        start={
          <span className={styles.ebarHint}>
            {disabled ? disabledHint : (infoHint ?? t(asking ? 'diff.hint.ask' : 'common.hintSubmit', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' }))}
          </span>
        }
      >
        {asking && <QuestionModelSelect value={model} onChange={setModel} disabled={submitting} />}
        <Button size="sm" onClick={close}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" size="sm" disabled={!canSubmit} onClick={submit}>
          {asking ? t('diff.question.ask') : t('common.submit')}
        </Button>
      </ButtonRow>
    </>
  );

  if (bare) {
    return (
      <div className={styles.bareEditor} data-draft-root="">
        {position !== undefined ? (
          <div className={styles.chead}>
            {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
            <span className={styles.pos}>{position}</span>
            {suggestButton}
          </div>
        ) : (
          suggestRow
        )}
        {body}
      </div>
    );
  }

  return (
    <div className={`${styles.card} ${sideClass}`} data-draft-root="">
      {position !== undefined || sideMark || tabs ? (
        <div className={`${styles.chead} ${tabs ? styles.cheadTabs : ''}`}>
          {tabs}
          {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
          {position !== undefined && <span className={styles.pos}>{position}</span>}
          {suggestButton}
        </div>
      ) : (
        suggestRow
      )}
      {body}
    </div>
  );
}
