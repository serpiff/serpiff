import { useState, type CSSProperties } from 'react';

import type { CheckAnnotation, DeclEntry, FileEntry } from '../../api/types';
import { imageSizeSummary } from '../../lib/bytes';
import { useT } from '../../i18n';
import { declLabel } from '../../lib/decls';
import { useReadOnly } from '../../lib/diffSource';
import { canFoldAll } from '../../lib/foldAll';
import { currentInFileName, fileHeaderText, markTokens, type FileNameSearchMatch } from '../../lib/search';
import { selectIsNarrow, sinceViewedUnitKey, useAppStore } from '../../store';
import { useSearchContext } from '../Search/searchContextValue';
import { Chevron } from '../Chevron/Chevron';
import { AnnotationMark } from './AnnotationMark';
import { CommentPlusIcon } from '../Icons/CommentPlusIcon';
import { CommentsIcon } from '../Icons/CommentsIcon';
import { FoldAllIcon } from '../Icons/FoldAllIcon';
import { RenderedIcon } from '../Icons/RenderedIcon';
import { CallMarksStatus, type CallMarksHeaderState } from './CallMarksStatus';
import { DeclControls, SinceViewedPill } from './DeclControls';
import { IconButton } from '../IconButton/IconButton';
import { Checkbox } from '../Field/Checkbox';
import { Badge } from '../Badge/Badge';
import styles from './FileHeader.module.css';

/** A stable empty array — `search.open` false, or a file with no name
 * matches, both route through this rather than a fresh `[]` each render
 * (the fresh-array-every-render case never actually costs anything extra
 * here, unlike `SplitDiff.tsx`'s per-row `matchesForRow` — but matching that
 * module's own convention keeps the pattern consistent app-wide). */
const EMPTY_FILE_NAME_MATCHES: FileNameSearchMatch[] = [];

/**
 * The header's own path text (`fileHeaderText`'s exact string — the full
 * path, or `${from} → ${path}` for a rename), with docs/design.md §20
 * "検索" 段階 2a "a5"'s highlighting applied when the bar is open and this
 * file has any name matches: `markTokens` over a single plain-text "token"
 * (the same technique `ShikiCode`'s own plain-text fallback uses), current
 * resolved from the STORE-read primitive (`currentPacked`) rather than an
 * object identity, matching `SplitDiff.tsx`'s `Row`/`RenderedDiff.tsx`'s
 * `RowItem` own "read current off the store, not a prop" convention. The
 * `.rename` styling (renamed files only) wraps the WHOLE text either way —
 * highlighting never changes which part of the string counts as "the rename
 * label".
 */
function FileHeaderPath({
  text,
  isRename,
  matches,
  currentPacked,
}: {
  text: string;
  isRename: boolean;
  matches: FileNameSearchMatch[];
  currentPacked: string | null;
}) {
  const content =
    matches.length === 0 ? (
      text
    ) : (
      <>
        {markTokens(
          [{ content: text }],
          matches.map((m) => ({ start: m.start, end: m.end, current: currentPacked === `${m.start}` })),
        ).map((t, i) =>
          t.mark === 'none' ? (
            <span key={i}>{t.content}</span>
          ) : (
            <mark key={i} className={t.mark === 'current' ? styles.searchCurrentMark : styles.searchMatchMark}>
              {t.content}
            </mark>
          ),
        )}
      </>
    );
  return isRename ? <span className={styles.rename}>{content}</span> : content;
}

interface Props {
  entry: FileEntry;
  expanded: boolean;
  /** True for ~1s right after this file was scrolled to (from the
   * FileTree, or j/k) — briefly tints the header so the user can see where
   * they landed. See FileDiffSection.tsx for the timing. */
  flash: boolean;
  /** The durable cursor: this file is what `v` acts on (selected, with no
   * declaration selected inside it). Drawn as a 2px accent bar down the
   * header's left edge, matching the declaration rows' and the tree's. */
  current: boolean;
  /** Whether this header is genuinely PINNED right now by its own
   * `position: sticky` (FileDiffSection.tsx computes this from live
   * geometry — see that file's own comment). Squares off the header's
   * rounded top corners while true: at rest, they match `.section`'s own
   * rounded card top; once stuck, what's "outside" the corner is no
   * longer that card's own background but whatever diff row is currently
   * scrolled underneath it, so rounding them the same way would clip a
   * sliver of that row instead (FileHeader.module.css's own `.stuck`). */
  stuck: boolean;
  /** All of this section's rows have scrolled out above the header
   * (docs/design.md §15 —
   * `FileDiffSection.tsx` computes this from the same live geometry as
   * `stuck`, the instant `stuck`'s own containing block runs out). Rounds
   * the header's corners back — `.stuck`'s reason for squaring them off
   * (a row still flowing underneath) no longer applies once nothing is
   * left to flow: it reads as a closed card instead. */
  atEnd: boolean;
  onToggleExpand: () => void;
  /** The section is kept only for its draft under `h` (docs/design.md §16 "畳んだファイル・`h` の下書き"): no expand / collapse chevron and
   * no fold-all button, since pressing them would change nothing on screen and only write the hidden state. */
  keptForDraft?: boolean;
  /** A click on the header's own surface (not one of its controls):
   * make this file the cursor, without scrolling. */
  onSelectFile: () => void;
  onToggleViewed: (viewed: boolean) => void;
  /** True once this file's diff has been fetched and came back with
   * `decls_unavailable: 'parse_error'` — see `FileDiff.decls_unavailable`. */
  parseError: boolean;
  /** The declaration `SplitDiff`'s virtualizer says is at the top of the
   * viewport right now, for the sticky strip below the header row — `null`
   * hides the strip entirely (no decls, nothing scrolled
   * past yet, etc.; see `SplitDiff`'s `onStickyUnitChange` doc for the full
   * list of when that is). */
  stickyUnit: DeclEntry | null;
  /** Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "トグル"):
   * whether `stickyUnit` (when non-`null`) currently has a confirmed `from
   * viewed`/`from base` toggle to show — the fetched `since-viewed` response
   * actually contains this key, not just `stickyUnit.since_viewed` (see that
   * field's own doc, `api/types.ts`, for why those two can differ). `false`
   * whenever `stickyUnit` is `null` too. */
  stickyUnitSinceViewedActive: boolean;
  /** Issue #1510 (docs/design.md §6 "宣言単位を持たないファイルの前回 Viewed 時点との差分"): whether this
   * file (one without declaration units) has a confirmed since-viewed diff to toggle — the `from viewed` /
   * `from base` pill after the thread count. The file's whole diff is one unit, key `""`, so there is no heading `DeclControls`
   * to carry the pill. Optional (absent = no pill). Hidden while the file is folded. */
  fileSinceViewedActive?: boolean;
  /** The sticky strip's own Viewed checkbox (docs/design.md §7): setting
   * Viewed there scrolls back to the folded row (Issue #1027). */
  onToggleStickyDeclViewed: (key: string, viewed: boolean) => void;
  /** Issue #137 (docs/design.md §7 "ファイルの宣言の一括開閉"): the toggle's
   * state, `lib/foldAll.ts`'s `foldAllMode` — `'expand'` while the file or
   * some changed declaration is folded (the press opens), else `'collapse'`.
   * The button itself shows only for a file with at least one changed
   * declaration (`canFoldAll(entry.decls)`). */
  foldAllMode: 'expand' | 'collapse';
  onFoldAll: () => void;
  /** M4 "Markdown" k3 (#37, docs/design.md §19 "レンダー差分"): whether this
   * file is `.md`/`.markdown` at all — gates showing the rendered/raw
   * toggle button (`RenderedIcon`; `lib/paths.ts`'s `isMarkdownPath`; a
   * non-Markdown file never shows it, and always renders as the raw diff
   * regardless of `renderedMode`). */
  isMarkdown: boolean;
  /** The SESSION-WIDE `rendered`/`raw` toggle (`store.ts`'s `rendered`) —
   * read here for: the icon's shape (`RenderedIcon`'s `rendered`, slash
   * present or not), the button's `aria-pressed`/`aria-label`/`title`, and
   * which way `slashMotion` below animates (draw vs. erase, and dropping a
   * stale motion once the shared value moves off what it was aiming for).
   * `onSetRenderedMode` below flips the shared store value, not anything
   * local to this file. */
  renderedMode: boolean;
  onSetRenderedMode: (on: boolean) => void;
  /** #108 ("差分で画像ファイルを画像として表示する"): whether this file is SVG at
   * all (`lib/paths.ts`'s `isSvgPath`) — gates the rendered/raw toggle
   * below the same way `isMarkdown` gates the Markdown one, just visually
   * identical rather than sharing that button (a file is never both). */
  isSvg: boolean;
  /** The SESSION-WIDE `svgRendered` toggle (`store.ts`) — the SVG
   * counterpart of `renderedMode` above, kept as its own separate setting
   * (see that field's own doc for why). */
  svgRendered: boolean;
  onSetSvgRendered: (on: boolean) => void;
  /** Issue #161 (docs/design.md §21 "Storybook"), widened in stage 3
   * ("コンポーネントとペアの story"): whether this file has a Storybook
   * `stories_path` at all (`entry.stories_path !== undefined`) — either it's
   * itself a story file, or it's a component with a paired one — gates the
   * `Stories` toggle below. */
  hasStories: boolean;
  /** Whether the shared Storybook dock (`components/DiffView/
   * StorybookDock.tsx`, rendered once by `DiffView.tsx` below the diff
   * pane) is currently showing THIS file — `store.ts`'s
   * `storybookPanelPath === entry.path` (`FileDiffSection.tsx`). Only ever
   * `true` for at most one file at a time across the whole session; opening
   * a different file's dock flips this back to `false` here without this
   * component doing anything itself. */
  storiesOn: boolean;
  /** Opens the dock for this file (or closes it, if it's already the one
   * showing) — never replaces this file's own diff body either way. */
  onToggleStories: () => void;
  /** Folds `stickyUnit` from wherever the pane is currently scrolled to —
   * the strip's own ▾, the whole reason the strip exists at all (collapsing
   * a long declaration without scrolling back up to its anchor row first;
   * see FileDiffSection.tsx's `onFoldSticky`). */
  onFoldSticky: () => void;
  /** How many review threads (M4 段階 4b, docs/design.md §16 "スレッド")
   * touch this file — resolved and own-pending-only threads each count as
   * 1, but purely-published outdated threads (the collapsed "Outdated"
   * block, a history) are left out. `0` hides the icon
   * entirely, same convention as `entry.changed_since_viewed`'s badge. */
  threadCount: number;
  /** How many of the viewer's own pending comments (incl. replies) are in
   * this file — shown as a second figure, `--changed` colored, after
   * `threadCount` (`· k`, omitted entirely when `0`). */
  pendingCount: number;
  /** Issue #427 (docs/design.md §29 "差分の上の annotation"): this file's CI annotations that
   * bind to its diff — drawn as the heaviest level's mark and the total, before the thread
   * count. Empty draws nothing. */
  annotations: readonly CheckAnnotation[];
  /** Whether comment cards are currently hidden — drives this icon's inner
   * lines in lockstep with the header bar's own toggle (`CommentsIcon`'s
   * own doc: "件数のアイコンもトグルに同期"). */
  hideComments: boolean;
  /** Issue #801 (docs/design.md §16 "ファイル単位のコメント"): the "Comment on
   * this file" button — opens the file and a new draft at the end of its "File
   * comments" section. Omitted where comments can't be written (not a pull
   * request, the head held, threads unreadable): no button then. */
  onCommentOnFile?: () => void;
  /** Attached to the outer sticky container (a plain callback ref, not
   * `forwardRef` — this is a leaf usage, not a reusable component API) so
   * `FileDiffSection` can measure its actual rendered height for `SplitDiff`
   * (the sticky strip's own visibility threshold and the scroll-to-
   * declaration landing offset both need to know how much of the viewport
   * this chrome covers). Deliberately the OUTER `.header`, not `.headerRow`:
   * `.strip` (below) is `position: absolute` relative to `.header`, so it
   * contributes nothing to `.header`'s own measured height either way —
   * and `FileDiffSection` deliberately leaves it out of `headerHeight`, even
   * while the strip is showing (see that file's own `headerHeight` comment
   * for why folding it in would feed back on itself). */
  headerRef?: (el: HTMLDivElement | null) => void;
  /** docs/design.md §20 "検索": search matches in this
   * file — `0` (renders nothing) while the bar is closed, there's no
   * query, or this file simply has none. `FileDiffSection` passes
   * `useSearchContext().fileMatchCount(entry.path)` straight through
   * (already gated on the bar being open there — see that component's own
   * doc). Reflects whichever mode (raw/rendered) this file is CURRENTLY
   * searched in, same as the diff pane's own highlighting. */
  matchCount: number;
  /** docs/design.md §72 「ファイルヘッダの読み込み中の印」「出せない印」: this file's call marks loading (after 0.5s) or
   * unavailable. Absent for a file no request is made for. */
  callMarks?: CallMarksHeaderState;
  /** The display name of the file's language server, for `callMarks`' `preparing`. */
  callMarksLanguage?: string;
}

export function FileHeader({
  entry,
  expanded,
  flash,
  current,
  stuck,
  atEnd,
  onToggleExpand,
  keptForDraft = false,
  onSelectFile,
  onToggleViewed,
  parseError,
  stickyUnit,
  stickyUnitSinceViewedActive,
  fileSinceViewedActive = false,
  onToggleStickyDeclViewed,
  foldAllMode,
  onFoldAll,
  onFoldSticky,
  threadCount,
  pendingCount,
  annotations,
  hideComments,
  onCommentOnFile,
  headerRef,
  isMarkdown,
  renderedMode,
  onSetRenderedMode,
  isSvg,
  svgRendered,
  onSetSvgRendered,
  hasStories,
  storiesOn,
  onToggleStories,
  matchCount,
  callMarks,
  callMarksLanguage,
}: Props) {
  const t = useT();
  // Which way the view toggle's slash should move, set by that button's own
  // click handler so it animates in the header the reader actually clicked
  // and simply appears (or not) in every other header the shared setting
  // also changed — see `RenderedIcon`'s `animate` prop. The motion is
  // stored with the `renderedMode` it was aiming for (`to`). Once the
  // shared setting moves off `to` — typically another header's toggle, long
  // after this header's own motion finished — the leftover motion class
  // would pin that motion's end state (via `animation-fill-mode: both`)
  // over the actual mode, showing `< >` while rendered or `</>` while raw;
  // so it's cleared below. It's cleared rather than merely ignored while
  // mismatched, so that if the setting later cycles back to `to` the stale
  // motion doesn't match again and replay in a header nobody clicked
  // (2026-09-24, #122).
  const [slashMotion, setSlashMotion] = useState<{ motion: 'draw' | 'erase'; to: boolean } | null>(
    null,
  );
  if (slashMotion && slashMotion.to !== renderedMode) {
    setSlashMotion(null);
  }
  // #108: the SVG toggle's own slash motion — a separate button/setting
  // from Markdown's above, so it needs its own local animation state, with
  // the same "clear once the shared setting moves off `to`" rule (#122).
  const [svgSlashMotion, setSvgSlashMotion] = useState<{ motion: 'draw' | 'erase'; to: boolean } | null>(
    null,
  );
  if (svgSlashMotion && svgSlashMotion.to !== svgRendered) {
    setSvgSlashMotion(null);
  }

  // `entry.decls` (per-file declaration summaries) is present regardless of
  // whether this file's full diff has been fetched — it comes from the
  // files list, not `FileDiff` — so the progress count works even for a
  // collapsed file, unlike `parseError`/`stickyUnit` above (both need the
  // full diff). Counts only CHANGED units (added/deleted/modified) — an
  // `unchanged` one is out of Viewed's scope entirely (docs/design.md §6,
  // "unchanged の宣言は確認対象外"), same rule as the server's own file-level `viewed`
  // derivation, so this never reads e.g. "3 / 20" for a file where only 3
  // of 20 declarations actually changed.
  const changedDecls = entry.decls?.filter((d) => d.status !== 'unchanged') ?? [];
  // docs/design.md §28: a commit's diff has no Viewed (no checkbox, no count).
  const readOnly = useReadOnly();
  const declProgress =
    !readOnly && changedDecls.length > 0
      ? { viewed: changedDecls.filter((d) => d.viewed).length, total: changedDecls.length }
      : null;

  // #108: a raster image has no lines at all (`added`/`removed` are always 0 — it's always `binary`),
  // so `+n -n` would just read as "no changes" for a file that plainly changed. SVG keeps the ordinary
  // line counts (`!isSvg`): it's still a text diff at heart, images or not.
  const imageSizes = entry.image && !isSvg ? imageSizeSummary(entry.image) : null;

  // docs/design.md §20 "検索" 段階 2a "a5"/"b4": `open` gated explicitly, same
  // "a disabled bar keeps answering off the last fetched diff" reasoning
  // `FileDiffSection.tsx`'s own `matchCount` doc explains. `[data-file-header]`
  // (below) is `SearchBar.tsx`'s own "is いま on screen" probe for a
  // `'fileName'` current (`measureCurrentRowRect`).
  const search = useSearchContext();
  // Issue #162 (docs/design.md §2 "インデントだけの変更"): `whitespace` is
  // declared optional on `FileEntry` only so old test fixtures still
  // type-check (see that field's own doc) — the real API always sends it.
  const hasWhitespace = (entry.whitespace ?? 0) > 0;
  const isRename = entry.kind.type === 'renamed';
  const renameFrom = entry.kind.type === 'renamed' ? entry.kind.from : null;
  const headerPathText = fileHeaderText(entry.path, renameFrom);
  const hasLineCounts = imageSizes === null && (entry.added > 0 || entry.removed > 0);
  const hasCounts = imageSizes !== null || hasLineCounts || (imageSizes === null && hasWhitespace) || matchCount > 0;
  const autoViewed = !readOnly && entry.auto_viewed;
  const fileNameMatches = search.open ? search.fileNameMatches(entry.path) : EMPTY_FILE_NAME_MATCHES;
  // The narrow screen draws Markdown raw only (docs/design.md §92): no raw / rendered toggle.
  const narrow = useAppStore(selectIsNarrow);
  const currentPacked = useAppStore((s) => currentInFileName(fileNameMatches, s.searchCurrent));
  // Issue #113 s2 (docs/design.md §6 "トグル"): the sticky strip's own
  // `from viewed`/`from base` pill — same store slice `SplitDiff.tsx`'s anchor-
  // row/folded-row `DeclControls` read, so all three agree.
  const sinceViewedVsBase = useAppStore((s) => s.sinceViewedVsBase);
  const setSinceViewedVsBase = useAppStore((s) => s.setSinceViewedVsBase);

  return (
    <div
      ref={headerRef}
      data-file-header
      className={[
        styles.header,
        flash ? styles.flash : '',
        current ? styles.current : '',
        stuck ? styles.stuck : '',
        atEnd ? styles.atEnd : '',
      ].join(' ')}
    >
      <div
        className={styles.headerRow}
        onClick={(e) => {
          // Only the header's own surface — a click that landed on the
          // expand chevron, the Viewed checkbox (or its label) or any other
          // control inside is that control's business, not a selection.
          if ((e.target as HTMLElement).closest('button, input, label, a')) return;
          onSelectFile();
        }}
      >
        {!keptForDraft && (
          <button
            type="button"
            className={styles.expandButton}
            onClick={onToggleExpand}
            aria-label={expanded ? t('diff.file.collapse') : t('diff.file.expand')}
            title={expanded ? t('diff.collapse') : t('diff.expand')}
          >
            <Chevron open={expanded} size={14} />
          </button>
        )}
        {/* In a crowded row what is only read is hidden whole, never a control (docs/design.md §13
            「ファイルヘッダの場所が足りないとき」): each run of such items sits in a `.fold`, a box one line high
            that wraps, so what does not fit drops out of sight. A new control goes outside those boxes, and a
            box with nothing in it is not drawn. */}
        <span className={styles.pathGroup}>
          {/* The length is the path's width in `ch` (monospace), for its minimum width. */}
          <span className={styles.path} style={{ '--path-chars': headerPathText.length } as CSSProperties}>
            <FileHeaderPath text={headerPathText} isRename={isRename} matches={fileNameMatches} currentPacked={currentPacked} />
          </span>
          {/* Issue #305 (docs/design.md §23 "判定"): right after the name,
              not out with the counts. A long path is ellipsized before it;
              in a crowded row it is the first item hidden (§13). */}
          {entry.generated && (
            <span className={styles.fold}>
              <Badge look="outline" tone="muted" title={t('diff.file.generatedTitle')}>
                {t('diff.file.generated')}
              </Badge>
            </span>
          )}
          <CallMarksStatus state={callMarks} language={callMarksLanguage} />
        </span>
        {(hasCounts || declProgress) && (
          <span className={styles.fold}>
            {hasCounts && (
              <span className={styles.counts}>
                {imageSizes !== null ? (
                  <span>{imageSizes}</span>
                ) : (
                  <>
                    {/* Issue #162 (docs/design.md §2 "インデントだけの変更"):
                        `added`/`removed` already count a `whitespace` row like
                        any other change (`+302 -300`, not `+2 -0`), so no
                        special-casing is needed here — the only addition is the
                        `· k indent-only` breakdown, shown whenever this file has
                        any `whitespace` rows at all. */}
                    {/* One item: one figure shown without the other would mislead. */}
                    {hasLineCounts && (
                      <span>
                        {entry.added > 0 && <span className={styles.added}>+{entry.added}</span>}
                        {entry.removed > 0 && <span className={styles.removed}>-{entry.removed}</span>}
                      </span>
                    )}
                    {hasWhitespace && <span className={styles.indentOnly}>· {t('diff.file.indentOnly', { n: entry.whitespace ?? 0 })}</span>}
                  </>
                )}
                {matchCount > 0 && <span className={styles.searchMatchBadge}>{t('common.matches', { n: matchCount })}</span>}
              </span>
            )}
            {declProgress && (
              <span className={styles.declProgress}>
                {t('diff.file.declProgress', declProgress)}
              </span>
            )}
          </span>
        )}
        {canFoldAll(entry.decls) && !keptForDraft && (
          <IconButton
            frame="outline"
            onClick={onFoldAll}
            pressed={foldAllMode === 'expand'}
            stateInIcon
            label={foldAllMode === 'expand' ? t('diff.file.expandChanged') : t('diff.file.collapseAll')}
          >
            <FoldAllIcon size={14} folded={foldAllMode === 'expand'} />
          </IconButton>
        )}
        {(parseError || entry.changed_since_viewed || annotations.length > 0 || threadCount > 0) && (
          <span className={`${styles.fold} ${styles.foldReview}`}>
            {parseError && (
              <span className={styles.parseErrorNotice}>{t('diff.file.parseError')}</span>
            )}
            {entry.changed_since_viewed && (
              <span className={styles.changedBadge} title={t('diff.changedSinceViewed')}>
                {t('diff.file.changed')}
              </span>
            )}
            <AnnotationMark annotations={annotations} />
            {threadCount > 0 && (
              <span
                className={styles.commentCount}
                title={
                  t('diff.file.threadsTitle', { n: threadCount }) +
                  (pendingCount > 0 ? ` · ${t('diff.file.pendingTitle', { n: pendingCount })}` : '')
                }
              >
                <CommentsIcon size={13} hidden={hideComments} />
                {threadCount}
                {pendingCount > 0 && (
                  <>
                    <span className={styles.commentCountSep}>·</span>
                    <span className={styles.commentCountPending}>{pendingCount}</span>
                  </>
                )}
              </span>
            )}
          </span>
        )}
        {fileSinceViewedActive && expanded && (
          <SinceViewedPill
            vsBase={sinceViewedVsBase.has(sinceViewedUnitKey(entry.path, ''))}
            onToggle={() => setSinceViewedVsBase(entry.path, '', !sinceViewedVsBase.has(sinceViewedUnitKey(entry.path, '')))}
          />
        )}
        {onCommentOnFile && (
          <IconButton frame="outline" onClick={onCommentOnFile} label={t('diff.file.commentOnFile')}>
            <CommentPlusIcon size={14} />
          </IconButton>
        )}
        {/* One button, not a pair: the glyph shows the state the view is IN
            (`</>` rendered, `< >` raw), the way the header bar's own toggles
            do — see `RenderedIcon`. */}
        {isMarkdown && !narrow && (
          <IconButton
            frame="outline"
            pressed={renderedMode}
            stateInIcon
            onClick={() => {
              setSlashMotion({ motion: renderedMode ? 'erase' : 'draw', to: !renderedMode });
              onSetRenderedMode(!renderedMode);
            }}
            title={
              renderedMode
                ? t('diff.file.renderedMarkdownTitle')
                : t('diff.file.rawMarkdownTitle')
            }
            label={renderedMode ? t('diff.file.renderedMarkdown') : t('diff.file.rawLines')}
          >
            <RenderedIcon size={14} rendered={renderedMode} animate={slashMotion?.motion ?? null} />
          </IconButton>
        )}
        {/* #108: SVG's own rendered/raw toggle — visually identical to
            Markdown's above (same button, same `RenderedIcon`), but its
            title/aria-label read "image" instead of "Markdown diff", and
            `rendered` here means "show ImageDiff" rather than "show the
            block-level Markdown view". Never both at once with the
            Markdown button (a file is never both extensions). */}
        {isSvg && (
          <IconButton
            frame="outline"
            pressed={svgRendered}
            stateInIcon
            onClick={() => {
              setSvgSlashMotion({ motion: svgRendered ? 'erase' : 'draw', to: !svgRendered });
              onSetSvgRendered(!svgRendered);
            }}
            title={
              svgRendered
                ? t('diff.file.renderedImageTitle')
                : t('diff.file.rawImageTitle')
            }
            label={svgRendered ? t('diff.file.renderedImage') : t('diff.file.rawLines')}
          >
            <RenderedIcon size={14} rendered={svgRendered} animate={svgSlashMotion?.motion ?? null} />
          </IconButton>
        )}
        {/* Issue #161 (docs/design.md §21): a `▶` ("play") glyph + label,
            not a mode icon like the Markdown/SVG buttons above (those show
            WHICH MODE a view is rendered in — an either/or on the same
            diff — while this opens/closes an entirely separate dock).
            Reuses `Chevron` (`open={false}`) rather than a literal `▶` text
            glyph or a new icon: that component's own doc already explains
            why a drawn triangle beats the `▶` character here (a text glyph
            isn't centered in its own box, so it wobbles when styled) — the
            closed-chevron shape already reads as "play"/"forward" and
            nothing else in this header uses it, so there's no ambiguity
            reusing it here. Its `fill="currentColor"` also means the ON/OFF
            color (below) tints the glyph for free, no separate prop. */}
        {hasStories && (
          <button
            type="button"
            className={storiesOn ? `${styles.storiesToggle} ${styles.storiesToggleOn}` : styles.storiesToggle}
            aria-pressed={storiesOn}
            onClick={onToggleStories}
            title={
              storiesOn
                ? t('diff.file.hideStories')
                : t('diff.file.showStories')
            }
          >
            <Chevron open={false} size={9} />
            {t('diff.file.stories')}
          </button>
        )}
        {/* Issue #305 (docs/design.md §23 "画面"): the box is checked (the
            server reports `viewed = true`); unchecking it drops `auto`. */}
        {autoViewed && (
          <span className={`${styles.fold} ${styles.foldAuto}`}>
            <Badge look="outline" tone="muted" title={t('common.autoViewedTitle')}>
              {t('common.autoViewed')}
            </Badge>
          </span>
        )}
        {!readOnly && (
          <Checkbox
            size="sm"
            tone="viewed"
            className={styles.viewedLabel}
            checked={entry.viewed}
            onChange={(e) => onToggleViewed(e.target.checked)}
            label={t('common.viewed')}
          />
        )}
      </div>
      {stickyUnit && (
        <div className={styles.strip}>
          {/* Unlike the decorative gutter glyph on a currently-visible
              anchor row, this ▾ IS the strip's whole point: it folds the
              unit that's scrolled past its own heading, right from here,
              without scrolling back up to that heading first — see
              FileDiffSection.tsx's `onFoldSticky`. */}
          <button
            type="button"
            className={styles.stripChevron}
            onClick={onFoldSticky}
            aria-label={t('diff.decl.collapse')}
            title={t('diff.collapse')}
          >
            <Chevron open size={10} />
          </button>
          <span className={styles.stripName}>{declLabel(stickyUnit, entry.path)}</span>
          <DeclControls
            status={stickyUnit.status}
            changed={stickyUnit.changed_since_viewed}
            viewed={stickyUnit.viewed}
            onToggleViewed={(viewed) => onToggleStickyDeclViewed(stickyUnit.key, viewed)}
            sinceViewed={
              stickyUnitSinceViewedActive
                ? {
                    vsBase: sinceViewedVsBase.has(sinceViewedUnitKey(entry.path, stickyUnit.key)),
                    onToggle: () =>
                      setSinceViewedVsBase(
                        entry.path,
                        stickyUnit.key,
                        !sinceViewedVsBase.has(sinceViewedUnitKey(entry.path, stickyUnit.key)),
                      ),
                  }
                : null
            }
          />
        </div>
      )}
    </div>
  );
}
