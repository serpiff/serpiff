import { useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';

import { callMarksByLine as callMarksByLineOf, reuseCallMarks } from '../../lib/callMarks';
import { findCommentEl } from '../../lib/commentDom';
import { keys, useCallMarks, useCallMarksActive, useFileDiff, useLspLanguageId, useRenderedDiff, useSetFileState, useSinceViewedDiff, useThreads } from '../../api/queries';
import type { CheckAnnotation, DeclEntry, DiffRow, FileEntry, FileThread, LineThread } from '../../api/types';
import { commentableRows, draftPositionLabel, filePositionLabel, fileThreadsOf, isPublishedOutdated, isRowFoldedOrHidden, isRowGoneForReleasedDraft, activeSinceViewedKeys, lineRowIndex, lineThreadsOf, pendingOf, placeThreads } from '../../lib/comments';
import { draftDiffHiddenHint, draftLineFoldedHint, draftLineGoneHint, draftLostHint } from '../../lib/draftHints';
import { lostDraftKind, type LostDraftKind } from '../../lib/lostDraft';
import { willViewingFlipFileViewed } from '../../lib/decls';
import { formatBytes, largestImageBytes } from '../../lib/bytes';
import { estimateDisplayedRows } from '../../lib/estimateRows';
import { annotationRowIndex } from '../../lib/checks';
import { useFileAnnotations, useFileBoundAnnotations } from '../../lib/useSessionAnnotations';
import { fileDomId } from '../../lib/domId';
import { imageBlobPaths } from '../../lib/imageBlobPaths';
import { isForceShown } from '../../lib/forceShown';
import { imageDiffBodyMode, isLfsFallback } from '../../lib/imageDiffMode';
import { isMarkdownPath, isRenderedMarkdownView, isSvgPath } from '../../lib/paths';
import { parseRenderedUnitKey, placeRenderedDraft, placeRenderedThreads, renderedRowFoldedOrHidden } from '../../lib/renderedComments';
import { alignUnderHeader } from '../../lib/scrollAlign';
import { alignUnlessVisible } from '../../lib/scrollReveal';
import { hasSinceViewedCandidate as isSinceViewedCandidate, sinceViewedHeadMatches, sinceViewedStillLoading } from '../../lib/sinceViewed';
import { unifiedSideMarks, unifiedTailOrder } from '../../lib/unified';
import { useFlash } from '../../lib/useFlash';
import { useCancelUnservableDeclExpand } from '../../lib/useCancelUnservableDeclExpand';
import { canFoldAll, collapsedFolds, expandedFolds, foldAllMode, foldUnits } from '../../lib/foldAll';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { snapshotNoteRange } from '../../lib/worktreeNoteLines';
import { useWorktreeNotes } from '../../lib/worktreeNotesContext';
import { diffDraftOfKind, EMPTY_DECL_FOLDS, sinceViewedUnitKey, useAppStore, useSelectionFor, selectRendered, selectShownDiffLayout } from '../../store';
import type { FileCommentDraft, LineCommentDraft } from '../../store';
import { Button } from '../Button/Button';
import { Chevron } from '../Chevron/Chevron';
import { useSearchContext } from '../Search/searchContextValue';
import { canAskFile, type CommentModes } from '../../lib/questions';
import { CommentEditor } from './CommentEditor';
import commentStyles from './Comment.module.css';
import { FileHeader } from './FileHeader';
import type { CallMarksHeaderState } from './CallMarksStatus';
import { langDisplayName } from '../../lib/langDisplayName';
import { ESTIMATED_HEIGHT_ATTR } from '../../lib/estimatedHeight';
import styles from './FileDiffSection.module.css';
import { ImageDiff } from './ImageDiff';
import { RenderedDiff } from './RenderedDiff';
import { FALLBACK_HEADER_HEIGHT_PX } from '../../lib/diffPosition';
import { ROW_HEIGHT, SplitDiff } from './SplitDiff';
import { ThreadCard } from './ThreadCard';

const NO_KEYS: ReadonlySet<string> = new Set();
/** A stable empty array, reused so `placedThreads?.tail ?? EMPTY_TAIL`
 * doesn't hand a fresh `[]` (and so a fresh dependency identity) to a
 * `useMemo` on every render before `placedThreads` itself is ready. */
const EMPTY_TAIL: LineThread[] = [];
/** Likewise for a tail `ThreadCard`'s `rows` before the file's diff has loaded. */
const EMPTY_ROWS: DiffRow[] = [];
const NO_FILE_THREADS: FileThread[] = [];
/** No annotation binds to a forced file's rows. */
const NONE: CheckAnnotation[] = [];

interface Props {
  sessionId: number;
  entry: FileEntry;
  /** `h` would hide this file, and it is drawn only because it holds the draft (docs/design.md §16 "畳んだファイル・`h` の下書き"): the
   * section is drawn as a folded file even when its entry is not collapsed (the header and the draft's thread and editor only). */
  keptForDraft?: boolean;
  scrollElRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  /** A callback ref onto this file's own outer `.section` element — passed
   * by `DiffView` ONLY for whichever file is currently last, to measure
   * its real rendered height for the pane's trailing spacer (see that
   * file's own comment on the spacer for why the LAST card's real height,
   * not a fixed guess, is what the spacer needs). Left `undefined` for
   * every other file — same callback-ref convention as `headerRef` below. */
  sectionRef?: (el: HTMLDivElement | null) => void;
  /** M4 段階 3b review fix: passed down from `DiffView`'s own `SessionInfo`
   * (`info.kind.type === 'pull_request'`) rather than this component (or
   * `SplitDiff`) each calling `useSession` a second time just to re-derive
   * it — `DiffView` already has it loaded. */
  isPullRequest: boolean;
  /** `SessionInfo.remote_head != null` — see docs/design.md §16 "スレッド"
   * (the poller's hold). Only `SplitDiff` actually needs this (to hide the
   * "+"), but it's simplest to thread it through here alongside the other
   * two rather than have `SplitDiff` reach past this component for it. */
  commentsHeld: boolean;
  /** Issue #774 (docs/design.md §41): whether the session takes questions at
   * all — not a commit's read-only diff. The file's own eligibility
   * (`canAskFile`) is judged here. Omitted means `false`. */
  questionsAllowed?: boolean;
  /** This session's own tracked `head_sha` (`SessionInfo.head_sha`) — both
   * this component and `SplitDiff` compare it against `useThreads`'s own
   * `head_sha` THEMSELVES (`threadsQuery.data.head_sha === sessionHeadSha`)
   * rather than trusting a server-side `head_matches` field (`ThreadsInfo`
   * has none — see that type's own doc); the client always has a more
   * current `head_sha` on hand to compare against (M4 段階 3b review fix). */
  sessionHeadSha: string;
  /** Issue #109 a4 (docs/design.md §19 "ファイル内の相対 URL") — only
   * `RenderedDiff` actually uses these (a resolved relative link/image-
   * wrapping link's GitHub blob URL), passed down from `DiffView`'s own
   * `SessionInfo`/`useRepos()` the same way `sessionHeadSha` above is. */
  repo: { owner: string; name: string } | null;
  baseSha: string;
  /** docs/design.md §105: the paths `DiffView`'s shell observer has just made real (the observer has already found them near
   * the viewport). A `FileDiffBody` that mounts in that same commit starts with the fetch latch set instead of waiting for its
   * own observer (a quick scroll would pass it first and leave it unfetched at its estimated height); `DiffView` empties the
   * set right after the commit, so a body that mounts later (a collapsed file opened, `h`) waits as before. A ref object,
   * so this prop is stable (`memo` holds) and costs no render. */
  nearStart?: RefObject<Set<string>>;
}

/**
 * One file's section in the diff pane: a sticky header plus, when expanded,
 * its split diff. "Expanded" is directly derived from server state
 * (`entry.collapsed`) rather than tracked separately, so refreshing the
 * page or another tab toggling it stays in sync.
 *
 * `collapsed` and `viewed` are intentionally kept in sync: checking Viewed
 * also collapses the section (so it behaves like GitHub's "Viewed"
 * checkbox), and the explicit collapse toggle stays independently usable
 * for a file the user hasn't marked viewed yet. Without pairing them, a
 * viewed file could never be re-expanded via the collapse toggle, since
 * `viewed || collapsed` would still be true.
 *
 * The file's diff is only fetched (`useFileDiff`'s `enabled`) while expanded
 * AND (once its section has come within `400px` of the pane's visible area
 * — `FileDiffBody`'s `nearViewport`, IntersectionObserver-gated — OR it's
 * the file just navigated to, which fetches immediately) — see that
 * function's doc comment.
 */
export const FileDiffSection = memo(function FileDiffSection({
  sessionId,
  entry,
  scrollElRef,
  contentRef,
  sectionRef,
  isPullRequest,
  commentsHeld,
  questionsAllowed = false,
  sessionHeadSha,
  repo,
  baseSha,
  nearStart,
  keptForDraft = false,
}: Props) {
  const t = useT();
  // Destructured to `mutate` itself (a stable function reference from
  // TanStack Query), not the whole mutation object — `onToggleDeclViewed`
  // below is `useCallback`'d specifically so `SplitDiff`'s rows can stay
  // memoized, which only holds if its dependency here is a reference that
  // doesn't change every render the way the mutation object itself does
  // (same convention as `App.tsx`'s `KeyboardNav`).
  const { mutate: setFileState } = useSetFileState(sessionId);
  // A Viewed file `h` would hide that is kept only for the draft is drawn as a folded one, whatever its `collapsed` says.
  const expanded = !entry.collapsed && !keptForDraft;
  // M4 段階 3b: needed only for `isRowFoldedOrHidden` below (a comment/
  // draft on a row hidden by the `h` toggle is treated the same as one
  // inside a collapsed declaration) — see that function's own doc.
  const hideViewed = useAppStore((s) => s.hideViewed);
  // M4 "Markdown" k3 (#37, docs/design.md §19 "レンダー差分"): the
  // session-wide rendered/raw toggle, and whether THIS file is even
  // Markdown at all — `isMarkdown` gates both `FileHeader`'s own toggle
  // button and which body component renders below (`FileDiffBody` picks
  // `RenderedDiff` vs. the ordinary `SplitDiff` pipeline).
  const renderedMode = useAppStore(selectRendered);
  const setRendered = useAppStore((s) => s.setRendered);
  const isMarkdown = isMarkdownPath(entry.path);
  // #108 ("差分で画像ファイルを画像として表示する"): the SVG counterpart of the
  // two lines above — its own, SEPARATE app-wide toggle (`store.ts`'s
  // `svgRendered`; see that field's own doc for why it isn't the same
  // setting as Markdown's `rendered`). Only feeds `FileHeader` here (the
  // toggle button itself); `FileDiffBody` below reads `svgRendered` from
  // the store directly rather than threading it through this component's
  // own props, since (unlike Markdown's rendered view) an SVG's image
  // rendering reuses the SAME `/diff` fetch `FileDiffBody` already has —
  // no separate top-level branch/fetch the way `RenderedDiff` needs.
  const isSvg = isSvgPath(entry.path);
  const svgRendered = useAppStore((s) => s.svgRendered);
  const setSvgRendered = useAppStore((s) => s.setSvgRendered);

  // Issue #161 (docs/design.md §21 "Storybook"), widened in stage 3
  // ("コンポーネントとペアの story"): the `Stories` toggle opens (or closes) the
  // ONE shared dock below the diff pane (`components/DiffView/
  // StorybookDock.tsx`) for THIS file's `stories_path` — its own path if
  // it's itself a story file, or its paired story's path if it's a
  // component with one (`entry.stories_path` is `undefined` for anything
  // else, so `hasStories` gates the button the same way `isStoryFilePath`
  // used to). It never replaces this file's own diff body, so nothing else
  // in this component needs to branch on it. `storybookPanelPath`
  // (`store.ts`) holds at most one path at a time; this header's own toggle
  // reads as "on" exactly when its `stories_path` is the one currently
  // showing — docs/design.md §21 stage 3: "両方に差分があれば両方緑".
  const storiesPath = entry.stories_path ?? null;
  // Not from outside (§94): the Storybook routes are not served.
  const canStories = useCan('stories');
  const hasStories = storiesPath !== null && canStories;
  const storybookPanelPath = useAppStore((s) => s.storybookPanelPath);
  const setStorybookPanelPath = useAppStore((s) => s.setStorybookPanelPath);
  const storiesOn = hasStories && storybookPanelPath === storiesPath;

  // docs/design.md §20 "検索": counts/highlighting only
  // show "バーが開いていて検索語があり一致があるときだけ" — `open` has to be
  // checked explicitly here (not just relying on `fileMatchCount` being `0`
  // for an empty query): `lib/useSearch.ts`'s own `column` keeps answering
  // from the last fetched diff even after the bar closes (`searchQuery`
  // itself isn't cleared on close either — `store.ts`'s `closeSearch`'s own
  // doc), which would otherwise leave this badge showing after Esc/×
  // closed it.
  const searchCtx = useSearchContext();
  const matchCount = searchCtx.open ? searchCtx.fileMatchCount(entry.path) : 0;

  // M4 段階 4b (docs/design.md §16 "スレッド"): this file's own threads —
  // for `FileHeader`'s counts (below, once `fileDiffCache` is available
  // too — see the block after it) and the tail block (`CommentsTail`, now
  // a plain prop-driven component: everything it needs is computed once,
  // here, rather than it re-fetching/re-deriving the same things
  // independently). `useThreads` stays self-fetched (TanStack Query
  // dedupes the identical key — the same trick `useLspStatus` already
  // relies on being called per-file) even though `useSession` no longer is
  // (see this component's own `Props` doc on
  // `isPullRequest`/`commentsHeld`/`sessionHeadSha`).
  const threadsQuery = useThreads(sessionId, isPullRequest);
  // Issue #774: the tabs a NEW draft's editor offers on this file — the same
  // two judgements `SplitDiff` / `RenderedDiff` make for the "+".
  // The narrow screen (§92) and a remote connection (§94) have no Questions: no tab, no Ask. A session that is not a pull request can then
  // neither comment nor ask, so it gets no "+" and no line selection (`SplitDiff`'s `plusAllowed`).
  const canAsk = useCan('ask');
  const askAllowed = questionsAllowed && canAskFile(entry) && canAsk;
  const commentModes = useMemo<CommentModes>(
    () => ({
      comment: isPullRequest && !commentsHeld && !threadsQuery.isError,
      question: askAllowed,
      held: isPullRequest && commentsHeld,
    }),
    [isPullRequest, commentsHeld, threadsQuery.isError, askAllowed],
  );
  // M4 段階 3b review fix: compared client-side against this session's own
  // tracked head, not a server-side `head_matches` (`ThreadsInfo` has none
  // at all — see `Props.sessionHeadSha`).
  const commentsHeadMatches = threadsQuery.data ? threadsQuery.data.head_sha === sessionHeadSha : true;
  const pathThreads = useMemo(
    () => threadsQuery.data?.threads.filter((t) => t.path === entry.path) ?? [],
    [threadsQuery.data, entry.path],
  );
  // Issue #801: the file's own threads (`subject: 'file'`) live in the "File
  // comments" section under the header; everything below that places a
  // thread on a row, in a tail or in "Outdated" works on the line ones only.
  const lineThreads = useMemo(() => lineThreadsOf(pathThreads), [pathThreads]);
  const fileLevelThreads = useMemo(() => fileThreadsOf(pathThreads), [pathThreads]);
  const hideComments = useAppStore((s) => s.hideComments);
  // Notes (§103) are the Develop changes' own: a note's draft is not drawn in Review, nor a comment's in the Develop changes.
  const notesCtx = useWorktreeNotes();
  const notesOn = notesCtx !== null;
  const noteShown = snapshotNoteRange(notesCtx?.range ?? 'branch');
  const commentDraft = useAppStore((s) => diffDraftOfKind(s.commentDraft, notesOn, noteShown, notesCtx?.unpushedGone ?? false));
  const pathDraft = commentDraft && commentDraft.path === entry.path ? commentDraft : null;
  const draftForFile = pathDraft?.subject === 'line' ? pathDraft : null;
  const fileLevelDraft = pathDraft?.subject === 'file' ? pathDraft : null;
  // The file thread with an open reply / edit editor (it stays visible under `c`).
  const editingFileThreadId =
    fileLevelDraft === null
      ? null
      : (fileLevelDraft.replyToThreadId ??
        fileLevelThreads.find((t) => t.comments.some((c) => c.id === fileLevelDraft.commentId))?.id ??
        null);
  // A NEW "Comment on this file" draft (an edit / reply renders inside its
  // thread's own card).
  const newFileLevelDraft =
    fileLevelDraft !== null && fileLevelDraft.commentId === null && fileLevelDraft.replyToThreadId === null
      ? fileLevelDraft
      : null;
  // M4 段階 4b review fix (S3): see `store.ts`'s own doc on `threadFolds`
  // for why this lives there rather than as local state here or in
  // `SplitDiff.tsx`.
  const threadFolds = useAppStore((s) => s.threadFolds);
  const setThreadFolded = useAppStore((s) => s.setThreadFolded);
  // docs/design.md §20 "検索" 段階 2a "b3"/"s5": `CommentsTail`'s own manual
  // collapse, lifted out of that component's local state — see `store.ts`'s
  // own doc on `tailFolds` for why: it survives a `CommentsTail` remount
  // (a display-mode switch) within the session, and `lib/useSearch.ts` needs
  // to see it to decide whether a tail-placed comment match is currently
  // displayed, even for a file whose tail block isn't mounted right now.
  const tailFolds = useAppStore((s) => s.tailFolds);
  const setTailFolded = useAppStore((s) => s.setTailFolded);
  // Issue #42: the "Outdated" block's own open state — closed unless set
  // (the opposite default to `tailFolds`; see `store.ts`'s `outdatedOpen`).
  const outdatedOpen = useAppStore((s) => s.outdatedOpen);
  const setOutdatedOpen = useAppStore((s) => s.setOutdatedOpen);
  const markLanded = useAppStore((s) => s.markLanded);
  const openFileCommentDraft = useAppStore((s) => s.openFileCommentDraft);
  // "Comment on this file": the editor is at the end of the "File comments"
  // section, which can be far above the viewport (the header is sticky), and
  // the editor focuses with `preventScroll`: bring it into view under the
  // header, unless it already is. Stopped by user scrolling, a new request or
  // unmount (`alignUnderHeader`).
  const revealStopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => revealStopRef.current?.(), []);
  // The only kind of draft that still needs THIS component's own
  // folded/orphan tail placement below — an EDIT or a REPLY both render
  // INSIDE their thread's own `ThreadCard` instead, wherever `placeThreads`
  // already put that thread (inline or tail), same as any other thread —
  // there's nothing left for this component to track for either of those
  // two (unlike stage 3, where every comment WAS its own card).
  const isNewDraftForFile = draftForFile !== null && draftForFile.commentId === null && draftForFile.replyToThreadId === null;
  // A reply / edit whose thread (comment) is gone from the last read of the threads has no card to be drawn in: its editor goes to
  // the end of the file (or the "File comments" block), Submit off (docs/design.md §16 "送り先が消えた下書き"). The notes (§103) are
  // the Develop changes' own and never lost this way.
  const lostKind: LostDraftKind | null = notesOn ? null : lostDraftKind(pathDraft, threadsQuery.data?.threads);
  const draftLost = lostKind !== null && draftForFile !== null;
  const fileDraftLost = lostKind !== null && fileLevelDraft !== null;
  const foldedFileThreads = useMemo(
    () => (editingFileThreadId === null ? NO_FILE_THREADS : fileLevelThreads.filter((t) => t.id === editingFileThreadId)),
    [editingFileThreadId, fileLevelThreads],
  );
  const lostHint = lostKind !== null ? draftLostHint(lostKind, t) : undefined;
  // Any draft of the diff (a new one, a reply, an edit, a lost one, one handed back from a peek card that is gone: docs/design.md §10
  // "カードが見えなくなったときの書きかけ") is drawn wherever its file is (§16 "下書き" の「畳んだファイル・`h` の下書き」, Issue #1585): with
  // the file folded there is no diff body to hold it, so the tail block carries it under the header (its thread too, for a reply /
  // edit). Whether the text is empty does not matter: the editor must not vanish the moment its text is erased.
  const draftWithoutBody = draftForFile !== null && !expanded;

  // Briefly tints this file's header whenever IT is the one just scrolled
  // to (from the FileTree, or j/k) — keyed on `selection.nonce`, same as
  // DiffView's own scroll effect, so re-selecting the same path re-flashes
  // it too, not just a change of path. See `useFlash` for the cleanup
  // subtlety this depends on.
  const selection = useSelectionFor(entry.path);
  // File-level selections only — a declaration selection flashes its own
  // rows (SplitDiff), not this header. `selection.flash` (docs/design.md
  // §20 "検索"): a search landing with no covering
  // declaration selects this file with `decl: null` too, but must NOT
  // flash the header — see `Selection.flash`'s own doc (`store.ts`).
  const flash = useFlash(
    selection.path === entry.path && selection.decl === null && selection.flash,
    selection.nonce,
  );

  const focusUnit = useAppStore((s) => s.focusUnit);
  // `useCallback`'d (not a plain inline arrow) since this is passed all the
  // way down to `SplitDiff` (via `FileDiffBody` below) as `Row`/`FoldedRow`
  // props: a fresh identity every render would defeat `Row`'s own `memo` —
  // every mounted row re-rendering on every OTHER sticky-strip/header
  // change in this section, not just an actual Viewed toggle.
  const onToggleDeclViewed = useCallback(
    (key: string, viewed: boolean) => {
      setFileState({
        path: entry.path,
        patch: viewed ? { decl: key, viewed: true, collapsed: true } : { decl: key, viewed: false, collapsed: false },
      });
      // Acting on a unit makes it the cursor (see SplitDiff's
      // `onToggleFold`) — UNLESS this toggle also flips the FILE's own
      // Viewed, in which case the file folds and this row is the one
      // that's about to stop rendering: the cursor moves to the file
      // instead — but with `focusUnit` (`scroll: false`), not the keyboard
      // `v` handler's `selectPath`: the user clicked what they can already
      // see, so nothing scrolls. See `willViewingFlipFileViewed`'s own doc
      // and docs/design.md §7 "Viewed と折りたたみの連動" (Issue #759).
      // This is the entry for controls on the real row (the anchor row's
      // `DeclControls`, a rendered declaration's mark). The sticky strip has
      // its own entry, `onToggleStickyDeclViewed` below (Issue #1027).
      focusUnit(entry.path, viewed && willViewingFlipFileViewed(entry, key) ? null : key);
    },
    [setFileState, focusUnit, entry],
  );

  // Reads this file's already-fetched diff purely for header extras that
  // don't need their own fetch: the "declarations unavailable (parse
  // error)" notice (`decls_unavailable`). `enabled: false` means this never
  // triggers a fetch on its own — it only ever sees data `FileDiffBody`
  // (below, once expanded) has already put in the cache under the same
  // query key, same trick `KeyboardNav`-adjacent code elsewhere in this
  // app doesn't need, but `useQuery`'s own docs call out explicitly: a
  // disabled query still returns whatever's cached.
  const fileDiffCache = useFileDiff(sessionId, entry.path, false);

  // Issue #137 (docs/design.md §7 "ファイルの宣言の一括開閉"): the header's
  // expand / collapse-all toggle. `units` are the fetched diff's decls when
  // it is cached, else `entry.decls` with `collapsed` approximated from
  // Viewed (`foldUnits`).
  const fileDecls = fileDiffCache.data?.decls ?? undefined;
  // Read during render (not only in the handler) so the observer tracks it.
  const fileDiffFetching = fileDiffCache.isFetching;
  const declFoldsOfFile = useAppStore((s) => s.declFolds.get(entry.path) ?? EMPTY_DECL_FOLDS);
  const foldAllState = foldAllMode(
    entry.collapsed,
    foldUnits(entry.decls, fileDecls),
    declFoldsOfFile,
    hideViewed,
  );
  const onFoldAll = () => {
    const state = useAppStore.getState();
    const units = foldUnits(entry.decls, fileDecls);
    if (foldAllState === 'collapse') {
      state.cancelDeclExpand(entry.path);
      state.collapseFileFolds(
        entry.path,
        collapsedFolds(state.declFolds.get(entry.path) ?? EMPTY_DECL_FOLDS, units, state.hideViewed),
      );
      focusUnit(entry.path, null);
    } else if (!entry.collapsed && fileDecls !== undefined && !fileDiffFetching) {
      state.setDeclFolds(entry.path, (prev) => expandedFolds(prev, units, state.hideViewed));
    } else {
      // While the file is collapsed or its diff is (re)fetching, the diff in
      // the cache may be about to be replaced (an invalidated one stays
      // served), and SplitDiff / RenderedDiff clear the folds when the new
      // rows land; a first load has no `collapsed` to record `against` from
      // either. So leave the intent for them to spend on the diff that
      // arrives.
      state.requestDeclExpand(entry.path);
      if (entry.collapsed) setFileState({ path: entry.path, patch: { collapsed: false } });
    }
  };
  const cancelDeclExpand = useAppStore((s) => s.cancelDeclExpand);
  // (A pending expand no diff will ever spend is dropped by the component
  // that reads the diff: `FileDiffBody` / `RenderedDiff`.)
  // The file getting collapsed (Viewed checkbox, `v`, the chevron, or the
  // un-collapse request failing and rolling back) drops a pending expand. It
  // is the false -> true CHANGE that counts: right after a press the
  // un-collapse is still in flight and `collapsed` is briefly still true.
  const prevCollapsedRef = useRef(entry.collapsed);
  useEffect(() => {
    if (!prevCollapsedRef.current && entry.collapsed) cancelDeclExpand(entry.path);
    prevCollapsedRef.current = entry.collapsed;
  }, [entry.collapsed, cancelDeclExpand, entry.path]);

  // Issue #52 (docs/design.md §2 "強制表示"): "Show diff anyway" on a
  // `too_large` file. The store holds the head (a commit's own sha in
  // Commits) it was pressed at; the forced diff has a cache key of its own
  // (`keys.fileDiffForce`), so no other reader of `fileDiff` ever sees it.
  // `forcedDiff` is set once that fetch has landed — until then the
  // "too large" box stays, with its button reading Loading….
  const qc = useQueryClient();
  // `sessionHeadSha` is already the commit's sha in Commits (DiffView's `diffHeadSha`).
  const forceToken = sessionHeadSha;
  const forceRecordedAt = useAppStore((s) => s.forceShown[entry.path]);
  const setForceShown = useAppStore((s) => s.setForceShown);
  const forced = entry.too_large && isForceShown(forceRecordedAt, forceToken);
  // No path for a file that isn't too_large: no empty force entry in the cache.
  const forceQuery = useFileDiff(sessionId, entry.too_large ? entry.path : undefined, forced && expanded, true);
  // An invalidated entry of an older head stays in the cache while it refetches: not shown (like `isLfsFallback`).
  const forcedDiff = forced && forceQuery.data?.head_sha === sessionHeadSha ? forceQuery.data : undefined;
  const forceFailed = forced && forceQuery.isError && !forceQuery.isFetching;
  // Not fetching and no usable data (it answered for another head than the session's, e.g. SSE is
  // down): the button is pressable again, and pressing it reads the session and the diff anew.
  const forceLoading = forced && !forceFailed && (forceQuery.isFetching || forceQuery.isPending);
  // `too_large` and not (yet) forced: no diff is fetched, the threads go to the tail.
  const largeUnforced = entry.too_large && forcedDiff === undefined;
  const headerEntry = useMemo(
    () =>
      forcedDiff
        ? { ...entry, added: forcedDiff.added, removed: forcedDiff.removed, whitespace: forcedDiff.whitespace }
        : entry,
    [entry, forcedDiff],
  );
  const parseError = fileDiffCache.data?.decls_unavailable === 'parse_error';

  // Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分"): same
  // cache-only-read trick as `fileDiffCache` above — `FileDiffBody` (below)
  // is the one that actually fetches this; this component only reads back
  // whatever's already in the cache, to know whether the STICKY strip's own
  // unit (`stickyEntry`, below) should show the `from viewed`/`from base` pill.
  const sinceViewedCache = useSinceViewedDiff(sessionId, entry.path, false);
  // Review a2'/a3' (docs/design.md §6 "取得", #1601): while the raw body holds its "Loading diff…" placeholder for the since-viewed diff
  // (`sinceViewedStillLoading`, `lib/sinceViewed.ts`), the draft is drawn at the end of the file like while the rows are not read.
  // `FileDiffBody` reads this same decision. Once the body has rendered the diff, the hold never comes back (a `head_updated` can leave
  // the since-viewed response briefly stale, and `d` can newly make a rendered file a candidate): the latch is reset only while the raw
  // body is not shown (it remounts then). "Adjust state during render", like `DiffView.tsx`'s `prevConnectionStatus` (`react(refs)`).
  const showsRawBody = expanded && !entry.too_large && !(isMarkdown && renderedMode);
  const [hasEverRenderedDiff, setHasEverRenderedDiff] = useState(false);
  const sinceViewedHold =
    showsRawBody &&
    fileDiffCache.data !== undefined &&
    !hasEverRenderedDiff &&
    sinceViewedStillLoading({
      hasCandidate: isSinceViewedCandidate(entry, false),
      isPending: sinceViewedCache.isPending,
      headMatches: sinceViewedHeadMatches(sinceViewedCache.data?.head_sha, fileDiffCache.data.head_sha),
      // An invalidated response (no enabled observer saw the `head_updated`) counts as fetching: the body's enabled observer refetches it on
      // mount and reports that at once, which this disabled one does not (and its `isStale` is always false). A failed read is not waited on.
      // The plain key, not `readOnlyKey`: a commit / Develop Changes never asks for it (its observer stays `isPending`, which decides first).
      isFetching:
        sinceViewedCache.isFetching ||
        (!sinceViewedCache.isError && qc.getQueryCache().find({ queryKey: keys.sinceViewed(sessionId, entry.path) })?.state.isInvalidated === true),
    });
  if (!showsRawBody) {
    if (hasEverRenderedDiff) setHasEverRenderedDiff(false);
  } else if (!hasEverRenderedDiff && !sinceViewedHold && (fileDiffCache.data !== undefined || (fileDiffCache.isError && !fileDiffCache.isFetching))) {
    setHasEverRenderedDiff(true);
  }
  // Review a5': the same stale-response guard `FileDiffBody` applies to its
  // own `sinceViewedByKey` (`sinceViewedHeadMatches`, review m5) — without
  // it, a `head_updated` that lands `fileDiffCache` on a new head while this
  // file's `since-viewed` response is still the previous head's could show
  // the sticky strip's pill as active for a unit the body itself is no
  // longer replacing (or vice versa).
  const fileDiffRowCount = fileDiffCache.data?.rows.length ?? 0;
  const sinceViewedActiveKeys = useMemo(() => {
    if (!sinceViewedHeadMatches(sinceViewedCache.data?.head_sha, fileDiffCache.data?.head_sha)) return new Set<string>();
    const keys = new Set(sinceViewedCache.data?.decls.map((d) => d.key) ?? []);
    // Issue #1510: a file without declaration units is one unit, key `""` (a declaration's key is never empty).
    // An empty base diff shows no whole-file unit (`SplitDiff`'s `fileUnitActive`), so no pill either.
    if (sinceViewedCache.data?.file && entry.decls == null && fileDiffRowCount > 0) keys.add('');
    return keys;
  }, [sinceViewedCache.data, fileDiffCache.data?.head_sha, fileDiffRowCount, entry.decls]);

  // M4 "Markdown" k3 stage b (#37, docs/design.md §19 "レンダー差分"): same
  // cache-only-read trick as `fileDiffCache` above, over the rendered
  // (block-level) diff instead — `RenderedDiff.tsx` itself is the one that
  // actually fetches this (`enabled: true`, always, per its own doc), this
  // component only ever reads back whatever's already in the cache under
  // the same query key, purely to compute the tail block below.
  const renderedDiffCache = useRenderedDiff(sessionId, entry.path, false);
  const renderedRows = isMarkdown && renderedMode && !entry.too_large ? (renderedDiffCache.data?.rows ?? null) : null;

  // M4 段階 4b: the rest of the thread placement, now that `rows`/`decls`
  // are on hand — `placeThreads` gives the inline/tail split. `threadCount`
  // (every thread in the file except purely-published outdated ones, which
  // live in the collapsed "Outdated" block — resolved/own-pending-only
  // included) and
  // `pendingCount` (just the viewer's own pending comments, incl. replies —
  // `lib/comments.ts`'s `pendingOf`) are what `FileHeader`'s own count/title
  // read (docs/design.md §16 "スレッド": "N threads in this file · k pending
  // comments of yours" — no more "k outside the diff", unlike stage 3).
  // A `too_large` file has rows only once forced (its `fileDiff` entry, if
  // search seeded one, is empty), and then no declarations.
  // A failed re-read keeps the stale rows in the cache, but `FileDiffBody` then draws the error and no `SplitDiff`: no rows to place on.
  // (Rendered Markdown reads its own query; a forced file its own.)
  const rawReadFailed = fileDiffCache.isError && !entry.too_large && !isRenderedMarkdownView(entry.path, renderedMode, entry.too_large);
  const commentRows: DiffRow[] | undefined = entry.too_large ? forcedDiff?.rows : rawReadFailed ? undefined : fileDiffCache.data?.rows;
  const commentDecls: DeclEntry[] | null = entry.too_large ? null : (fileDiffCache.data?.decls ?? null);
  const commentableRowsMap = useMemo(() => (commentRows ? commentableRows(commentRows) : null), [commentRows]);
  // A draft handed back from a peek card follows the reviewer's own folds and a "from viewed" display too
  // (`isRowGoneForReleasedDraft`, the same function `SplitDiff` draws its inline editor by).
  const draftReleased = draftForFile !== null && draftForFile.releasedFromCard === true;
  const sinceViewedVsBase = useAppStore((s) => s.sinceViewedVsBase);
  // Only for a file `FileDiffBody` asks the since-viewed response for (`hasSinceViewedCandidate`), as `SplitDiff` does.
  const releasedSinceViewed = useMemo(
    () =>
      isSinceViewedCandidate(entry, forcedDiff !== undefined)
        ? activeSinceViewedKeys(commentDecls, sinceViewedActiveKeys, declFoldsOfFile, (key) => sinceViewedVsBase.has(sinceViewedUnitKey(entry.path, key)), true)
        : NO_KEYS,
    [entry, forcedDiff, commentDecls, sinceViewedActiveKeys, declFoldsOfFile, sinceViewedVsBase],
  );
  const placedThreads = useMemo(
    () => (commentRows ? placeThreads(lineThreads, commentRows, commentsHeadMatches) : null),
    [lineThreads, commentRows, commentsHeadMatches],
  );
  // Issue #42: purely-published outdated threads are history in a collapsed
  // block, not something to look at now — the header's count leaves them out.
  // File threads all count: an outdated one stays in its section (#801).
  const threadCount = useMemo(
    () => lineThreads.filter((t) => !isPublishedOutdated(t)).length + fileLevelThreads.length,
    [lineThreads, fileLevelThreads],
  );
  // Issue #427: the annotations that bind to this file's diff, for the header's mark.
  const normalBoundAnnotations = useFileBoundAnnotations(sessionId, entry.path);
  // That hook reads the normal diff's rows (empty for a too_large file); a forced file's come from its own.
  const fileAnnotations = useFileAnnotations(sessionId, entry.path);
  const boundAnnotations = useMemo(() => {
    if (!forcedDiff) return normalBoundAnnotations;
    const bound = fileAnnotations.filter((a) => annotationRowIndex(a, forcedDiff.rows) !== null);
    return bound.length > 0 ? bound : NONE;
  }, [forcedDiff, fileAnnotations, normalBoundAnnotations]);
  const pendingCount = useMemo(() => pendingOf(pathThreads).length, [pathThreads]);

  // M4 段階 4b review fix (S1a): the thread an EDIT or REPLY draft in this
  // file targets — `null` for a NEW draft (nothing to protect; it has no
  // existing thread yet) or when no draft is open. A thread with an open
  // editor must never go invisible (docs/design.md §16 "スレッド": "エディタ
  // のあるスレッドは c / 折りたたみ / 末尾送りでも消えない") — `SplitDiff.tsx`
  // keeps it visible when it's genuinely inline and rendered there (its own
  // `threadsByRow` bypass); THIS component is the fallback for the other
  // case, where that row is folded/hidden and `SplitDiff` correctly can't
  // render it at all (a folded/hidden row produces no `{ type: 'row' }`
  // item to attach a `{ type: 'comments' }` after — same reason a peek or an
  // inline comment disappears with its row elsewhere in this app).
  const draftTargetThread = useMemo(() => {
    if (!draftForFile || isNewDraftForFile) return null; // (a file draft's thread is in `fileLevelThreads`)
    if (draftForFile.replyToThreadId !== null) {
      return lineThreads.find((t) => t.id === draftForFile.replyToThreadId) ?? null;
    }
    if (draftForFile.commentId !== null) {
      return lineThreads.find((t) => t.comments.some((c) => c.id === draftForFile.commentId)) ?? null;
    }
    return null;
  }, [draftForFile, isNewDraftForFile, lineThreads]);

  // Whether `draftTargetThread`, if `placeThreads` put it INLINE, is
  // currently rendered there (`false` either because its row is genuinely
  // folded/hidden, or because it isn't inline at all — already tail-placed,
  // nothing to fall back FROM in that case).
  const draftTargetInlineButHidden = useMemo(() => {
    if (!draftTargetThread) return false;
    // A reply / edit whose file's diff is not read (yet) or could not be read has no inline place at all.
    if (!placedThreads) return true;
    let targetRow: number | null = null;
    for (const [rowIndex, threads] of placedThreads.inline) {
      if (threads.some((t) => t.id === draftTargetThread.id)) {
        targetRow = rowIndex;
        break;
      }
    }
    if (targetRow === null) return false;
    // The since-viewed diff is still loading: the body shows its placeholder, so an inline thread waits in the tail
    // (an Outdated one stays in its block: it is not inline).
    if (sinceViewedHold) return true;
    return draftReleased
      ? isRowGoneForReleasedDraft(commentDecls, hideViewed, declFoldsOfFile, releasedSinceViewed, targetRow, draftTargetThread.side)
      : isRowFoldedOrHidden(commentDecls, hideViewed, targetRow);
  }, [draftTargetThread, placedThreads, sinceViewedHold, draftReleased, commentDecls, hideViewed, declFoldsOfFile, releasedSinceViewed]);

  const normalTail = placedThreads?.tail ?? EMPTY_TAIL;
  // The tail's own thread list: the normal outdated/unplaced set, PLUS the
  // draft's target thread when it needs the fold/hide fallback above (and
  // isn't already naturally in there).
  const tailThreads = useMemo(() => {
    if (draftTargetThread && (draftTargetInlineButHidden || draftWithoutBody) && !normalTail.some((t) => t.id === draftTargetThread.id)) {
      return [...normalTail, draftTargetThread];
    }
    return normalTail;
  }, [normalTail, draftTargetThread, draftTargetInlineButHidden, draftWithoutBody]);

  // The one thread id (if any) that must survive BOTH `hideComments` and
  // the tail block's own manual collapse — every OTHER tail card still
  // respects them normally. `null` when there's no draft target, or when
  // it's rendered inline just fine (SplitDiff's own job, not this
  // fallback's).
  const forcedThreadId =
    draftTargetThread && tailThreads.some((t) => t.id === draftTargetThread.id) ? draftTargetThread.id : null;

  /** Where a NEW draft currently belongs — the ONE classification both
   * this component (the tail) and `SplitDiff.tsx` (inline) derive from,
   * kept in exact agreement between the two (`isRowFoldedOrHidden`'s own
   * doc explains why "exact agreement" beats "perfectly accurate" here):
   *  - `'inline'`: rendered by `SplitDiff`, not here at all.
   *  - `'folded'`: the line is real and commentable, but its row isn't
   *    currently RENDERED (a collapsed declaration, or hidden by `h`) —
   *    shown here with Submit still ENABLED (nothing is actually wrong
   *    with the draft, it's just not on screen right now).
   *  - `'orphan'`: the line no longer exists in the diff at all — shown
   *    here with Submit DISABLED.
   *  - `'none'`: no NEW draft for this file (includes an EDIT/REPLY — see
   *    `isNewDraftForFile`'s own doc). */
  const draftPlacement = useMemo((): 'inline' | 'folded' | 'orphan' | 'none' => {
    if (!isNewDraftForFile || !draftForFile || !commentRows) return 'none';
    const idx = lineRowIndex(commentRows, draftForFile.side, draftForFile.line);
    const rowIndex = idx !== null && commentableRowsMap?.get(idx)?.[draftForFile.side] ? idx : null;
    // An image / binary file has no rows to put a line on: nothing is "gone", the draft goes to the tail in the folded form.
    if (rowIndex === null) return fileDiffCache.data?.binary === true ? 'folded' : 'orphan';
    const gone = draftReleased
      ? isRowGoneForReleasedDraft(commentDecls, hideViewed, declFoldsOfFile, releasedSinceViewed, rowIndex, draftForFile.side)
      : isRowFoldedOrHidden(commentDecls, hideViewed, rowIndex);
    // The body shows its placeholder (the since-viewed diff is loading): the line is real, but nothing draws it yet.
    return gone || sinceViewedHold ? 'folded' : 'inline';
  }, [isNewDraftForFile, draftForFile, commentRows, sinceViewedHold, commentableRowsMap, commentDecls, hideViewed, draftReleased, declFoldsOfFile, releasedSinceViewed, fileDiffCache.data?.binary]);

  // -- M4 "Markdown" k3 stage b (#37, docs/design.md §19 "レンダー差分") ----
  //
  // The rendered view's own PARALLEL placement/draft computations — a unit
  // (`lib/renderedComments.ts`'s `RenderedUnitRef`) rather than a raw diff
  // row is what a thread/draft attaches to, so neither `placedThreads`
  // (raw-mode `inline`/`tail`) nor `draftPlacement` (raw-mode
  // `isRowFoldedOrHidden`) above apply here — `RenderedDiff.tsx` itself
  // renders every unit's own mark/popover/"+"; this component only needs
  // enough to feed `CommentsTail` (below) the SAME way it already does for
  // raw mode: what falls OUTSIDE any unit (`renderedPlaced.tail`), and
  // where a NEW draft belongs when it doesn't map to a unit at all.
  //
  // M4 "Markdown" k3 stage c review fix B1: rendered mode NOW has
  // declaration folding too (stage c, "宣言") — a unit's own row can
  // disappear behind a folded/hidden `section` the same way a raw row can,
  // so this DOES need its own `draftTargetInlineButHidden`-style push into
  // the tail after all. `lib/renderedComments.ts`'s `renderedRowFoldedOrHidden`
  // is the shared predicate both this component and `RenderedDiff.tsx` call
  // — NOT raw's own `isRowFoldedOrHidden` (`lib/comments.ts`): that one
  // works over raw `FileDiff.rows`/segment ranges, which doesn't apply to a
  // RENDERED row index. The preamble folds here too when it has a range
  // (#1044).
  // M4 review fix b1: gated on the RENDERED query's own error state, not
  // just on whether `renderedRows` happens to be non-null — a background
  // refetch that fails leaves TanStack Query's stale `data` in place (so
  // `renderedRows` stays truthy) while `RenderedDiff.tsx` itself has ALREADY
  // bailed to its own `query.isError` status line, showing nothing inline
  // at all; without this, this component would keep trusting the stale
  // placement and disagree with what's actually on screen.
  const renderedPlaced = useMemo(
    () =>
      renderedRows && commentRows && !renderedDiffCache.isError
        ? placeRenderedThreads(lineThreads, renderedRows, commentRows, commentsHeadMatches)
        : null,
    [renderedRows, commentRows, renderedDiffCache.isError, lineThreads, commentsHeadMatches],
  );
  // M4 review fix B1: whether `draftTargetThread`, if `renderedPlaced` put
  // it INLINE, is currently hidden behind a folded/hidden `section` — the
  // rendered-mode counterpart of `draftTargetInlineButHidden` above.
  const renderedDraftTargetInlineButHidden = useMemo(() => {
    if (!draftTargetThread || !renderedPlaced || !renderedRows || !commentRows) return false;
    let targetRow: number | null = null;
    for (const [key, threads] of renderedPlaced.byUnit) {
      if (threads.some((t) => t.id === draftTargetThread.id)) {
        targetRow = parseRenderedUnitKey(key).rowIndex;
        break;
      }
    }
    if (targetRow === null) return false;
    return renderedRowFoldedOrHidden(commentDecls, commentRows, renderedRows, hideViewed, targetRow, draftReleased ? declFoldsOfFile : undefined);
  }, [draftTargetThread, renderedPlaced, renderedRows, commentRows, commentDecls, hideViewed, draftReleased, declFoldsOfFile]);
  const renderedTailThreads = useMemo(() => {
    const base = renderedPlaced?.tail ?? EMPTY_TAIL;
    if (draftTargetThread && (renderedDraftTargetInlineButHidden || draftWithoutBody) && !base.some((t) => t.id === draftTargetThread.id)) {
      return [...base, draftTargetThread];
    }
    return base;
  }, [renderedPlaced, draftTargetThread, renderedDraftTargetInlineButHidden, draftWithoutBody]);
  // Same "must survive hideComments/the tail's own manual collapse" need as
  // raw mode's `forcedThreadId`, just against `renderedTailThreads` instead
  // of `tailThreads` — see that field's own doc.
  const renderedForcedThreadId =
    draftTargetThread && renderedTailThreads.some((t) => t.id === draftTargetThread.id) ? draftTargetThread.id : null;
  /** Rendered-mode counterpart of `draftPlacement` above — `'inline'` means
   * `RenderedDiff.tsx` itself shows the NEW draft's editor, inside the
   * target unit's own popover (nothing to render here); `'folded'` is
   * reused (not a fresh variant) for BOTH "the line is real and commentable
   * but maps to no rendered unit at all" (a table delimiter row, a blank
   * line between blocks, or a line the RAW view's own "+" reached that this
   * Markdown structure never turned into a `Unit`) AND (M4 review fix B1)
   * "the line resolves to a unit, but that unit's own row is currently
   * folded/hidden behind a `section`" — Submit stays enabled either way,
   * same as raw mode's `'folded'`, just with different hint text
   * (`CommentsTail`'s own `renderedMode`, docs/design.md §19,
   * decision b4 "Tail"); `'orphan'` (the line isn't commentable at all
   * any more) is unchanged from raw mode's own meaning. M4 review fix (a5):
   * computed via `placeRenderedDraft` — the SAME function
   * `RenderedDiff.tsx` calls to decide whether to force its own popover
   * open — so the two can never disagree about an orphaned/not-rendered
   * draft (a prior bug showed such a draft in BOTH a disabled tail editor
   * AND an enabled forced-open popover at once). */
  const renderedDraftPlacement = useMemo((): 'inline' | 'folded' | 'orphan' | 'none' => {
    if (!isNewDraftForFile || !draftForFile || !commentRows || !renderedRows) return 'none';
    const placement = placeRenderedDraft(draftForFile.side, draftForFile.line, renderedRows, commentRows, commentableRowsMap ?? new Map());
    if (placement.kind === 'not_rendered') return 'folded';
    if (placement.kind === 'orphan') return 'orphan';
    // 'inline' — but still 'folded' if its own row is currently folded/hidden (B1).
    return renderedRowFoldedOrHidden(commentDecls, commentRows, renderedRows, hideViewed, placement.ref.rowIndex, draftReleased ? declFoldsOfFile : undefined)
      ? 'folded'
      : 'inline';
  }, [isNewDraftForFile, draftForFile, commentRows, renderedRows, commentableRowsMap, commentDecls, hideViewed, draftReleased, declFoldsOfFile]);

  // M4 review fix b1/b4: whenever `renderedPlaced` is unavailable in
  // rendered mode — the rendered query errored (b1, stale data or not), or
  // the raw diff (`commentRows`) is missing/erroring (b4) — NEITHER
  // `RenderedDiff.tsx` nor `SplitDiff.tsx` is showing anything inline for
  // this file (the former bailed to its own status line; the latter simply
  // isn't mounted in rendered mode at all), so falling back to raw mode's
  // OWN `tailThreads`/`draftPlacement`/`forcedThreadId` was wrong — those
  // assume `SplitDiff` renders the `'inline'` ones, which it never does
  // here. Every thread goes to the tail instead (never silently drops
  // one), and a NEW draft that raw's own `draftPlacement` would place
  // `'inline'` (commentable, `commentRows` on hand) or that we simply can't
  // check (`commentRows` missing) both become `'folded'` (Submit stays
  // enabled — the line is presumably still real, just not verifiable/shown
  // right now); a genuinely `'orphan'` line (confirmed gone, `commentRows`
  // WAS on hand to check) stays `'orphan'`.
  // A forced Markdown shows the source diff only (`RenderedDiff` isn't virtualized).
  const inRenderedMode = isRenderedMarkdownView(entry.path, renderedMode, entry.too_large);
  const renderedFallbackDraftPlacement: 'folded' | 'orphan' | 'none' =
    !isNewDraftForFile || !draftForFile ? 'none' : draftPlacement === 'orphan' ? 'orphan' : 'folded';
  const fallbackTailThreads = useMemo(() => lineThreads.filter((t) => !isPublishedOutdated(t)), [lineThreads]);
  // Issue #52: a `too_large` file nobody forced has no rows to place on, so
  // every thread goes to the tail (and there is no "+" to have made a new draft)
  // — except a purely-published outdated one, which goes to the "Outdated" block (#42).
  // A folded file shows nothing of its own, only what the handed-back draft needs: its thread, with the editor.
  const draftOnlyTail = useMemo(() => (draftTargetThread ? [draftTargetThread] : EMPTY_TAIL), [draftTargetThread]);
  const effectiveTailThreads = draftWithoutBody
    ? draftOnlyTail
    : largeUnforced
      ? fallbackTailThreads
      : inRenderedMode ? (renderedPlaced ? renderedTailThreads : fallbackTailThreads) : tailThreads;
  // Issue #42: the "Outdated" block's threads. Raw mode has none until the
  // diff rows are on hand (same as `tailThreads`); rendered mode's fallback
  // (no `renderedPlaced`) and an unforced `too_large` file split `lineThreads` itself.
  const outdatedThreads = useMemo(
    () =>
      largeUnforced || (inRenderedMode && !renderedPlaced)
        ? lineThreads.filter(isPublishedOutdated)
        : inRenderedMode
          ? (renderedPlaced?.outdated ?? EMPTY_TAIL)
          : (placedThreads?.outdated ?? EMPTY_TAIL),
    [largeUnforced, inRenderedMode, renderedPlaced, placedThreads, lineThreads],
  );
  // Same "must survive hideComments/the block being closed" need as
  // `effectiveForcedThreadId`, for a thread with an open reply/edit editor
  // that a push turned (purely-published) outdated.
  const outdatedForcedThreadId =
    draftTargetThread && outdatedThreads.some((t) => t.id === draftTargetThread.id) ? draftTargetThread.id : null;
  // A NEW draft left over from before the forced diff went away (a head change) still needs its editor.
  const bodyDraftPlacement = largeUnforced
    ? (isNewDraftForFile && draftForFile ? 'folded' : 'none')
    : inRenderedMode
      ? (renderedPlaced ? renderedDraftPlacement : renderedFallbackDraftPlacement)
      : draftPlacement;
  // A draft is never left without a place: in a folded file, or (a handed-back one) with no row to be inline on (its rows are not
  // read, an image), it goes to the tail as a folded one (Submit stays on); a gone line stays an orphan.
  const effectiveDraftPlacement: 'inline' | 'folded' | 'orphan' | 'lost' | 'none' = draftLost
    ? 'lost'
    : isNewDraftForFile && bodyDraftPlacement !== 'orphan' && (draftWithoutBody || bodyDraftPlacement === 'none')
      ? 'folded'
      : bodyDraftPlacement;
  const effectiveForcedThreadId = largeUnforced
    ? (draftTargetThread?.id ?? null)
    : inRenderedMode
      ? (renderedPlaced ? renderedForcedThreadId : (draftTargetThread?.id ?? null))
      : forcedThreadId;

  // The KEY (plus a `toggleFold` for it) of the unit `FileHeader`'s sticky
  // "current declaration" strip should show — reported up from `SplitDiff`
  // (via `FileDiffBody`, below) since only it knows which row the
  // virtualizer currently has visible below the sticky header. Reset
  // whenever the section collapses: `SplitDiff` unmounts then, so nothing
  // would otherwise clear a stale value.
  //
  // Only the key is stored, not the whole `DeclEntry` — `stickyEntry`
  // (below) looks the LIVE entry up from `fileDiffCache.data.decls` by that
  // key on every render instead, so a Viewed/changed_since_viewed update
  // for the SAME key (e.g. the user checks the strip's own Viewed box, or
  // another tab does) is never stuck showing a stale snapshot the way
  // storing the entry itself — and only replacing it when the KEY
  // changes — would.
  //
  // Cleared during render ("adjust state when a prop changes", not an
  // effect — see DiffView.tsx's `prevConnectionStatus`/SplitDiff.tsx's
  // `prevRows` for the same idiom elsewhere in this codebase) rather than
  // `useEffect(() => { if (!expanded) setSticky(null) }, [expanded])`: an
  // effect would still commit one stale frame with the old sticky key
  // against the now-collapsed section before firing.
  const [sticky, setSticky] = useState<{ key: string; toggleFold: (entry: DeclEntry) => void } | null>(null);
  // What the body's call-marks read says, for the header's loading / unavailable mark (docs/design.md §72).
  const [callMarksHeader, setCallMarksHeader] = useState<CallMarksHeaderState | undefined>(undefined);
  const callMarksLanguage = useLspLanguageId(sessionId, entry.path);
  const [prevExpanded, setPrevExpanded] = useState(expanded);
  if (expanded !== prevExpanded) {
    setPrevExpanded(expanded);
    if (!expanded) setSticky(null);
  }
  const stickyEntry = sticky ? (fileDiffCache.data?.decls?.find((d) => d.key === sticky.key) ?? null) : null;

  // Measures `FileHeader`'s own sticky container — `SplitDiff` needs this
  // (via `headerHeight` below) to know how much of the viewport its chrome
  // actually covers, both to keep the strip's own "current declaration"
  // choice from picking a row hidden underneath it, and to land a
  // scroll-to-declaration jump just below it rather than tucked under it.
  // A callback ref (not a plain `useRef` read once) + `ResizeObserver` so a
  // font/zoom/content change that resizes the header (the "changed" badge
  // appearing, a long path wrapping — unlikely at this font size, but not
  // impossible) keeps this accurate rather than freezing whatever it
  // happened to be on first mount.
  const [headerBaseHeight, setHeaderBaseHeight] = useState(FALLBACK_HEADER_HEIGHT_PX);
  const headerObserverRef = useRef<ResizeObserver | null>(null);
  const setHeaderEl = useCallback((el: HTMLDivElement | null) => {
    headerObserverRef.current?.disconnect();
    headerObserverRef.current = null;
    if (!el) return;
    setHeaderBaseHeight(el.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const resizeEntry = entries[0];
      if (resizeEntry) {
        setHeaderBaseHeight(resizeEntry.borderBoxSize?.[0]?.blockSize ?? resizeEntry.contentRect.height);
      }
    });
    observer.observe(el);
    headerObserverRef.current = observer;
  }, []);
  // Deliberately the header row ALONE — never plus the strip's 22px when
  // one is showing. Adding the strip in fed back on itself: strip appears
  // → chrome grows 22px → the "first row below the chrome" moves down one
  // row (rows are 20px) → that row's unit may differ, or its anchor now
  // counts as hidden → strip content flips → chrome shrinks → and round
  // again, until React's update-depth limit blew the whole diff away
  // ("Maximum update depth exceeded", seen on a 1,600-declaration file).
  // The strip is an overlay that only ever covers a row of the very unit
  // it names, so ignoring it for this purpose costs nothing visible; and a
  // scroll-to-declaration landing is never under it either (the strip
  // hides while the landed anchor/folded row is on screen).
  const headerHeight = headerBaseHeight;

  function revealFileDraft() {
    revealStopRef.current?.();
    revealStopRef.current = alignUnlessVisible(
      scrollElRef,
      () => document.getElementById(fileDomId(entry.path))?.querySelector<HTMLElement>('[data-file-draft]') ?? null,
      headerHeight,
    );
  }

  // Whether this file's OWN `.section` element is the one `sectionRef`
  // (above) wants measured — kept regardless of who ends up owning the
  // prop, since this component also needs its own handle on the same
  // element for `stuck` (below). A plain ref, not `useState`: nothing here
  // needs to re-render off IT changing, only off `stuck` itself.
  const ownSectionRef = useRef<HTMLDivElement | null>(null);
  const setSectionEl = useCallback(
    (el: HTMLDivElement | null) => {
      ownSectionRef.current = el;
      sectionRef?.(el);
    },
    [sectionRef],
  );

  // Whether this file's sticky header (`position: sticky; top: 0` inside
  // `.section` — FileHeader.module.css) is genuinely PINNED right now, as
  // opposed to resting at its natural in-flow position (nothing scrolled
  // past it yet) or having already scrolled past its own section's bottom
  // and let go again. `position: sticky` exposes no such state on its own
  // (no pseudo-class, no event) — CSS can only react to properties the
  // browser tracks, and "is a sticky element currently stuck" isn't one of
  // them — so this reads it back the same way `SplitDiff.tsx`'s own
  // comment recommends for this kind of question: directly off
  // `getBoundingClientRect()` ("a live element's `getBoundingClientRect()`
  // is ground truth"), not derived from any layout constant.
  //
  // Feeds `FileHeader`'s own `.stuck` class (FileHeader.module.css) so a
  // stuck header's rounded top corners go square consistently whether or
  // not the file is also selected — see that CSS file's own comment on why
  // they'd otherwise disagree (the selected cursor bar's clip makes the
  // ALWAYS-present rounding visible; an unselected header's makes it
  // nearly imperceptible against whatever row is scrolled underneath —
  // genuinely removing it while stuck, rather than leaving that
  // inconsistency to depend on what else happens to be drawn there, is
  // what keeps the two looking the same).
  const [stuck, setStuck] = useState(false);
  // Whether this section's rows have ALL scrolled out above the header —
  // i.e. `stuck`'s own containing block just became exhausted
  // (docs/design.md §15): `sectionRect.bottom` at or
  // below `paneTop + headerHeight` means nothing of the section is left to
  // flow under the header any more, so it reads as a closed card and its
  // corners round the same way `.stuck`'s squared-off ones exist to avoid
  // (see `FileHeader.module.css`'s own `.atEnd`). `+ 1` absorbs sub-pixel
  // rounding at the exact boundary. Not just the LAST file's own — any
  // section can pass through this for an instant as it scrolls out with
  // the header still riding along.
  const [atEnd, setAtEnd] = useState(false);
  useEffect(() => {
    const scrollEl = scrollElRef.current;
    const section = ownSectionRef.current;
    // Collapsed: this section IS just the header (no room below it within
    // the SAME `.section` for sticky to hold it over), so it can be pinned
    // for at most an imperceptible instant — not worth tracking, and
    // `FileHeader.module.css`'s own `.solo` styling already keeps every one
    // of a collapsed header's corners rounded regardless.
    if (!expanded || !scrollEl || !section) {
      setStuck(false);
      setAtEnd(false);
      return;
    }
    let raf = 0;
    const check = () => {
      raf = 0;
      const sectionRect = section.getBoundingClientRect();
      const paneTop = scrollEl.getBoundingClientRect().top;
      // Pinned exactly when this section's own top has scrolled above the
      // pane's top (sticky is holding the header there instead of letting
      // it scroll further up with the rest of the page) AND there's still
      // section left below that point for the header to sit over — once
      // `sectionRect.bottom` itself would be at or above `paneTop +
      // headerHeight`, the containing block is exhausted and the header
      // has genuinely scrolled away with the rest of this file's rows
      // (sticky positioning can never carry an element past its own
      // containing block — FileHeader.module.css's own `.header` comment).
      setStuck(sectionRect.top < paneTop && sectionRect.bottom > paneTop + headerHeight);
      setAtEnd(sectionRect.top < paneTop && sectionRect.bottom <= paneTop + headerHeight + 1);
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(check);
    };
    check();
    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [expanded, scrollElRef, headerHeight]);

  const selectPath = useAppStore((s) => s.selectPath);
  const selectDecl = useAppStore((s) => s.selectDecl);
  // The strip's own ▾ folds its unit from wherever it's scrolled to —
  // that's the whole point of the strip (collapsing a long declaration
  // without scrolling back up to its anchor row first) — then re-selects
  // it so `SplitDiff`'s scroll-to-declaration effect brings the
  // now-folded row to the top under the header, matching where the strip
  // itself was just showing.
  //
  // `selectDecl` only for a CHANGED unit: an `unchanged` one is out of
  // Viewed's scope entirely (docs/design.md §6) and isn't
  // a valid cursor position either — the tree doesn't list it, `v` is a
  // no-op on it, and `n`/`p` skip it, so selecting it as the cursor would
  // strand the user (in particular, `n` from there jumps BACKWARDS to
  // whatever the nearest earlier changed unit is, since the unchanged one
  // itself isn't in the nav order at all). Folding still needs to run first
  // either way; for that case this just lands on the file itself instead
  // (still scrolls, via `SplitDiff`'s file-level fallback) rather than the
  // now-folded row specifically.
  function onFoldSticky() {
    if (!sticky || !stickyEntry) return;
    sticky.toggleFold(stickyEntry);
    if (stickyEntry.status !== 'unchanged') {
      selectDecl(entry.path, stickyEntry.key);
    } else {
      selectPath(entry.path);
    }
  }

  // The sticky strip's Viewed checkbox (Issue #1027, docs/design.md §7
  // "Viewed と折りたたみの連動"). The strip stands in for a row that has
  // scrolled above the viewport, so SETTING Viewed (which folds the unit and
  // makes the strip vanish) scrolls back to the folded row: `selectDecl`
  // when the file stays open, `selectPath` when this was the last changed
  // unit and the file folds too. The target row is the same as
  // `onFoldSticky`'s, but the timing differs: `toggleFold` there lands in
  // the store synchronously, so the scroll-to-declaration effect sees the
  // folded layout. Here `setFileState`'s optimistic update reaches the
  // `useQuery` subscribers only after a `setTimeout(0)`, so SplitDiff's
  // scroll lands while the unit is still expanded, at its first row (the
  // anchor row, which is also where the `FoldedRow` starts). In rendered mode
  // that holds for sections only: a front matter's summary starts at row 0,
  // above its anchor row, so `RenderedDiff`'s own open -> folded effect
  // (#1044) moves the view on to the summary once the fold lands. Un-Viewing
  // keeps `onToggleDeclViewed`'s no-scroll `focusUnit`.
  // Kept separate from `onToggleDeclViewed` so the split between "the real
  // row is on screen" and "a sticky stand-in was pressed" stays visible.
  function onToggleStickyDeclViewed(key: string, viewed: boolean) {
    const flipsFile = viewed && willViewingFlipFileViewed(entry, key);
    onToggleDeclViewed(key, viewed);
    if (!viewed) return;
    // Overrides the `focusUnit` just done above with a scrolling selection.
    // An unchanged unit has no Viewed checkbox (and is no cursor position,
    // see `onFoldSticky`), so it falls back to the file like there.
    const changed = entry.decls?.find((d) => d.key === key)?.status !== 'unchanged';
    if (flipsFile || !changed) selectPath(entry.path);
    else selectDecl(entry.path, key);
  }

  // Header text for a NEW draft's editor when it belongs in the tail
  // (`draftPlacement !== 'inline'`) — keeps a multi-line range's own
  // `L23–24` shape once a "+" drag has set one (see `SplitDiff.tsx`'s own
  // `onPlusPointerDown`); an EDIT/REPLY never lands here at all (see
  // `isNewDraftForFile`'s own doc), so there's no comment to consult. M4
  // review fix (a9): shared with `SplitDiff.tsx`/`RenderedDiff.tsx` — see
  // `draftPositionLabel`'s own doc.
  const editorPosition = (isNewDraftForFile || draftLost) && draftForFile
    ? draftPositionLabel(draftForFile.side, draftForFile.line, draftForFile.startLine)
    : '';

  // The file's rows are being read (the tail's editor moves into them when they arrive).
  const rowsPending =
    expanded &&
    !entry.too_large &&
    !rawReadFailed &&
    // Rendered Markdown also waits for its own rows (the tail editor moves into a popover when they arrive).
    (fileDiffCache.data === undefined ||
      sinceViewedHold ||
      (isMarkdown && renderedMode && renderedDiffCache.data === undefined && !renderedDiffCache.isError));

  // docs/design.md §20 "検索" 段階 2a "b3"/"b4": a search landing on a
  // comment thread that's TAIL-placed — does the actual scroll/align +
  // `markLanded`. Checks `inTail` FIRST and bails immediately for an INLINE
  // thread: `SplitDiff.tsx`/`RenderedDiff.tsx` own that landing instead (a
  // `'thread'` anchor is the ONLY thing this effect reacts to, and it's
  // built only by `SearchBar.tsx`'s `landOn`).
  //
  // No card/tail-block unfolding here (2026-09-25 review, #131 — this used to
  // unfold the card via `threadFolds` and expand `CommentsTail` via
  // `tailFolds`, each re-running once its own state change landed):
  // docs/design.md §20 "検索" "範囲" now skips a comment behind either of
  // those (`lib/useSearch.ts`'s own `filterNavigable`) rather than opening
  // them, so a `'thread'` anchor naming a tail-placed comment is only ever
  // built for one whose card and tail block are ALREADY open. m3 review fix
  // (2026-09-26): does NOT wait for `[data-comment-id]` to already exist
  // before calling `markLanded` — this used to (via the now-removed
  // `threadFolds`/`tailFolds` unfold branches) get a guaranteed extra effect
  // run once whatever it just unfolded actually rendered; with nothing left
  // to unfold, if the element isn't there on this exact commit (e.g. a
  // remount that hasn't painted the tail block's own content yet), nothing
  // in this effect's deps would ever change to trigger a retry. `markLanded`
  // claims the nonce unconditionally instead, same as `SplitDiff.tsx`'s/
  // `RenderedDiff.tsx`'s own row-anchor branches, and `alignUnderHeader`'s
  // own getter is re-invoked every frame for up to its watch window, which is
  // what actually waits out that one extra render.
  useLayoutEffect(() => {
    if (selection.path !== entry.path || selection.anchor?.kind !== 'thread' || !selection.scroll) return;
    if (useAppStore.getState().landedNonce === selection.nonce) return;
    const { threadId, commentId } = selection.anchor;
    if (
      !effectiveTailThreads.some((t) => t.id === threadId) &&
      !outdatedThreads.some((t) => t.id === threadId) &&
      !fileLevelThreads.some((t) => t.id === threadId) // Issue #801: the "File comments" section
    ) {
      return; // Inline — SplitDiff.tsx/RenderedDiff.tsx own this landing instead.
    }
    // In the tail only because the rows are not read yet (the draft's own thread, `draftTargetInlineButHidden`): it moves inline when
    // they arrive, and SplitDiff / RenderedDiff land on it there (landing now would claim the nonce). If the read fails this runs again.
    if (
      rowsPending &&
      !normalTail.some((t) => t.id === threadId) &&
      !outdatedThreads.some((t) => t.id === threadId) &&
      !fileLevelThreads.some((t) => t.id === threadId)
    ) {
      return;
    }
    markLanded(selection.nonce);
    return alignUnderHeader(
      scrollElRef,
      () => findCommentEl(document.getElementById(fileDomId(entry.path)), commentId),
      headerHeight,
    );
  }, [selection, entry.path, effectiveTailThreads, normalTail, outdatedThreads, fileLevelThreads, rowsPending, markLanded, scrollElRef, headerHeight]);

  return (
    <div
      id={fileDomId(entry.path)}
      className={styles.section}
      ref={setSectionEl}
      // Issue #1456: where a peek card's header sticks (just under this file's header).
      style={{ '--file-header-height': `${headerHeight}px` } as CSSProperties}
    >
      <FileHeader
        entry={headerEntry}
        callMarks={callMarksHeader}
        callMarksLanguage={callMarksLanguage === null ? undefined : langDisplayName(callMarksLanguage)}
        onSelectFile={() => focusUnit(entry.path, null)}
        expanded={expanded}
        flash={flash}
        current={selection.path === entry.path && selection.decl === null}
        stuck={stuck}
        atEnd={atEnd}
        parseError={parseError}
        stickyUnit={stickyEntry}
        stickyUnitSinceViewedActive={
          // Review m8: `stickyEntry.since_viewed` too, not just the fetched
          // response's own key set — the response stays cached past a
          // Viewed toggle now (review m4), so `sinceViewedActiveKeys` alone
          // can still name a key that's no longer `since_viewed`.
          stickyEntry !== null && stickyEntry.since_viewed && sinceViewedActiveKeys.has(stickyEntry.key)
        }
        // Issue #1510: the file-level pill (a file without declaration units). The live `entry.since_viewed` too,
        // for the same reason as above (the response stays cached past a Viewed toggle).
        fileSinceViewedActive={entry.since_viewed && sinceViewedActiveKeys.has('')}
        onFoldSticky={onFoldSticky}
        threadCount={threadCount}
        pendingCount={pendingCount}
        annotations={boundAnnotations}
        hideComments={hideComments}
        onCommentOnFile={
          commentModes.comment
            ? () => {
                if (entry.collapsed) setFileState({ path: entry.path, patch: { collapsed: false } });
                openFileCommentDraft(entry.path);
                revealFileDraft();
              }
            : undefined
        }
        headerRef={setHeaderEl}
        foldAllMode={foldAllState}
        onFoldAll={onFoldAll}
        keptForDraft={keptForDraft}
        onToggleExpand={() => {
          if (entry.collapsed && entry.viewed) {
            // Issue #933 (docs/design.md §7 "Viewed のファイルを開くと中身も開く"):
            // reopening a Viewed file is for re-reading it, so drop its
            // temporary opens / folds and open its changed declarations like
            // the fold-all toggle's "expand" (deferred until the diff is in;
            // the file's `collapsed: false` is written as always, but no
            // declaration's `collapsed` is). The request is only made when
            // there is a changed declaration to open: a file without one
            // (too large, no declarations) mounts nothing that would spend it,
            // and it would linger until a later forced diff.
            const state = useAppStore.getState();
            state.resetFileFolds(entry.path);
            if (canFoldAll(entry.decls) && !entry.too_large) state.requestDeclExpand(entry.path);
            setFileState({ path: entry.path, patch: { collapsed: false } });
          } else {
            setFileState({ path: entry.path, patch: { collapsed: !entry.collapsed } });
          }
          focusUnit(entry.path, null);
        }}
        onToggleViewed={(viewed) => {
          setFileState({
            path: entry.path,
            patch: viewed ? { viewed: true, collapsed: true } : { viewed: false, collapsed: false },
          });
          // The cursor goes to the file header either way. A mouse click on
          // a header in place never scrolls (`focusUnit`, `scroll: false`;
          // docs/design.md §7, Issue #759) — unlike the keyboard `v`
          // handler's `selectPath`. EXCEPT setting Viewed on a STUCK header
          // (Issue #1027): the folded header's real position is above the
          // viewport and the stuck stand-in just vanished, so scroll back to
          // it like `v`. `stuck` is the value of the render the press came
          // from. The fold only drops it later, through the `expanded` change
          // and the effect above that resets `stuck`, so no ref is needed.
          if (viewed && stuck) selectPath(entry.path);
          else focusUnit(entry.path, null);
        }}
        onToggleStickyDeclViewed={onToggleStickyDeclViewed}
        isMarkdown={isMarkdown && !entry.too_large}
        renderedMode={renderedMode}
        onSetRenderedMode={setRendered}
        isSvg={isSvg}
        svgRendered={svgRendered}
        onSetSvgRendered={setSvgRendered}
        hasStories={hasStories}
        storiesOn={storiesOn}
        onToggleStories={() => setStorybookPanelPath(storiesOn ? null : storiesPath, entry.path)}
        matchCount={matchCount}
      />
      {(expanded || fileLevelDraft !== null) && (
        <FileCommentsBlock
          sessionId={sessionId}
          path={entry.path}
          // A folded file shows only what its draft needs: the editor (a new or lost one), or the thread being replied to / edited.
          threads={expanded ? fileLevelThreads : foldedFileThreads}
          draft={newFileLevelDraft}
          lostDraft={fileDraftLost ? fileLevelDraft : null}
          lostHint={lostHint}
          onRevealDraft={revealFileDraft}
          editingThreadId={editingFileThreadId}
          modes={commentModes}
          headMatches={commentsHeadMatches}
          hideComments={hideComments}
          threadFolds={threadFolds}
          setThreadFolded={setThreadFolded}
        />
      )}
      {expanded && largeUnforced && (
        <div className={`${styles.status} ${styles.tooLarge}${forceFailed ? ` ${styles.error}` : ''}`}>
          {/* A failed fetch reads like `FileDiffBody`'s own (the error's message), and the button asks again. */}
          <span>{forceFailed ? forceQuery.error.message : t('diff.file.tooLarge')}</span>
          <Button
            variant="primary"
            size="sm"
            busy={forceLoading}
            disabled={forceLoading}
            onClick={() => {
              setForceShown(entry.path, forceToken);
              if (forceFailed) {
                void forceQuery.refetch();
              } else if (forced && !forceLoading) {
                void qc.invalidateQueries({ queryKey: keys.session(sessionId), exact: true });
                void forceQuery.refetch();
              }
            }}
          >
            {forceLoading ? t('common.loading') : t('diff.file.showAnyway')}
          </Button>
        </div>
      )}
      {expanded && forcedDiff && (
        <FileDiffBody
          sessionId={sessionId}
          entry={entry}
          scrollElRef={scrollElRef}
          contentRef={contentRef}
          onToggleDeclViewed={onToggleDeclViewed}
          onStickyUnitChange={setSticky}
          headerHeight={headerHeight}
          isPullRequest={isPullRequest}
          commentsHeld={commentsHeld}
          questionsAllowed={askAllowed}
          sessionHeadSha={sessionHeadSha}
          nearStart={nearStart}
          force
        />
      )}
      {expanded && !entry.too_large && isMarkdown && renderedMode && (
        <RenderedDiff
          sessionId={sessionId}
          path={entry.path}
          enabled
          isPullRequest={isPullRequest}
          commentsHeld={commentsHeld}
          questionsAllowed={askAllowed}
          sessionHeadSha={sessionHeadSha}
          repo={repo}
          baseSha={baseSha}
          onToggleDeclViewed={onToggleDeclViewed}
          onStickyUnitChange={setSticky}
          headerHeight={headerHeight}
          scrollElRef={scrollElRef}
        />
      )}
      {expanded && !entry.too_large && !(isMarkdown && renderedMode) && (
        <FileDiffBody
          sessionId={sessionId}
          entry={entry}
          scrollElRef={scrollElRef}
          contentRef={contentRef}
          onToggleDeclViewed={onToggleDeclViewed}
          onCallMarksHeader={setCallMarksHeader}
          onStickyUnitChange={setSticky}
          headerHeight={headerHeight}
          isPullRequest={isPullRequest}
          commentsHeld={commentsHeld}
          questionsAllowed={askAllowed}
          sessionHeadSha={sessionHeadSha}
          nearStart={nearStart}
          sinceViewedHold={sinceViewedHold}
        />
      )}
      {(expanded || draftWithoutBody) && (
        <CommentsTail
          sessionId={sessionId}
          path={entry.path}
          tailThreads={effectiveTailThreads}
          rows={commentRows ?? EMPTY_ROWS}
          headMatches={commentsHeadMatches}
          hideComments={hideComments}
          draftForFile={isNewDraftForFile || draftLost ? draftForFile : null}
          draftPlacement={effectiveDraftPlacement}
          foldedForm={draftWithoutBody}
          rowsPending={rowsPending}
          lostHint={lostHint}
          onRevealDraft={revealFileDraft}
          editorPosition={editorPosition}
          forcedThreadId={effectiveForcedThreadId}
          threadFolds={threadFolds}
          setThreadFolded={setThreadFolded}
          collapsed={tailFolds.get(entry.path) ?? false}
          setCollapsed={setTailFolded}
          showRangeHint={!inRenderedMode}
          renderedMode={inRenderedMode}
          diffHidden={largeUnforced}
          noLineHint={fileDiffCache.data?.binary === true || entry.image != null}
          modes={commentModes}
        />
      )}
      {expanded && (
        <OutdatedBlock
          sessionId={sessionId}
          path={entry.path}
          threads={outdatedThreads}
          rows={commentRows ?? EMPTY_ROWS}
          headMatches={commentsHeadMatches}
          hideComments={hideComments}
          threadFolds={threadFolds}
          setThreadFolded={setThreadFolded}
          forcedThreadId={outdatedForcedThreadId}
          open={outdatedOpen.get(entry.path) ?? false}
          setOpen={setOutdatedOpen}
        />
      )}
    </div>
  );
});

/**
 * The file's trailing "Outside the diff" block (M4 段階 4b, docs/design.md
 * §16 "スレッド"): threads `lib/comments.ts`'s `placeThreads` couldn't
 * place inline for this file (outdated ones that carry the viewer's own
 * pending comment, or unplaced because the session's diff doesn't match
 * GitHub's current head; purely-published outdated threads go to
 * `OutdatedBlock` instead), plus — when `draftPlacement`
 * says so — a NEW draft's editor (an EDIT/REPLY never lands here — see
 * `isNewDraftForFile`'s own doc; either renders inside its thread's own
 * `ThreadCard`, which is already one of `tailThreads` below when that
 * thread itself is tail-placed). A plain, prop-driven component: every
 * input is computed once by `FileDiffSection` (which already has
 * `rows`/`decls`/`useThreads` on hand for `FileHeader`'s own counts), not
 * re-fetched/re-derived here a second time.
 *
 * Renders nothing when there are no cards AND the draft doesn't belong
 * here (`draftPlacement === 'inline'` or `'none'`) — `hideComments` true
 * empties `tailThreads` at the call site (`FileDiffSection`), but an
 * orphaned/folded NEW draft still has to be shown somewhere even then
 * (docs/design.md §16: hiding removes only the CARDS, never the editor) —
 * and (M4 段階 4b review fix, S1a) so does an EDIT/REPLY's own target
 * thread, via `forcedThreadId`.
 */
function CommentsTail({
  sessionId,
  path,
  tailThreads,
  rows,
  headMatches,
  hideComments,
  draftForFile,
  draftPlacement,
  foldedForm,
  rowsPending,
  lostHint,
  onRevealDraft,
  editorPosition,
  forcedThreadId,
  threadFolds,
  setThreadFolded,
  collapsed,
  setCollapsed,
  showRangeHint,
  renderedMode,
  diffHidden,
  noLineHint,
  modes,
}: {
  sessionId: number;
  /** Issue #774: the tabs the leftover NEW draft's editor offers
   * (`FileDiffSection`'s `commentModes`). */
  modes: CommentModes;
  /** Issue #52: a `too_large` file whose diff isn't shown (not forced) — the
   * threads and a leftover NEW draft are here for lack of rows to sit on. */
  diffHidden: boolean;
  /** An image / binary file has no lines: the folded note ("this line is folded") would be wrong, so none. */
  noLineHint: boolean;
  /** docs/design.md §20 "検索" 段階 2a "b4": needed only to key `collapsed`/
   * `setCollapsed` (below) by file — everything else here already works off
   * `tailThreads`/the other plain props, same as before this prop existed. */
  path: string;
  tailThreads: LineThread[];
  /** The file's diff rows, for a tail `ThreadCard`'s suggested-change original lines. */
  rows: readonly DiffRow[];
  headMatches: boolean;
  hideComments: boolean;
  draftForFile: LineCommentDraft | null;
  /** `'lost'`: a reply / edit whose thread (comment) is gone (docs/design.md §16 "送り先が消えた下書き"): the editor is here with
   * Submit off and `lostHint` as the note; no tabs, range hint or Suggest change (nothing to suggest on). */
  draftPlacement: 'inline' | 'folded' | 'orphan' | 'lost' | 'none';
  /** The file is folded and this block carries only its draft: no "Outside the diff" heading (the thread is a line's, not outside it). */
  foldedForm: boolean;
  /** The file is open but its rows are not read yet: every thread and the draft are drawn here for now and move into the rows when they arrive (the diff's reveal lands instead of only aligning: Issue #1585). */
  rowsPending: boolean;
  lostHint: string | undefined;
  /** Brings the lost draft's editor into view when the reader asks for the draft again. */
  onRevealDraft: () => void;
  editorPosition: string;
  /** M4 段階 4b review fix (S1a): the one thread id (if any) that must stay
   * visible regardless of `hideComments` or this block's own manual
   * `collapsed` — it holds an open EDIT/REPLY editor. `null` when nothing
   * needs the exception. */
  forcedThreadId: string | null;
  threadFolds: Map<string, boolean>;
  setThreadFolded: (threadId: string, folded: boolean) => void;
  /** `false` in rendered mode (M4 "Markdown" k3 stage b, #37,
   * docs/design.md §19 "レンダー差分", decision b4 "Popover": "No range
   * hint: multi-line ranges aren't offered in rendered mode") — a NEW
   * draft's editor never offers range-setting there, so the
   * raw view's own dashed hint under the textarea would be actively wrong.
   * `true` everywhere else (the raw view, unchanged from before this
   * prop existed). */
  showRangeHint: boolean;
  /** `true` in rendered mode — a `'folded'` NEW draft there means "the
   * line is commentable but maps to no rendered `Unit`" (a table
   * delimiter row, a blank line between blocks), not "hidden by a
   * collapsed declaration/`h`" the way raw mode's `'folded'` does, so the
   * hint text differs (decision b4 "Tail"). Also picks the header's own
   * `headMatches`-true wording below (M4 review fix nit): "no longer on a
   * line of this diff" describes a raw-mode row that scrolled out of the
   * diff, not a thread sitting on a table delimiter row or a blank line
   * between blocks (a real, current line — just not one any `Unit` covers). */
  renderedMode: boolean;
  /** docs/design.md §20 "検索" 段階 2a "b3": whether this block is manually
   * collapsed — `store.ts`'s `tailFolds`, lifted out of this component's own
   * `useState` (2026-09-21's original home for it) so a search landing on a
   * tail-placed comment (`FileDiffSection.tsx`'s own new landing effect) can
   * force it back open from outside. Defaults to `false` (expanded), same as
   * the `useState` it replaces. */
  collapsed: boolean;
  setCollapsed: (path: string, collapsed: boolean) => void;
}) {
  const t = useT();
  const diffLayout = useAppStore(selectShownDiffLayout);
  const forcedCard = forcedThreadId !== null ? tailThreads.find((t) => t.id === forcedThreadId) : undefined;
  const cards = hideComments ? (forcedCard ? [forcedCard] : []) : tailThreads;
  const showEditor = draftPlacement === 'folded' || draftPlacement === 'orphan' || draftPlacement === 'lost';
  const forceOpen = showEditor || forcedCard !== undefined;
  if (cards.length === 0 && !showEditor) return null;
  // While manually collapsed, only the forced card (if any) still shows —
  // every OTHER card respects the collapse, same as it respects
  // `hideComments` above.
  const visibleCards = collapsed ? (forcedCard ? [forcedCard] : []) : cards;
  // Issue #229 (docs/design.md §2 "Unified 表示" "スレッドと「+」"): in the
  // one-column layout the block is one column too — LEFT cards first (the
  // same LEFT → RIGHT order as under a context line), each side marked by
  // `unifiedSideMarks` with nothing above to tell it (`sided`): LEFT always
  // `base`, RIGHT `head` only when a LEFT card (or a LEFT draft) is here too.
  const unified = diffLayout === 'unified';
  const draftSide = showEditor && draftForFile ? draftForFile.side : null;
  // Split keeps its own order (every card in `cards` order, the editor
  // last — each placed in its side's column by `.tailLeft`/`.tailRight`);
  // Unified goes LEFT cards, a LEFT draft, RIGHT cards, a RIGHT draft
  // (`unifiedTailOrder`, review n1).
  const entries: ({ kind: 'thread'; thread: LineThread } | { kind: 'draft' })[] = unified
    ? unifiedTailOrder(visibleCards, draftSide)
    : [...visibleCards.map((thread) => ({ kind: 'thread' as const, thread })), ...(draftSide ? [{ kind: 'draft' as const }] : [])];
  const marks = unifiedSideMarks(unified, visibleCards.some((t) => t.side === 'left') || draftSide === 'left');
  // Built here: the map below names its thread `t`.
  const goneHint = draftLineGoneHint(t);
  const foldedHint = draftForFile && !noLineHint
    ? diffHidden
      ? draftDiffHiddenHint(t)
      : draftLineFoldedHint(renderedMode, draftForFile.line, t)
    : undefined;

  return (
    <div className={commentStyles.tail} {...(rowsPending ? { 'data-rows-pending': '' } : {})}>
      {cards.length > 0 && !foldedForm && (
        <button
          type="button"
          className={commentStyles.tailHead}
          onClick={() => setCollapsed(path, !collapsed)}
          aria-expanded={!collapsed}
          title={collapsed ? t('diff.threads.show') : t('diff.threads.hide')}
        >
          <Chevron open={!collapsed} size={10} />
          <b className={commentStyles.tailCount}>{t('diff.threads.outside', { n: cards.length })}</b>
          <span className={commentStyles.tailWhy}>
            {headMatches
              ? diffHidden
                ? t('diff.threads.whyHidden')
                : renderedMode
                ? t('diff.threads.whyRendered')
                : t('diff.threads.whyGone')
              : t('diff.threads.whyStale')}
          </span>
        </button>
      )}
      {(!collapsed || forceOpen) && (
        <div className={unified ? `${commentStyles.tailBody} ${commentStyles.tailBodyUnified}` : commentStyles.tailBody}>
          {entries.map((entry) => {
            if (entry.kind === 'draft') {
              if (!draftForFile) return null;
              if (draftPlacement === 'lost') {
                return (
                  <div key="draft" className={draftForFile.side === 'left' ? commentStyles.tailLeft : commentStyles.tailRight} data-file-draft="">
                    <CommentEditor
                      sessionId={sessionId}
                      position={editorPosition}
                      side={draftForFile.side}
                      sideMark={draftForFile.side === 'left' ? marks.left : marks.right}
                      disabledHint={lostHint}
                      onOpen={onRevealDraft}
                      spendOnMount
                    />
                  </div>
                );
              }
              return (
                <CommentEditor
                  key="draft"
                  sessionId={sessionId}
                  position={editorPosition}
                  side={draftForFile.side}
                  placement="tail"
                  rows={rows}
                  showRangeHint={showRangeHint}
                  modes={modes}
                  sideMark={draftForFile.side === 'left' ? marks.left : marks.right}
                  // 'orphan': the line is genuinely gone — Submit disabled.
                  // 'folded': the line is real, just not rendered right now
                  // (a collapsed declaration, or hidden by `h` — raw mode) OR
                  // maps to no `Unit` at all (rendered mode, `renderedMode`)
                  // — Submit stays enabled either way, only the hint text says so.
                  disabledHint={draftPlacement === 'orphan' ? goneHint : undefined}
                  infoHint={draftPlacement === 'folded' ? foldedHint : undefined}
                />
              );
            }
            const t = entry.thread;
            const folded = threadFolds.get(t.id) ?? t.resolved;
            return (
              <div key={t.id} className={t.side === 'left' ? commentStyles.tailLeft : commentStyles.tailRight}>
                <ThreadCard
                  sessionId={sessionId}
                  thread={t}
                  headMatches={headMatches}
                  folded={folded}
                  onToggleFold={() => setThreadFolded(t.id, !folded)}
                  sideMark={t.side === 'left' ? marks.left : marks.right}
                  rows={rows}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The "File comments" section under the file's header, above the hunks (Issue
 * #801, docs/design.md §16 "ファイル単位のコメント"): the file's own threads
 * (`subject: 'file'`) as `ThreadCard`s, an outdated one marked "Outdated" in
 * place, and a NEW "Comment on this file" draft's editor at the end. Shown
 * whenever the file is open — a diff that is too large, LFS, binary, an image
 * and the rendered view included, those are the files that most need it.
 * `hideComments` (`c`) hides it with its header, except a thread with an open
 * reply / edit editor (`editingThreadId`) and a new draft's editor. Always
 * open: it has no fold of its own (a thread card folds itself).
 */
function FileCommentsBlock({
  sessionId,
  path,
  threads,
  draft,
  editingThreadId,
  headMatches,
  hideComments,
  threadFolds,
  setThreadFolded,
  modes,
  lostDraft,
  lostHint,
  onRevealDraft,
}: {
  sessionId: number;
  path: string;
  /** What the new draft's editor may do (a held head blocks Submit). */
  modes: CommentModes;
  threads: FileThread[];
  /** A NEW draft for this file (not an edit or a reply). */
  draft: FileCommentDraft | null;
  /** A reply / edit of a file thread (comment) that is gone (docs/design.md §16 "送り先が消えた下書き"): its editor is at the end
   * with Submit off and `lostHint` as the note. */
  lostDraft: FileCommentDraft | null;
  lostHint: string | undefined;
  onRevealDraft: () => void;
  /** The thread with an open reply / edit editor, which stays visible even when comments are hidden. */
  editingThreadId: string | null;
  headMatches: boolean;
  hideComments: boolean;
  threadFolds: Map<string, boolean>;
  setThreadFolded: (threadId: string, folded: boolean) => void;
}) {
  const t = useT();
  const cards = hideComments ? threads.filter((t) => t.id === editingThreadId) : threads;
  if (cards.length === 0 && !draft && !lostDraft) return null;
  return (
    <div className={`${commentStyles.tail} ${commentStyles.fileComments}`} data-file-comments={path}>
      <div className={`${commentStyles.tailHead} ${commentStyles.fileCommentsHead}`}>
        <b className={commentStyles.tailCount}>{t('diff.threads.fileComments')}{cards.length > 0 ? ` · ${cards.length}` : ''}</b>
      </div>
      <div className={`${commentStyles.tailBody} ${commentStyles.tailBodyUnified}`}>
        {cards.map((t) => {
          const folded = threadFolds.get(t.id) ?? t.resolved;
          return (
            <div key={t.id} className={commentStyles.tailLeft}>
              <ThreadCard
                sessionId={sessionId}
                thread={t}
                headMatches={headMatches}
                folded={folded}
                onToggleFold={() => setThreadFolded(t.id, !folded)}
                rows={EMPTY_ROWS}
              />
            </div>
          );
        })}
        {draft && (
          <div className={commentStyles.tailLeft} data-file-draft="">
            <CommentEditor sessionId={sessionId} position={filePositionLabel(t)} modes={modes} bare />
          </div>
        )}
        {lostDraft && (
          <div className={commentStyles.tailLeft} data-file-draft="">
            <CommentEditor sessionId={sessionId} position={filePositionLabel(t)} disabledHint={lostHint} onOpen={onRevealDraft} spendOnMount bare />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The file's trailing "Outdated" block (Issue #42, docs/design.md §16
 * "outdated の公開済みスレッド"): purely-published outdated threads
 * (`isPublishedOutdated`), after "Outside the diff", collapsed unless
 * `open`. Same header shape as `CommentsTail`'s, same cards
 * (`ThreadCard`, with the same actions as an inline card — #823),
 * same LEFT → RIGHT order and side marks in Unified. `hideComments` (`c`)
 * hides it with its header, except `forcedThreadId`'s card: a thread with an
 * open reply/edit editor never goes invisible (docs/design.md §16 "スレッド"),
 * so it shows even while the block is closed or hidden, as in `CommentsTail`.
 * There's no NEW-draft editor here — a thread with the viewer's own pending
 * comment never lands in this block.
 */
function OutdatedBlock({
  sessionId,
  path,
  threads,
  rows,
  headMatches,
  hideComments,
  forcedThreadId,
  threadFolds,
  setThreadFolded,
  open,
  setOpen,
}: {
  sessionId: number;
  path: string;
  threads: LineThread[];
  rows: readonly DiffRow[];
  headMatches: boolean;
  hideComments: boolean;
  /** The one thread id (if any) that stays visible regardless of
   * `hideComments` or `open` — it holds an open reply/edit editor. */
  forcedThreadId: string | null;
  threadFolds: Map<string, boolean>;
  setThreadFolded: (threadId: string, folded: boolean) => void;
  open: boolean;
  setOpen: (path: string, open: boolean) => void;
}) {
  const t = useT();
  const diffLayout = useAppStore(selectShownDiffLayout);
  const forcedCard = forcedThreadId !== null ? threads.find((t) => t.id === forcedThreadId) : undefined;
  const cards = hideComments ? (forcedCard ? [forcedCard] : []) : threads;
  if (cards.length === 0) return null;
  const visibleCards = open ? cards : forcedCard ? [forcedCard] : [];
  const unified = diffLayout === 'unified';
  const entries = unified
    ? unifiedTailOrder(visibleCards, null)
    : visibleCards.map((thread) => ({ kind: 'thread' as const, thread }));
  const marks = unifiedSideMarks(unified, visibleCards.some((t) => t.side === 'left'));

  return (
    <div className={commentStyles.tail}>
      <button
        type="button"
        className={commentStyles.tailHead}
        onClick={() => setOpen(path, !open)}
        aria-expanded={open}
        title={open ? t('diff.threads.hide') : t('diff.threads.show')}
      >
        <Chevron open={open} size={10} />
        <b className={commentStyles.tailCount}>{t('diff.threads.outdated', { n: cards.length })}</b>
        <span className={commentStyles.tailWhy}>{t('diff.threads.outdatedWhy')}</span>
      </button>
      {visibleCards.length > 0 && (
        <div className={unified ? `${commentStyles.tailBody} ${commentStyles.tailBodyUnified}` : commentStyles.tailBody}>
          {entries.map((entry) => {
            if (entry.kind !== 'thread') return null;
            const t = entry.thread;
            const folded = threadFolds.get(t.id) ?? t.resolved;
            return (
              <div key={t.id} className={t.side === 'left' ? commentStyles.tailLeft : commentStyles.tailRight}>
                <ThreadCard
                  sessionId={sessionId}
                  thread={t}
                  headMatches={headMatches}
                  folded={folded}
                  onToggleFold={() => setThreadFolded(t.id, !folded)}
                  sideMark={t.side === 'left' ? marks.left : marks.right}
                  rows={rows}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Issue #1075 (docs/design.md §58): a loaded `SplitDiff` wakes within this
 * distance of the pane (same as the fetch latch's `rootMargin`)... */
export const WAKE_MARGIN_PX = 400;
/** ...and sleeps beyond `max(2 x pane height, this)`; the floor keeps the sleep
 * margin well outside the wake margin when the pane is small or the height read
 * has since gone stale. */
const DORMANT_MIN_MARGIN_PX = 1600;

/**
 * `nearViewport` starts `false` (or `true` immediately if this browser has
 * no `IntersectionObserver` at all — see its initializer) and latches to
 * `true` the first time this section's body comes within `400px` of
 * the scroll pane's visible area (an `IntersectionObserver` rooted at
 * `scrollElRef`, matching GitHub's PR diff lazy-loading) — never back to
 * `false`, per docs/design.md §2 "遅延取得": a file that's been
 * fetched once stays fetched, it doesn't get re-collapsed just because the
 * user scrolled back away from it. `400px` (down from an original `1000px`):
 * a placeholder is only as tall as `estimatedHeightPx` (below) guesses, and a
 * file with few changed lines has a small guess, so `1000px`
 * admitted *dozens* of sections at once whenever a click jumped straight to
 * a file far down the tree — all firing their fetch, then growing to their
 * real height and shoving the actual target down well after the initial
 * scroll, which is exactly the "long jump lands somewhere else" bug this
 * (together with `estimatedHeightPx` and `isSelected` below) fixes.
 *
 * `isSelected` (the file this section belongs to is the one just navigated
 * to — from the FileTree, or j/k) *also* enables fetching, independent of
 * `nearViewport`: a click should start loading its target immediately, not
 * wait on the `IntersectionObserver` callback, which only fires after the
 * jump has already happened (a scroll, then a layout/paint, then the
 * observer's own callback queue) — by which point every section the jump
 * passed over already got a head start on this one otherwise.
 *
 * Until fetching starts (or while the request is in flight), this renders
 * the same "Loading diff…" placeholder either way — same element, sized to
 * `estimatedHeightPx` (see `estimateDisplayedRows`) rather than a fixed
 * height, so there's much less of a jump once the real content swaps in.
 * `diffQuery.data` overrides this and renders immediately regardless of
 * `nearViewport`/`isSelected`: a `useQuery` returns whatever is already
 * cached even while `enabled` is false (only a new *fetch* is what's
 * gated), so a file that was fetched earlier (expanded, then collapsed,
 * then expanded again, or across a session switch and back) already has
 * its data on hand the instant this remounts — without this, it would
 * still flash the placeholder for at least one frame despite nothing
 * actually needing to be fetched.
 *
 * What is observed is the element wrapping the whole body (Issue #876,
 * docs/design.md §2 "遅延取得"): a plain `<div>` (no position or other style)
 * around whichever branch below renders — the placeholder (which has its
 * estimated height), the diff, an image, an error. Because it spans the
 * whole body, it intersects as soon as ANY part of the body comes within
 * `400px`, so entering a long file from below, or landing mid-body after a
 * big scroll jump, still counts. Nothing inside the body is `position:
 * sticky` (only `FileHeader`, a sibling of this wrapper, is), and `.status` /
 * `.grid` round their own corners, so wrapping changes nothing visually.
 * This component doesn't exist at all until `entry.collapsed` is false, so
 * there's nothing to observe before a file is expanded. It used to observe
 * the placeholder only; when `diffQuery.data` is already cached the
 * placeholder is never rendered, so a file reopened with a cache that a push
 * had since invalidated (Viewed-collapsed, then changed; or hidden by `h`,
 * then shown again) never set `nearViewport`, and the stale diff of the old
 * head stayed until the file was selected. Now it's observed either way, and
 * `useFileDiff` (`staleTime: Infinity`) only refetches if the cache carries
 * an invalidation mark, so a file with a fresh cache costs no extra request.
 */
function FileDiffBody(props: FileDiffBodyProps) {
  const { scrollElRef } = props;
  // Initialized from a function so `typeof IntersectionObserver` is only
  // ever read once (on mount), not on every render — and, more importantly,
  // so a browser without it starts already-`true` rather than needing an
  // effect to flip it (which `set-state-in-effect` lint rules flag, for
  // good reason: it costs an extra render for something knowable up front).
  const [nearViewport, setNearViewport] = useState(() => props.nearStart?.current.has(props.entry.path) === true || typeof IntersectionObserver === 'undefined');
  // Held in state (a callback ref), not a ref object: the effect below must
  // re-run when the wrapper is (re)attached, which a ref's `.current` can't
  // trigger.
  const [body, setBody] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (nearViewport || !body) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          // Redundant with the cleanup below once this effect re-runs
          // (`nearViewport` flips true), but disconnects right away rather
          // than waiting for that re-render, so a since-stale observer
          // can't fire again in the meantime.
          observer.disconnect();
        }
      },
      { root: scrollElRef.current, rootMargin: `${WAKE_MARGIN_PX}px 0px` },
    );
    observer.observe(body);
    return () => observer.disconnect();
  }, [nearViewport, body, scrollElRef]);

  // Issue #1075 (docs/design.md §58): whether this body is close enough to
  // the viewport to be drawn, separate from the fetch latch above (which never
  // goes back). Wakes at the same `400px` as the latch, sleeps beyond two pane
  // heights (hysteresis). Starts `true`, so nothing is ever drawn dormant
  // before the observer has said where it is; one observer at a time, the
  // other threshold's, so a far-off file costs a single one.
  const [awake, setAwake] = useState(true);
  useEffect(() => {
    // Only once the fetch latch has set: before that there is nothing drawn to
    // put to sleep (a placeholder), and no reason to add an observer to it.
    if (!body || !nearViewport || typeof IntersectionObserver === 'undefined') return;
    const scrollEl = scrollElRef.current;
    const margin = awake
      ? // Read once per (re)subscription, not per resize: a stale value after a
        // zoom is tolerated (§58). The floor keeps it larger than the wake margin.
        Math.max(2 * (scrollEl?.clientHeight ?? 0), DORMANT_MIN_MARGIN_PX)
      : WAKE_MARGIN_PX;
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (!last) return;
        if (awake && !last.isIntersecting) setAwake(false);
        else if (!awake && last.isIntersecting) setAwake(true);
      },
      { root: scrollEl, rootMargin: `${margin}px 0px` },
    );
    observer.observe(body);
    return () => observer.disconnect();
  }, [awake, body, nearViewport, scrollElRef]);

  return (
    // Empty when the content renders nothing, so `FileHeader.module.css`'s
    // `.header:not(:has(~ :not(:empty)))` still rounds a header with no body.
    <div ref={setBody}>
      <FileDiffBodyContent {...props} nearViewport={nearViewport} awake={awake} />
    </div>
  );
}

interface FileDiffBodyProps {
  sessionId: number;
  entry: FileEntry;
  scrollElRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  onToggleDeclViewed: (key: string, viewed: boolean) => void;
  onStickyUnitChange: (sticky: { key: string; toggleFold: (entry: DeclEntry) => void } | null) => void;
  headerHeight: number;
  isPullRequest: boolean;
  commentsHeld: boolean;
  /** Issue #774: already combined with the file's own eligibility. */
  questionsAllowed: boolean;
  sessionHeadSha: string;
  /** Issue #52: the `too_large` file's forced diff (`keys.fileDiffForce`). */
  force?: boolean;
  /** The since-viewed diff is still loading: show the placeholder (decided by `FileDiffSection`, which also places the draft by it). */
  sinceViewedHold?: boolean;
  /** §105: see `Props.nearStart`. */
  nearStart?: RefObject<Set<string>>;
  /** Reports what the file header says about the call marks (docs/design.md §72), `undefined` for none or when the body goes away. */
  onCallMarksHeader?: (state: CallMarksHeaderState | undefined) => void;
}

function FileDiffBodyContent({
  sessionId,
  entry,
  scrollElRef,
  contentRef,
  onToggleDeclViewed,
  onStickyUnitChange,
  headerHeight,
  isPullRequest,
  commentsHeld,
  questionsAllowed,
  sessionHeadSha,
  force = false,
  sinceViewedHold = false,
  onCallMarksHeader,
  nearViewport,
  awake,
}: FileDiffBodyProps & { nearViewport: boolean; awake: boolean }) {
  const t = useT();
  const path = entry.path;
  const isSelected = useAppStore((s) => s.selection.path) === path;
  // Issue #1075 (§58): drawn rows stop for a file far from the viewport, but
  // never for the selected one, nor one a peek request is about to land in.
  // Both are read from the store in this render, so selecting a dormant file
  // wakes it in the same commit its landing effects run in (not via the
  // observer's later callback). Landings all go through `selectDecl` first.
  const peekPending = useAppStore((s) => s.peekRequest?.anchor.path === path);
  const dormant = !awake && !isSelected && !peekPending;
  // #108: read directly from the store rather than threaded down as a prop
  // from `FileDiffSection` — see that component's own comment on why (the
  // image-rendering branch lives entirely inside this function, unlike
  // Markdown's rendered view which is a whole separate top-level branch up
  // there).
  const svgRendered = useAppStore((s) => s.svgRendered);
  // Issue #229 (docs/design.md §2 "Unified 表示"): the placeholder's height
  // guess follows the layout the diff will render in (`estimateDisplayedRows`).
  const diffLayout = useAppStore(selectShownDiffLayout);

  const diffQuery = useFileDiff(sessionId, path, nearViewport || isSelected, force);

  // Issue #137: drops a pending expand this diff can never spend.
  useCancelUnservableDeclExpand(path, diffQuery, nearViewport || isSelected);

  // Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "取得"):
  // fetched ALONGSIDE `diffQuery` above (same `nearViewport || isSelected`
  // gate), not after it — gated on the FILE LIST's own `DeclSummary.since_viewed`
  // (`entry.decls`, loaded well before this file's diff is), not on
  // `diffQuery.data.decls` (which wouldn't exist yet at the moment this
  // fetch needs to start).
  // Issue #1510: a file without declaration units (`entry.since_viewed`) is a candidate under the same conditions.
  const hasSinceViewedCandidate = isSinceViewedCandidate(entry, force);
  const sinceViewedQuery = useSinceViewedDiff(sessionId, path, hasSinceViewedCandidate && (nearViewport || isSelected));
  // Issue #1266 (docs/design.md §72): the dots after the calls on the changed lines, asked for the same
  // files as the diff itself, but not while the body is dormant (§58): the server resolves the files
  // not asked for in 5s last, so a file scrolled past has to stop asking. Never in a commit / Develop
  // Changes (`useCallMarks` is off for `readOnly`), and not for a forced (too large) diff or a Markdown rendered view. The peek cards of an in-diff file read the same query
  // themselves (`PeekPanel`, docs/design.md §10 「カードの中の呼び出しの印」).
  const callMarksWanted = !force && ((nearViewport && awake) || isSelected);
  const callMarksQuery = useCallMarks(sessionId, path, callMarksWanted);
  // What the header says (docs/design.md §72): only for a file a request is made for, and one with a head-side
  // line that can carry a mark: only an `Added` / `Modified` row does. `added` also counts the `Whitespace` rows
  // (`whitespace` of them), so a file with only deletions or only indentation changes has none.
  const callMarksAsked = useCallMarksActive(sessionId, path, callMarksWanted) && entry.added - (entry.whitespace ?? 0) > 0;
  const callMarksHead = diffQuery.data?.head_sha;
  const callMarksHeader = useMemo<CallMarksHeaderState | undefined>(() => {
    if (!callMarksAsked) return undefined;
    const data = callMarksQuery.data;
    // A failed read (a passing 500) shows nothing while it is asked again.
    if (callMarksQuery.isError) return undefined;
    // No answer yet, `pending`, or an answer of another head than the diff's (it is read again): loading.
    // Another head's `progress` says nothing about this one.
    if (!data || (callMarksHead != null && data.head_sha !== callMarksHead)) return { kind: 'loading' };
    if (data.state === 'pending') return { kind: 'loading', progress: data.progress };
    if (data.state === 'unavailable' && data.reason) return { kind: 'unavailable', reason: data.reason };
    return undefined;
  }, [callMarksAsked, callMarksQuery.data, callMarksQuery.isError, callMarksHead]);
  useEffect(() => {
    onCallMarksHeader?.(callMarksHeader);
    return () => onCallMarksHeader?.(undefined);
  }, [onCallMarksHeader, callMarksHeader]);
  const nextCallMarks = useMemo(
    () => callMarksByLineOf(callMarksQuery.data, diffQuery.data?.head_sha),
    [callMarksQuery.data, diffQuery.data?.head_sha],
  );
  // A Viewed toggle changes some marks only: lines whose marks are the same keep their array, so only
  // those rows re-render (`reuseCallMarks`). The "adjust state during render" idiom, like the latch below.
  const [keptCallMarks, setKeptCallMarks] = useState(nextCallMarks);
  const callMarksByLine = reuseCallMarks(keptCallMarks, nextCallMarks);
  if (callMarksByLine !== keptCallMarks) setKeptCallMarks(callMarksByLine);

  // Review m5: a push (`head_updated`) invalidates (not removes — TanStack
  // Query keeps serving the old `data` while a background refetch is in
  // flight) both `keys.fileDiff`/`keys.sinceViewed` under the shared
  // `keys.session(id)` prefix, but the two queries settle independently —
  // this file's `since-viewed` response can still be sitting on the PREVIOUS
  // head for a moment after `diffQuery.data` has already moved to the new
  // one (or vice versa). `sinceViewedHeadMatches` (`lib/sinceViewed.ts`)
  // catches that mismatch and treats the stale response as simply not there
  // yet, rather than pairing one head's rows with the other's declarations.
  const sinceViewedIsFresh = sinceViewedHeadMatches(sinceViewedQuery.data?.head_sha, diffQuery.data?.head_sha);
  const sinceViewedByKey = useMemo(() => {
    if (!hasSinceViewedCandidate || !sinceViewedIsFresh) return null;
    return new Map(sinceViewedQuery.data!.decls.map((d) => [d.key, d]));
  }, [hasSinceViewedCandidate, sinceViewedIsFresh, sinceViewedQuery.data]);
  // Issue #1510: the whole-file diff of a file without declaration units, only while the file list still says
  // `since_viewed` (the response stays cached past a Viewed toggle, review m4/m8).
  const sinceViewedFile = useMemo(() => {
    // `decls == null`: the whole-file unit never comes with declaration units (docs/design.md §6).
    if (!hasSinceViewedCandidate || !sinceViewedIsFresh || !entry.since_viewed || entry.decls != null) return null;
    return sinceViewedQuery.data!.file ?? null;
  }, [hasSinceViewedCandidate, sinceViewedIsFresh, entry.since_viewed, entry.decls, sinceViewedQuery.data]);

  // docs/design.md §2 "画像" LFS section (Issue #148): whether `ImageDiff`
  // has reported a load failure for THIS file's current head lives in the
  // store (`lfsFallback`, shared with search) — not here — so a virtualized
  // unmount/remount keeps the fallback instead of re-trying (flicker). A
  // value recorded at another `head_sha` counts as none (`isLfsFallback`),
  // so a Refresh that moves head gets a fresh attempt without any reset
  // code. The Retry counter is per-path in the store for the same reason:
  // a remount must not restart at 0 and re-request a URL the HTTP cache may
  // remember as failed.
  const lfsFallbackHeadSha = useAppStore((s) => s.lfsFallback[path]);
  const lfsRetryToken = useAppStore((s) => s.lfsRetry[path] ?? 0);
  const setLfsFallback = useAppStore((s) => s.setLfsFallback);
  const retryLfs = useAppStore((s) => s.retryLfs);

  if (diffQuery.data === undefined && (!(nearViewport || isSelected) || diffQuery.isLoading)) {
    const estimatedHeightPx = estimateDisplayedRows(entry, diffLayout) * ROW_HEIGHT;
    // // `key`: a placeholder must be a NEW element when the real content (or an error) takes its place — React would otherwise reuse a
    // same-type div and only drop the attribute. DiffView's scroll compensation learns the estimate is gone from the marked element leaving.
    return (
      <div
        key="estimated-height-placeholder"
        className={styles.status}
        style={{ height: estimatedHeightPx }}
        {...{ [ESTIMATED_HEIGHT_ATTR]: '' }}
      >
        {t('diff.file.loadingDiff')}
      </div>
    );
  }
  // Issue #113 s2 (docs/design.md §6 "取得"): "両方がそろってから描画する（base との差分が一瞬出てから替わるのを避ける）" —
  // a candidate file's `since-viewed` fetch is held to the SAME "still loading" placeholder as `diffQuery` above. The decision
  // (`sinceViewedHold`) is made by `FileDiffSection`, which draws the file's draft at the end of the file meanwhile.
  if (diffQuery.data !== undefined && sinceViewedHold) {
    const estimatedHeightPx = estimateDisplayedRows(entry, diffLayout) * ROW_HEIGHT;
    return (
      <div key="estimated-height-placeholder" className={styles.status} style={{ height: estimatedHeightPx }} {...{ [ESTIMATED_HEIGHT_ATTR]: '' }}>
        {t('diff.file.loadingDiff')}
      </div>
    );
  }
  if (diffQuery.isError) {
    return <div className={`${styles.status} ${styles.error}`}>{diffQuery.error.message}</div>;
  }
  if (!diffQuery.data) {
    return null;
  }
  // #108 ("差分で画像ファイルを画像として表示する"): checked ahead of the plain
  // `binary`/`too_large` fallbacks below — a raster image is always
  // `binary` too (it would otherwise just fall into "Binary file"), and an
  // SVG's `image` sits ALONGSIDE its ordinary text diff, not instead of it.
  // Issue #52: a forced diff of an image over `max_image_bytes` can't show the picture either
  // way (rendered or raw), but its rows are what the threads sit on: fall to the text diff
  // below (a raster's rows are empty and `binary` says so).
  if (diffQuery.data.image && !(force && diffQuery.data.image.too_large)) {
    const image = diffQuery.data.image;
    const diffHeadSha = diffQuery.data.head_sha;
    if (image.too_large) {
      // Deliberately blocks BOTH the image view and the raw text diff for
      // an oversized SVG too, not just the raster case — its `base_bytes`/
      // `head_bytes` are the same raw file bytes either way, so a file too
      // big to hand to the browser as an image is, in practice, too big to
      // be a pleasant text diff either.
      return <div className={styles.status}>{t('diff.image.tooLarge', { size: formatBytes(largestImageBytes(image)) })}</div>;
    }
    // docs/design.md §2 "画像" LFS section: `imageDiffBodyMode` picks
    // between the picture, the pointer's own text diff (a rendered side's
    // `<img>` already failed — the store's `lfsFallback`), or (SVG raw mode only)
    // falling through to the ordinary `SplitDiff` render below, unchanged
    // from before LFS existed.
    const bodyMode = imageDiffBodyMode(
      isSvgPath(path),
      svgRendered,
      image.lfs,
      isLfsFallback(image.lfs, lfsFallbackHeadSha, diffHeadSha),
    );
    if (bodyMode === 'image') {
      const { basePath, headPath } = imageBlobPaths(path, entry.kind, image);
      return (
        <ImageDiff
          sessionId={sessionId}
          basePath={basePath}
          headPath={headPath}
          image={image}
          headSha={diffQuery.data.head_sha}
          retryToken={lfsRetryToken}
          onLfsUnavailable={image.lfs && diffHeadSha !== null ? () => setLfsFallback(path, diffHeadSha) : undefined}
        />
      );
    }
    if (bodyMode === 'lfs_fallback') {
      // Review n1: only a POINTER side is guaranteed small — when only one
      // side is a pointer (right after a `git lfs migrate`, or an
      // `.gitattributes` change mid-PR), the other, real side still runs
      // through the ordinary text caps (`diff_for_change`'s own doc), so
      // `rows` can legitimately be empty here too (`too_large`/`binary`),
      // not just when the pointer text itself failed to parse as an image.
      // Falling straight to `SplitDiff` in that case would render nothing
      // useful — show the same status line the plain (non-LFS) path below
      // would, under the note, instead.
      return (
        <>
          <div className={styles.lfsNote}>
            {t('diff.image.lfsFailed')}
            <Button size="sm" onClick={() => retryLfs(path)}>
              {t('common.retry')}
            </Button>
          </div>
          {diffQuery.data.too_large ? (
            <div className={styles.status}>{t('diff.file.tooLarge')}</div>
          ) : diffQuery.data.binary ? (
            <div className={styles.status}>{t('diff.file.binary')}</div>
          ) : (
            <SplitDiff
              sessionId={sessionId}
              diffFetching={diffQuery.isFetching}
              rows={diffQuery.data.rows}
              path={path}
              scrollElRef={scrollElRef}
              contentRef={contentRef}
              decls={diffQuery.data.decls}
              onToggleDeclViewed={onToggleDeclViewed}
              onStickyUnitChange={onStickyUnitChange}
              headerHeight={headerHeight}
              isPullRequest={isPullRequest}
              commentsHeld={commentsHeld}
              questionsAllowed={questionsAllowed}
              sessionHeadSha={sessionHeadSha}
              sinceViewedByKey={sinceViewedByKey}
              sinceViewedFile={sinceViewedFile}
              dormant={dormant}
              callMarksByLine={callMarksByLine}
            />
          )}
        </>
      );
    }
    // 'text' — an SVG in raw mode: fall through to the ordinary SplitDiff
    // render below, same as always.
  }
  if (diffQuery.data.binary) {
    return <div className={styles.status}>{t('diff.file.binary')}</div>;
  }
  if (diffQuery.data.too_large) {
    // Normally caught earlier by `FileDiffSection`'s own `entry.too_large`
    // (from the files list) before this component even mounts — this is
    // just a defensive fallback for the two caches disagreeing (e.g. the
    // files list hasn't refetched yet after a head update that pushed a
    // file over the size cap, but this file's diff query already has).
    return <div className={styles.status}>{t('diff.file.tooLarge')}</div>;
  }
  return (
    <SplitDiff
      sessionId={sessionId}
      diffFetching={diffQuery.isFetching}
      rows={diffQuery.data.rows}
      path={path}
      scrollElRef={scrollElRef}
      contentRef={contentRef}
      decls={diffQuery.data.decls}
      onToggleDeclViewed={onToggleDeclViewed}
      onStickyUnitChange={onStickyUnitChange}
      headerHeight={headerHeight}
      isPullRequest={isPullRequest}
      commentsHeld={commentsHeld}
      questionsAllowed={questionsAllowed}
      sessionHeadSha={sessionHeadSha}
      sinceViewedByKey={sinceViewedByKey}
      sinceViewedFile={sinceViewedFile}
      dormant={dormant}
      callMarksByLine={callMarksByLine}
    />
  );
}
