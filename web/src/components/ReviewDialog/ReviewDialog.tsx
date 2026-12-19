import { useMemo, useRef, useState } from 'react';

import {
  useFiles,
  useReviewInfo,
  useSession,
  useSubmitReview,
  useReviewThreads,
} from '../../api/queries';
import type { ReviewEvent } from '../../api/types';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import type { Key } from '../../i18n/en';
import { buildFileTree, flattenFiles } from '../../lib/fileTree';
import { pendingListItems } from '../../lib/pendingComments';
import { isMac } from '../../lib/platform';
import { canSubmit, defaultKind, infoLines, placeholderFor } from '../../lib/reviewDialog';
import type { InfoLine, InfoLineTone } from '../../lib/reviewDialog';
import { useJumpTo } from '../../lib/useJumpTo';
import { useAppStore } from '../../store';
import { isEmojiCompletionOpen } from '../EmojiCompletion/isEmojiCompletionOpen';
import { useEmojiCompletion } from '../EmojiCompletion/useEmojiCompletion';
import { PendingComments } from './PendingComments';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { TextArea } from '../Field/TextArea';
import styles from './ReviewDialog.module.css';

/** The three kinds, left to right — same order GitHub's own review UI uses
 * (docs/design.md §16 "レビュー送信" "見た目"). */
const KIND_ORDER: ReviewEvent[] = ['comment', 'approve', 'request_changes'];

const KIND_LABEL: Record<ReviewEvent, Key> = {
  comment: 'review.kind.comment',
  approve: 'review.kind.approve',
  request_changes: 'review.kind.request_changes',
};

/** Where an unsaved comment editor was open when the dialog opened. Kept as data: the line that says
 * so is worded when drawn, in the language of that moment. */
interface UnsavedLocation {
  path: string;
  /** The line, or `null` for a comment on the file. */
  line: number | null;
}

function unsavedLocationText(loc: UnsavedLocation, t: T): string {
  return loc.line === null ? t('review.unsavedFile', { path: loc.path }) : t('review.unsavedLine', { path: loc.path, line: loc.line });
}

/** `ReviewEvent` -> the dialog's own `data-kind` attribute value (identity
 * — unlike `PartySnake`'s `"cr"` abbreviation, `ReviewDialog.module.css`'s
 * selectors just use the wire value directly). Kept as an explicit map
 * anyway so the CSS attribute selectors have one obvious place to look up
 * rather than an implicit "it's just `event`". */
const DATA_KIND: Record<ReviewEvent, string> = {
  approve: 'approve',
  request_changes: 'request_changes',
  comment: 'comment',
};

/** The Submit button's tone follows the chosen kind, as the selected kind tab does (docs/design.md §46). */
const SUBMIT_TONE = { approve: 'ok', request_changes: 'danger', comment: 'accent' } as const satisfies Record<ReviewEvent, string>;

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** A small stroked glyph per info-line tone — `ok` a check, `warn`/`danger`
 * an exclamation, `info`/`muted` an "i" in a circle — copied from the
 * approved mock's own inline `icons` object. */
function ToneIcon({ tone }: { tone: InfoLineTone }) {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    'aria-hidden': true,
  };
  switch (tone) {
    case 'ok':
      return (
        <svg {...common}>
          <path d="M3 8.5l3 3 7-7" strokeLinejoin="round" />
        </svg>
      );
    case 'warn':
    case 'danger':
      return (
        <svg {...common}>
          <path d="M8 3v6" />
          <circle cx="8" cy="12.3" r="0.5" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'info':
    case 'muted':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6" />
          <path d="M8 7v4" />
          <circle cx="8" cy="5" r="0.5" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

function toneClass(tone: InfoLineTone): string {
  switch (tone) {
    case 'ok':
      return styles.lineOk;
    case 'warn':
      return styles.lineWarn;
    case 'danger':
      return styles.lineDanger;
    case 'info':
      return styles.lineInfo;
    case 'muted':
      return styles.lineMuted;
  }
}

/**
 * The `r`-triggered review-submission dialog (docs/design.md §16 "レビュー
 * 送信"). Reads/writes `reviewOpen` directly from `useAppStore`, like
 * `HelpOverlay` reads `helpOpen` — `App.tsx` renders `<ReviewDialog />`
 * unconditionally, this renders `null` for the dialog itself while closed.
 *
 * All the decision logic (which info lines to show, whether Submit is
 * enabled, the placeholder, the default kind) lives in `lib/reviewDialog.ts`
 * — this component only renders what those pure functions return.
 */
export function ReviewDialog() {
  const reviewOpen = useAppStore((s) => s.reviewOpen);
  const setReviewOpen = useAppStore((s) => s.setReviewOpen);
  const sessionId = useAppStore((s) => s.selectedSessionId);
  // M4 段階 5 追補 (#41): Party Snake itself now lives in the store
  // (`partySnake`/`PartySnakeHost`, docs/design.md §16 "Party Snake") —
  // this just triggers a play on a successful submit, same as
  // `ConversationComposer` does for a posted comment.
  const playPartySnake = useAppStore((s) => s.playPartySnake);
  const setApproveCloseCandidate = useAppStore((s) => s.setApproveCloseCandidate);
  const t = useT();

  const sessionQuery = useSession(sessionId ?? undefined);
  const filesQuery = useFiles(sessionId ?? undefined);
  // The file tree's order (the sidebar's, `SearchBar`'s), not the flat list's.
  const fileOrder = useMemo(() => flattenFiles(buildFileTree(filesQuery.data ?? [])).map((f) => f.path), [filesQuery.data]);
  const reviewQuery = useReviewInfo(sessionId ?? undefined, reviewOpen);
  const submitMutation = useSubmitReview();
  // Issue #767 (docs/design.md §16 "送信前の pending のコメントの一覧"): the
  // dialog reads the threads itself on every open, under its own key — never
  // into the cache the diff column places threads from.
  const threadsQuery = useReviewThreads(sessionId ?? undefined, reviewOpen && sessionQuery.data?.kind.type === 'pull_request');
  const { jumpTo } = useJumpTo(sessionId ?? undefined);

  const [selectedEvent, setSelectedEvent] = useState<ReviewEvent>(defaultKind(null));
  // The body is a per-session draft in the store (docs/design.md §24
  // "サマリーのレポート"): it survives closing and is cleared by a successful
  // submit (`useSubmitReview`), not by opening.
  const body = useAppStore((s) => (sessionId === null ? '' : (s.reviewDrafts[sessionId] ?? '')));
  const setReviewDraft = useAppStore((s) => s.setReviewDraft);
  const setBody = (text: string) => {
    if (sessionId !== null) setReviewDraft(sessionId, text);
  };
  // The refusal's own message; `''` when the failure had none (worded as `common.submissionFailed`).
  const [submitError, setSubmitError] = useState<string | null>(null);
  // M4 段階 3b (docs/design.md §16 "行コメント"): where a comment editor
  // with unsaved text was open at the MOMENT this dialog opened (e.g.
  // "internal/store/memory.go L8"), or `null` — read once, via
  // `useAppStore.getState()` rather than a live `useAppStore((s) =>
  // ...)` subscription, in the same closed -> open adjustment (made while
  // rendering, below) that resets `selectedEvent`/`submitError` (the body is
  // a stored draft and is not reset): the warning line shouldn't
  // flicker on/off as the reader keeps typing in that editor (or opens/
  // closes it) while this dialog sits open.
  const [unsavedCommentLocation, setUnsavedCommentLocation] = useState<UnsavedLocation | null>(null);

  // `dataUpdatedAt` of the threads when this open began, and whether the
  // pending list is unfolded — both reset on the closed -> open edge below. The
  // threads data is this open's once a read lands after that (`dataUpdatedAt`
  // is past `updatedBeforeOpen`; the previous open's data lingers in the cache,
  // the dialog staying mounted). Compared with the baseline rather than a
  // `Date.now()` taken at the open, which would be an impure call in render.
  const [updatedBeforeOpen, setUpdatedBeforeOpen] = useState(0);
  const [pendingOpen, setPendingOpen] = useState(false);
  // Whether it has been closed since mounting: before that no earlier open's data can exist
  // (a dialog that mounts already open, as in Storybook, has only what was seeded).
  const [closedOnce, setClosedOnce] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const emoji = useEmojiCompletion(textareaRef, body);
  const submitButtonRef = useRef<HTMLButtonElement>(null);

  // Resets the dialog's own transient state each time it opens — the
  // previous open's kind/error must not leak into a fresh one (the body is
  // a stored draft and is deliberately kept). Also captures
  // and restores focus (same pattern as `HelpOverlay`), but focuses the
  // TEXTAREA, not the dialog box — the mock does this too, and it means a
  // page shortcut key (`j`/`k`/`?`/...) can't act underneath the modal the
  // instant it opens, since the reader is already somewhere that counts as
  // a typing target.
  // The state resets happen while rendering (the documented "adjust state
  // when a prop changes" pattern), on the closed -> open edge; the effect
  // below only does the focus handling.
  const [wasOpen, setWasOpen] = useState(false);
  if (reviewOpen !== wasOpen) {
    setWasOpen(reviewOpen);
    if (reviewOpen) {
      setSelectedEvent(defaultKind(null));
      setSubmitError(null);
      setUpdatedBeforeOpen(closedOnce ? threadsQuery.dataUpdatedAt : 0);
      setPendingOpen(false);
      const draft = useAppStore.getState().commentDraft;
      setUnsavedCommentLocation(
        draft !== null && draft.mode === 'comment' && draft.text.trim().length > 0
          ? { path: draft.path, line: draft.subject === 'file' ? null : draft.line }
          : null,
      );
    } else {
      setClosedOnce(true);
    }
  }
  /** Ctrl/Cmd+Enter submits; an open emoji list takes the Escape (it closes, the dialog stays; §19). */
  function handleKeyDown(e: KeyboardEvent): boolean {
    // The emoji candidates take this Esc (they close, the dialog stays), and Tab (it picks one).
    if (e.key === 'Escape' || (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      return isEmojiCompletionOpen(e.target);
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.stopImmediatePropagation();
      e.preventDefault();
      submitButtonRef.current?.click();
      return true;
    }
    return false;
  }

  if (!reviewOpen) return null;

  // `isFetching` (not just `isPending`) matters here: `ReviewDialog` stays
  // mounted across a close (see the component doc above), so `useReviewInfo`
  // never loses its observer and its last-fetched `data` lingers in the
  // cache even while `reviewOpen` is false. Re-opening re-enables the query
  // and starts a background refetch of that stale snapshot — `isPending`
  // alone would stay `false` throughout (there IS cached data, just stale),
  // so without `isFetching` too, `info` below would briefly serve last
  // open's answer (wrong `head_matches`/`pending`/etc.) until the refetch
  // resolves. Treating that refetch as `loading` too keeps `info` (and
  // everything derived from it — `canSubmit`, the info lines) `null` until
  // a fresh answer is actually in.
  const loading = reviewOpen && (reviewQuery.isPending || reviewQuery.isFetching || filesQuery.isPending);
  const info = loading ? null : (reviewQuery.data ?? null);
  const errorMessage = reviewQuery.error?.message ?? null;
  // GitHub refuses Approve/Request changes on your own pull request — the
  // dialog forces Comment regardless of `selectedEvent` whenever this is
  // known true (docs/design.md §16 "レビュー送信" "ダイアログ"), not just as
  // the initial default.
  const event: ReviewEvent = info?.own_pull_request ? 'comment' : selectedEvent;
  const progress = { viewed: filesQuery.data?.filter((f) => f.viewed).length ?? 0, total: filesQuery.data?.length ?? 0 };
  const pendingCommentCount = info?.pending?.comment_count ?? 0;
  // This open's read, once it has landed: it stays (a refetch while open keeps
  // the list on screen), while the previous open's data does not show.
  const threadsInfo = threadsQuery.data && threadsQuery.dataUpdatedAt > updatedBeforeOpen ? threadsQuery.data : undefined;
  const pendingItems = threadsInfo ? pendingListItems(threadsInfo.threads, fileOrder) : [];
  const pendingList = threadsInfo ? pendingItems.length : threadsQuery.isError && !threadsQuery.isFetching ? 'failed' : 'loading';
  const lines = loading
    ? [{ tone: 'muted' as const, text: t('common.checkingPullRequest') }]
    : infoLines({
        loading: false,
        error: errorMessage,
        info,
        progress,
        submitError: submitError === null ? null : submitError === '' ? t('common.submissionFailed') : submitError,
        unsavedCommentLocation: unsavedCommentLocation === null ? null : unsavedLocationText(unsavedCommentLocation, t),
        pendingList,
        t,
      });

  const submitAllowed = canSubmit({ info, submitting: submitMutation.isPending, event, body });

  function selectKind(kind: ReviewEvent, disabled: boolean) {
    if (disabled) return;
    setSelectedEvent(kind);
  }

  async function handleSubmit() {
    if (!submitAllowed || sessionId === null) return;
    setSubmitError(null);
    const sid = sessionId;
    try {
      await submitMutation.mutateAsync({ sessionId: sid, event, body });
      setReviewOpen(false);
      // Docs/design.md §16 「Approve の後のセッションの片付け」: set before the play:
      // `PartySnakeHost` reads the candidate when the play ends.
      if (event === 'approve') setApproveCloseCandidate(sid);
      playPartySnake(event);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '');
    }
  }

  const session = sessionQuery.data;
  // A heading closes the dialog and jumps (the body draft stays in the store).
  function jumpFromList(path: string, decl: string | null) {
    setReviewOpen(false);
    jumpTo(path, decl);
  }
  const prNumber = session?.kind.type === 'pull_request' ? session.kind.number : null;

  return (
    <>
      {reviewOpen && (
        <Dialog
          // The frame tints by the selected kind (`ReviewDialog.module.css`).
          frameData={{ kind: DATA_KIND[event] }}
          title={
            <>
              {prNumber !== null && <span className={styles.num}>{t('common.prNumber', { n: prNumber })}</span>}
              {' '}
              {session?.title ?? ''}
              {session && <span className={styles.sha}> @ {shortSha(session.head_sha)}</span>}
            </>
          }
          className={styles.dialog}
          initialFocus={textareaRef}
          onClose={() => setReviewOpen(false)}
          onKeyDown={handleKeyDown}
        >
          <div className={styles.infoLines}>
            {loading ? (
              <div className={`${styles.line} ${toneClass('muted')}`}>
                <span className={styles.spin} aria-hidden="true" />
                <span>{t('common.checkingPullRequest')}</span>
              </div>
            ) : (
              lines.map((line: InfoLine, i: number) => (
                <div key={i} className={`${styles.line} ${toneClass(line.tone)}`}>
                  <ToneIcon tone={line.tone} />
                  <span>{line.text}</span>
                </div>
              ))
            )}
          </div>

          <div className={styles.events}>
            {KIND_ORDER.map((kind) => {
              const disabled = info?.own_pull_request === true && kind !== 'comment';
              const selected = kind === event;
              return (
                <label
                  key={kind}
                  data-kind={DATA_KIND[kind]}
                  className={[
                    styles.eventLabel,
                    selected ? styles.eventLabelSelected : '',
                    disabled ? styles.eventLabelDisabled : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  title={disabled ? t('review.kindDisabled') : ''}
                >
                  <input
                    type="radio"
                    name="review-event"
                    value={kind}
                    checked={selected}
                    disabled={disabled}
                    onChange={() => selectKind(kind, disabled)}
                    className={styles.eventInput}
                  />
                  {t(KIND_LABEL[kind])}
                </label>
              );
            })}
          </div>

          <TextArea
            ref={textareaRef}
            className={styles.textarea}
            value={body}
            {...emoji.textareaProps}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              emoji.onKeyDown(e);
            }}
            placeholder={placeholderFor(event, pendingCommentCount, t)}
          />
          {emoji.popup}

          {threadsInfo && pendingItems.length > 0 && sessionId !== null && session && (
            <PendingComments
              sessionId={sessionId}
              items={pendingItems}
              position={{ headMatches: threadsInfo.head_sha === session.head_sha, sessionHead: session.head_sha }}
              open={pendingOpen}
              onToggle={() => setPendingOpen((o) => !o)}
              onJump={jumpFromList}
            />
          )}

          <ButtonRow
            className={styles.actions}
            start={<span className={styles.kbdHint}>{t('common.hintSubmit', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}
          >
            <Button
              variant="primary"
              tone={SUBMIT_TONE[event]}
              ref={submitButtonRef}
              disabled={!submitAllowed}
              onClick={() => void handleSubmit()}
            >
              {t('common.submit')}
            </Button>
          </ButtonRow>
        </Dialog>
      )}
    </>
  );
}
