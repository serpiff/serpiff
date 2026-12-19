import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { currentT, useT } from '../../i18n';
import type { RefObject } from 'react';

import { useFileDiff, useRenderedDiff, useSuggestionsMutating, useThreads } from '../../api/queries';
import type { BlobSide, DeclEntry, DiffRow, DiffSide, QuestionThread, RenderedBlock, RenderedMarkdown, RenderedRow, Suggestion, LineThread } from '../../api/types';
import { diffScopeOf, useDiffSource, useReadOnly } from '../../lib/diffSource';
import { findCommentEl } from '../../lib/commentDom';
import type { CommentableSides } from '../../lib/comments';
import { commentableRows, draftPositionLabel, lineThreadsOf } from '../../lib/comments';
import type { FoldOverride } from '../../lib/decls';
import { declLabel, isFolded } from '../../lib/decls';
import { dropColorModeOnly } from '../../lib/colorModeOnly';
import { declDomId } from '../../lib/domId';
import { expandedFolds } from '../../lib/foldAll';
import { isPressOnLayerAbove, pressOrigin } from '../../lib/searchBar';
import { useCancelUnservableDeclExpand } from '../../lib/useCancelUnservableDeclExpand';
import { isHiddenByViewed } from '../../lib/hideViewed';
import type { MarkdownFileUrlContext } from '../../lib/markdownUrls';
import {
  brokenImageInfo,
  buildBrokenImagePlaceholder,
  markdownBlockUrlContext,
  rewriteMarkdownBlockHtml,
  rewriteMergedHtml,
} from '../../lib/markdownUrls';
import type { RangeLine } from '../../lib/declRange';
import type { DeclAnchor, DeclRange, RenderedUnitRef } from '../../lib/renderedComments';
import {
  buildRenderedDisplayItems,
  computeRenderedRangeLines,
  changedUnits,
  commentLine,
  findRenderedUnit,
  nearestRenderedRow,
  isRunExpanded,
  parseRenderedUnitKey,
  placeRenderedDraft,
  placeRenderedQuestions,
  placeRenderedSuggestions,
  placeRenderedThreads,
  renderedBlockOf,
  renderedDeclLayout,
  renderedRowFoldedOrHidden,
  renderedUnitKey,
  shouldCloseEmptyPopover,
  unitRefOfInlineThread,
} from '../../lib/renderedComments';
import { matchLineIndex, splitCodeMatchesByLine } from '../../lib/renderedSearch';
import { renderedRowsSignature } from '../../lib/rowsSignature';
import { currentInRow, parseCurrentInRow, type LineSearchMatch } from '../../lib/search';
import { useTheme } from '../../lib/theme';
import {
  mergedBlockHtml,
  mergedLandingTarget,
  mergedUnitAt,
  mergedUnitSelector,
  ownTextNodes,
  splitMatchByUnit,
  unitTagOf,
  unitTextIndex,
  type MergePlan,
} from '../../lib/renderedMerge';
import { renderedRowColumns } from '../../lib/diffColumns';
import { unifiedRenderedSides, unifiedRenderedUnitRef, unifiedBlockMerge, unifiedSideMarks, unifyRenderedByUnit } from '../../lib/unified';
import type { Theme } from '../../lib/theme';
import { snapshotNoteRange } from '../../lib/worktreeNoteLines';
import { useWorktreeNotes } from '../../lib/worktreeNotesContext';
import { diffDraftOfKind, EMPTY_DECL_FOLDS, useAppStore, useSelectionFor, versionedExpandedRows, versionedOpenPopoverKey, selectShownDiffLayout } from '../../store';
import { Chevron } from '../Chevron/Chevron';
import { CloseButton } from '../IconButton/CloseButton';
import { CommentsIcon } from '../Icons/CommentsIcon';
import { PlusIcon } from '../Icons/PlusIcon';
import { Markdown } from '../Markdown/Markdown';
import mdStyles from '../Markdown/Markdown.module.css';
import { MermaidDiagram } from '../Mermaid/MermaidDiagram';
import { useCodeTokens } from '../../lib/useCodeTokens';
import { ShikiCode } from '../ShikiCode/ShikiCode';
import { useSearchContext } from '../Search/searchContextValue';
import {
  clearRowHighlights,
  emptyRowHighlightRanges,
  HIGHLIGHT_API_SUPPORTED,
  syncRowHighlights,
  type RowHighlightRanges,
} from './searchHighlightRegistry';
import { caretAt, collectTextNodes, firstLineRect, htmlContainerOf, locateUnitElement, outerContainerFor, rangeFromTextNodes, relativeTopLeft, signTopInPane, unitLineSegmentsInPane } from './renderedDiffDom';
import { renderedUnitMark, type DiffSign } from '../../lib/diffSigns';
import { IMAGE_SELECTOR, pairedCodeLineRanges, pairedInlineRanges, unitOwnImages } from './renderedInlineDiffDom';
import { pairCodeUnits, pairUnits } from '../../lib/renderedInlineDiff';
import { useRenderedPopoverGridPadding } from './useRenderedPopoverGridPadding';
import { alignUnderHeader, STICKY_SLIVER_PX, type RectSource } from '../../lib/scrollAlign';
import { landingClearanceOf, readStripRows, stickyStripKey, stripLookupOf } from '../../lib/renderedStrip';
import { cardTabAnchor, cardTabKey, cardTabsShown, type CommentModes } from '../../lib/questions';
import { useFileQuestions } from '../../lib/useFileQuestions';
import { useFileSuggestions } from '../../lib/useFileSuggestions';
import { CommentEditor } from './CommentEditor';
import { RenderedDeclControls } from './DeclControls';
import { CardTabs } from './CardTabs';
import { QuestionCard } from './QuestionCard';
import { SuggestionCard } from './SuggestionCard';
import { ThreadCard } from './ThreadCard';
import { ESTIMATED_HEIGHT_ATTR } from '../../lib/estimatedHeight';
import styles from './RenderedDiff.module.css';

/** Stable empty arrays/maps — the same "avoid handing a fresh `[]`/`Map` to
 * a `useMemo` dependency on every render before the query has data" trick
 * `FileDiffSection.tsx`'s `EMPTY_TAIL` uses. */
const EMPTY_DIFF_ROWS: DiffRow[] = [];
const EMPTY_RENDERED_ROWS: RenderedRow[] = [];
const EMPTY_THREADS: LineThread[] = [];
const EMPTY_SUGGESTIONS: Suggestion[] = [];
const EMPTY_QUESTIONS: QuestionThread[] = [];

/**
 * One side's rendered block content — `code` bypasses `<Markdown>`
 * entirely (rendered here directly with `ShikiCode`'s own `firstLine` prop,
 * docs/design.md §19 decision b5: "add a per-line fallback path"), so every
 * content line carries `data-line` for `locateUnitElement`'s code branch;
 * `html` still goes through `<Markdown>` (a single-block `RenderedMarkdown`,
 * same conversion stage a's own `blockToRendered` used) so a link inside it
 * keeps working the normal in-app/external routing (`Markdown.tsx`'s own
 * click handling) rather than this component re-implementing that.
 * `outerRef` is attached to whichever element `locateUnitElement` expects
 * as `outer` for that block type — the `<code>` element for `code`, or the
 * wrapping div around `<Markdown>` for `html` (its own `.html` content div
 * is found one level down, via `renderedDiffDom.ts`'s `htmlContainerOf`,
 * since `<Markdown>` doesn't expose a ref of its own).
 *
 * `side`/`urlCtx` (Issue #109 a4) are only used by `HtmlBlockPane`, but
 * threaded through here too rather than reached-past, so `Pane`'s own
 * two-branch dispatch stays the one place that decides which block type
 * gets which props.
 */
function Pane({
  block,
  theme,
  outerRef,
  side,
  urlCtx,
  matches,
  onRendered,
}: {
  block: RenderedBlock;
  theme: Theme;
  outerRef: (el: HTMLElement | null) => void;
  /** Called after a code block's drawn text is replaced (Shiki's tokens
   * arriving, a theme switch): live `Range`s over it collapsed (#88). */
  onRendered: () => void;
  side: BlobSide;
  urlCtx: MarkdownFileUrlContext;
  /** docs/design.md §20 "検索": this side's own search
   * matches, block-relative offsets — only ever consumed by
   * `CodeBlockPane` (routed into `ShikiCode`'s own `matches` prop, per
   * content line). An `html` block's own highlighting is computed
   * independently, in `RowItem`'s `measure()`, against the SAME match list
   * (`RowItem`'s own `baseBlockMatches`/`headBlockMatches`) — it can't be
   * expressed as `<mark>`s the way code/raw can (the text lives inside
   * sanitized `dangerouslySetInnerHTML` content this component doesn't
   * control the shape of), so `HtmlBlockPane` itself never reads this. */
  matches: SideMatches;
}) {
  if (block.type === 'code') {
    return <CodeBlockPane block={block} theme={theme} codeRef={outerRef} matches={matches} onRendered={onRendered} />;
  }
  return <HtmlBlockPane block={block} theme={theme} wrapperRef={outerRef} side={side} urlCtx={urlCtx} />;
}

/** Pushes its child right by `indent` px (`null` — most rows — renders it
 * plain, no wrapper at all) — a heading row's own pane uses this to make
 * room for its section's fold ▾ (`DECL_CHEVRON_SIZE_PX + DECL_CHEVRON_GAP_PX`,
 * below), sitting just left of the heading's own HTML rather than inside
 * it (a real sibling element, not injected into the sanitized markup). */
function IndentedPane({ indent, children }: { indent: number | null; children: React.ReactNode }) {
  return indent === null ? <>{children}</> : <div style={{ marginLeft: indent }}>{children}</div>;
}

function CodeBlockPane({
  block,
  theme,
  codeRef,
  matches,
  onRendered,
}: {
  block: Extract<RenderedBlock, { type: 'code' }>;
  theme: Theme;
  codeRef: (el: HTMLElement | null) => void;
  matches: SideMatches;
  onRendered: () => void;
}) {
  const tokens = useCodeTokens(block.text, block.lang, theme);
  // The tokens arrive after the first render (`useCodeTokens`), and
  // `ShikiCode` then replaces each line's children — the row re-measures
  // (its inline-diff `Range`s live over those text nodes, #88). Not on mount
  // (the row measures itself then).
  const onRenderedRef = useRef(onRendered);
  useEffect(() => {
    onRenderedRef.current = onRendered;
  });
  const prevTokensRef = useRef(tokens);
  useLayoutEffect(() => {
    if (prevTokensRef.current === tokens) return;
    prevTokensRef.current = tokens;
    onRenderedRef.current();
  }, [tokens]);
  // `matches` are block-relative offsets (the same space
  // `lib/search.ts`'s `RenderedFileMatch` uses for a `code` block —
  // `block.text` IS the searched text) — `ShikiCode` wants one
  // `LineSearchMatches` PER content line instead, so this converts once per
  // render rather than making `ShikiCode` (also used by `Markdown.tsx`'s
  // ordinary code segments and `HoverTooltip.tsx`, neither of which ever
  // passes `matches`) know about block-relative offsets at all. A mermaid
  // block's own `matches` is always empty in practice (f3, docs/design.md
  // §20 "検索": a mermaid block renders as a diagram, not text, so
  // `lib/useSearch.ts` never searches its source at all) — `fallback` below
  // only shows for an EMPTY mermaid block anyway (see `isMermaid`'s own
  // doc), so `matches` reaching `ShikiCode` there would be moot regardless.
  const lineMatches = useMemo(() => (matches.length > 0 ? splitCodeMatchesByLine(block.text, matches) : undefined), [block.text, matches]);
  const fallback = <ShikiCode tokens={tokens} text={block.text} firstLine={block.first_line} matches={lineMatches} />;
  // M4 #128, docs/design.md §19 "mermaid" d1: a diagram only ever replaces
  // the code display for a NON-EMPTY mermaid block — `units.length === 0`
  // (nothing to collapse, `lib/renderedComments.ts`'s `collapseMermaidUnits`
  // already left it alone) falls straight through to the plain `fallback`,
  // same as d5's own error fallback, with no attempt to render at all.
  const isMermaid = block.lang === 'mermaid' && block.units.length > 0;
  return (
    <pre className={mdStyles.pre}>
      {/* `styles.mermaidCode` (`display: block`, see its own doc): the
       * `<code>` element is this block's whole unit (`locateUnitElement`),
       * so the `.unitTintAdded`/`.unitTintRemoved` `measure` applies to it
       * needs it to actually be a paintable block box, not the default
       * inline one. */}
      <code ref={codeRef} className={isMermaid ? styles.mermaidCode : undefined}>
        {isMermaid ? <MermaidDiagram text={block.text} theme={theme} fallback={fallback} /> : fallback}
      </code>
    </pre>
  );
}

/**
 * Issue #109 a4 (docs/design.md §19 "ファイル内の相対 URL"): before
 * `block.html` — the server's already-sanitized HTML, an in-repo relative
 * `href`/`src`/`srcset` resolved to one of two `*.serpiff.invalid`
 * sentinels — ever reaches `<Markdown>`'s `dangerouslySetInnerHTML`, this
 * rewrites it to real URLs (`lib/markdownUrls.ts`'s `rewriteMarkdownBlockHtml`,
 * a pass over a detached `<template>`'s INERT content, so no image starts
 * loading from a still-unresolved sentinel). This is the ONE place that
 * runs — `Markdown.tsx` itself stays untouched, so the other `<Markdown>`
 * callers (a thread comment's body, a hover's doc, ...) never go through it,
 * matching the server's own split (`sanitizer` vs `sanitizer_for_file`,
 * `crates/core/src/markdown.rs`).
 *
 * `onErrorCapture` handles the other half of Issue #109 b6 ("見つからない
 * 画像"): `error` events on `<img>` don't bubble, so `error` (capture phase
 * — React's own `Capture`-suffixed synthetic handlers are exactly this,
 * no manual `addEventListener(..., true)`/ref plumbing needed) on this
 * wrapper still sees every descendant image's own load failure. Only an
 * `<img>` this component itself resolved to a blob URL (tagged with
 * `data-serpiff-repo-path` by `rewriteMarkdownBlockHtml`) gets swapped for
 * the placeholder — a remote `http(s)` image failing to load keeps the
 * browser's own default broken-image look, same as it always has.
 */
function HtmlBlockPane({
  block,
  theme,
  wrapperRef,
  side,
  urlCtx,
}: {
  block: Extract<RenderedBlock, { type: 'html' }>;
  theme: Theme;
  wrapperRef: (el: HTMLElement | null) => void;
  side: BlobSide;
  urlCtx: MarkdownFileUrlContext;
}) {
  const html = useMemo(
    // #188: drop the other theme's `#gh-*-mode-only` elements BEFORE the URL
    // rewrite — that rewrite unwraps an unresolvable repo link (local branch)
    // to its bare text, after which `HtmlSegment` could no longer find the `<a>`
    // while the search side (which counts from the raw html) already removed it.
    () => rewriteMarkdownBlockHtml(dropColorModeOnly(block.html, theme), markdownBlockUrlContext(urlCtx, side)),
    [block.html, urlCtx, side, theme],
  );
  const rendered: RenderedMarkdown = useMemo(() => ({ segments: [{ type: 'html', html }] }), [html]);
  return (
    <div ref={wrapperRef} onErrorCapture={handleMarkdownImageError}>
      <Markdown rendered={rendered} theme={theme} />
    </div>
  );
}

/**
 * Issue #229 d5/d6 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに合成
 * する"): a two-block table / list row drawn as ONE table / list — the
 * server's HTML spliced unit by unit first (`lib/renderedMerge.ts`'s
 * `mergedBlockHtml`, every `<tr>` / `<li>` tagged with the unit(s) it stands
 * for), then each unit's URLs resolved for ITS OWN side on the merged DOM
 * (`rewriteMergedHtml`: a
 * base row's repo image at `baseSha`, a head row's at `headSha`, same as
 * `HtmlBlockPane`) — d5 review b2: the split never runs on re-serialized
 * HTML. `wrapperRef` plays `HtmlBlockPane`'s — the one element both sides'
 * `outerRef`s point at.
 */
function MergedBlockPane({
  row,
  plan,
  theme,
  urlCtx,
  wrapperRef,
}: {
  row: RenderedRow;
  plan: MergePlan;
  theme: Theme;
  urlCtx: MarkdownFileUrlContext;
  wrapperRef: (el: HTMLElement | null) => void;
}) {
  const html = useMemo(() => {
    const head = row.head?.type === 'html' ? row.head : null;
    if (!head) return '';
    const baseCtx = markdownBlockUrlContext(urlCtx, 'base');
    const headCtx = markdownBlockUrlContext(urlCtx, 'head');
    const merged = mergedBlockHtml(row, plan);
    // Never null in practice — `plan` came from these same blocks.
    // #188: dropped before the URL rewrite, as in `HtmlBlockPane`.
    if (merged === null) return rewriteMarkdownBlockHtml(dropColorModeOnly(head.html, theme), headCtx);
    return rewriteMergedHtml(dropColorModeOnly(merged, theme), baseCtx, headCtx);
  }, [row, plan, urlCtx, theme]);
  const rendered: RenderedMarkdown = useMemo(() => ({ segments: [{ type: 'html', html }] }), [html]);
  return (
    <div ref={wrapperRef} onErrorCapture={handleMarkdownImageError}>
      <Markdown rendered={rendered} theme={theme} />
    </div>
  );
}

/** `HtmlBlockPane`'s own `onErrorCapture` — see that component's doc. Not a
 * `useCallback` (nothing it closes over ever changes: `mdStyles` is a
 * module-level import, `brokenImageInfo`/`buildBrokenImagePlaceholder` are
 * plain functions), so one stable reference is fine as a plain function
 * declaration. */
function handleMarkdownImageError(e: React.SyntheticEvent<HTMLDivElement, Event>) {
  const target = e.target;
  if (!(target instanceof HTMLImageElement)) return;
  const path = target.dataset.serpiffRepoPath;
  if (path === undefined) return; // Not one of ours — leave the browser's own broken-image icon.
  const info = brokenImageInfo(target.getAttribute('alt') ?? '', path, 'not_found', currentT());
  const placeholder = buildBrokenImagePlaceholder(
    target.ownerDocument,
    { broken: mdStyles.broken, label: mdStyles.brokenLabel },
    info,
    path,
    { alt: target.getAttribute('alt') ?? '', title: target.getAttribute('title') ?? '' },
  );
  target.replaceWith(placeholder);
}

interface MarkInfo {
  key: string;
  side: DiffSide;
  top: number;
  count: number;
}

interface Box {
  top: number;
  left: number;
  width: number;
}

/** Issue #489 (docs/design.md §2 "色覚への配慮" "描画した Markdown"): one
 * changed unit's `+` / `-` sign — `top` is pane-relative, the sign is drawn
 * in the pane's left padding (`.unitSign`). */
interface SignMark {
  side: DiffSide;
  unitIndex: number;
  top: number;
  sign: Exclude<DiffSign, ''>;
}

/** Issue #520 (docs/design.md §19 "語単位の差分" "見た目"): a word-compared
 * unit's line down the pane's left edge (`.unitPairedLine*`) — `top` and
 * `height` are pane-relative, the unit's border box (a list item's minus its
 * nested lists, #301: `segment` numbers the pieces of one unit). */
interface PairedLine {
  side: DiffSide;
  unitIndex: number;
  segment: number;
  top: number;
  height: number;
}

interface HighlightBox {
  side: DiffSide;
  top: number;
  height: number;
}

/** One side's own search matches, block-relative offsets — `Pane`'s
 * `matches` prop (routed to `CodeBlockPane`) and `RowItem`'s own
 * `baseBlockMatches`/`headBlockMatches` (also consulted directly by
 * `measure()` for an `html` block's own overlay highlight boxes, below).
 * docs/design.md §20 "検索". Structurally the same shape as
 * `lib/search.ts`'s `LineSearchMatches`, kept as its own type here since
 * "one side's block-relative matches" and "one code line's matches" are
 * different things that happen to share a shape. */
type SideMatches = Array<{ start: number; end: number; current: boolean }>;

const EMPTY_SIDE_MATCHES: SideMatches = [];

/** Split draws both panes of every row (`RowItem`'s own `sides`). */
const SPLIT_SIDES = { base: true, head: true } as const;

/**
 * One `Range.getClientRects()` rect of an `html` block's own search match,
 * already resolved to a row-relative box (docs/design.md
 * §20 "検索") — `measure()`'s own overlay-highlight counterpart of
 * `MarkInfo`/`HighlightBox` above. A single match can produce SEVERAL of
 * these (it wraps across a visual line, or — since an html block's own
 * extracted text has no line breaks of its own, unlike raw/code — even
 * spans more than one list item/table row with nothing between them; see
 * `lib/search.ts`'s own doc on how `html` block text is extracted), each
 * drawn as its own translucent overlay div rather than one box spanning the
 * whole match's bounding area (which would over-cover any text the match
 * DIDN'T actually match, in between two wrapped/adjacent rects).
 */
interface SearchHighlightBox {
  side: DiffSide;
  top: number;
  left: number;
  width: number;
  height: number;
  current: boolean;
}

function searchHighlightsEqual(a: SearchHighlightBox[], b: SearchHighlightBox[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.side !== y.side || x.top !== y.top || x.left !== y.left || x.width !== y.width || x.height !== y.height || x.current !== y.current) {
      return false;
    }
  }
  return true;
}

/** The status lane's own badge/`!`/checkbox — one shared vertical position
 * (the row's own first-line center, `STATUS_ICON_SIZE_PX`-relative — M4
 * "Markdown" k3 stage c) for whichever of the three columns (22px / 12px /
 * 22px) actually has content this row. `null` only before the first measurement pass — see
 * `measure`'s own comment on the review fix B7 fallback that now always
 * produces SOME top once a pane exists at all. */
type StatusTop = number | null;

/** One unit's measured vertical extent (row-relative, same frame as every
 * other offset in this file) — M4 review fix d2: lets the "+" strip (the
 * pane's own left padding, where the button itself is drawn) resolve a
 * pointer Y to a unit even when the pointer isn't over that unit's own DOM
 * element at all (the padding is outside every unit's content box). Built
 * for EVERY unit on every `measure()` pass, not just ones with threads
 * (unlike `MarkInfo`). */
interface UnitExtent {
  unitIndex: number;
  top: number;
  bottom: number;
}

/** The innermost unit (smallest extent; ties broken by the LATER one, same
 * convention `lib/renderedComments.ts`'s `findRenderedUnit` uses for line
 * ranges) whose measured extent contains `y` — `null` when none does (a
 * gap between two block elements' own margins, e.g.). Callers keep showing
 * whatever was already there in that case (M4 review fix d2: "if Y falls
 * between units, keep the last one — no flicker"), rather than treating
 * `null` as "clear it". */
function unitAtY(extents: UnitExtent[], y: number): number | null {
  let best: number | null = null;
  let bestSize = Infinity;
  for (const e of extents) {
    if (y < e.top || y > e.bottom) continue;
    const size = e.bottom - e.top;
    if (size <= bestSize) {
      bestSize = size;
      best = e.unitIndex;
    }
  }
  return best;
}

/** The width, in px, of the "+" strip — `RenderedDiff.module.css`'s
 * `.paneCommentable`'s own `padding-left`, kept in sync by eye (same
 * convention `SplitDiff.tsx`'s `ROW_HEIGHT` etc. already use for a handful
 * of pixel values CSS and JS both need to agree on). M4 review fix d4: 3px
 * (the button's own `left`) + 16px (its width) + 6px (the gap the button's
 * right edge leaves before the content starts). */
const STRIP_WIDTH_PX = 25;

/** The "+" button's own size, in px — `RenderedDiff.module.css`'s `.plus`,
 * same 16×16 the raw view's own `.plus` uses (M4 review fix d1). Needed in
 * JS too, to center it on a unit's first line (M4 review fix d3, below). */
const PLUS_SIZE_PX = 16;

/** A comment mark's own fixed box size, in px — `.mark`'s own CSS (M4
 * "Markdown" k3 stage c, #37, docs/design.md §19 "宣言"/"アイコンの縦位置"):
 * centered on its unit's first line the same way `.plus` is. */
const MARK_SIZE_PX = 16;

/** The status lane's own slot height, in px — all three slots
 * (`DeclControls.module.css`'s `.statusBadgeSlot`/`.statusChangedSlot`/
 * `.statusCheckboxSlot`) are 14px tall, kept in sync by eye. Centers the
 * row's badge/`!`/checkbox on its own
 * first line (stage c) the same way `.mark`/`.plus` center on a unit's. */
const STATUS_ICON_SIZE_PX = 14;

/** The fallback vertical offset (from the pane's own top) for a row's
 * status-lane badge/checkbox when its first unit has no DOM element to
 * center on at all — M4 review fix B7: an empty fenced code block has ZERO
 * units (`block.units.length === 0`), so `measure`'s own per-unit loop
 * never runs for it and nothing ever sets `nextStatusTop`, silently
 * dropping the badge/checkbox for that row. Matches `.pane`'s own
 * `padding-top` (`RenderedDiff.module.css`) — flush with where a first line
 * of real content would have started. */
const STATUS_FALLBACK_OFFSET_PX = 6;

/** Issue #651: the range line's start on the anchor row, below `statusTop`:
 * the checkbox slot is 14px tall with the 12px checkbox centred (ending at
 * +13), plus the 2px gap `.rangeTopAnchor` documents. */
const RANGE_LINE_ANCHOR_OFFSET_PX = 15;

/** The 8px clearance a comment popover keeps on every side of the unit it
 * belongs to (stage c, #37, docs/design.md §19 "ポップオーバー") — below
 * the unit's own bottom edge, and inset from its pane's own left/right
 * edges. Replaces stage b's flush-against-the-unit, full-pane-width
 * placement. */
const POPOVER_GAP_PX = 8;

/** A section's own fold ▾/▸ — its box (`RenderedDiff.module.css`'s
 * `.declChevron`/`.declChevronStatic`, kept in sync by eye) and the
 * `Chevron` SVG drawn inside it (same `size` raw's own declaration ▾ uses,
 * `SplitDiff.tsx`'s `<Chevron open size={10} />`) — M4 "Markdown" k3 stage
 * c review (#37): placed inline in the heading's own pane, just left of
 * its text (NOT the comment-mark lane, which would collide with a comment
 * mark on the same unit). */
const DECL_CHEVRON_SIZE_PX = 14;
const DECL_CHEVRON_ICON_SIZE_PX = 10;

/** The gap between that box and the heading text/fold label beside it —
 * together with `DECL_CHEVRON_SIZE_PX`, how far that text sits right of
 * the box's own `left` (`declChevronLeft`, below). */
const DECL_CHEVRON_GAP_PX = 4;

/** A FIXED distance from its own row's top edge — not centered on the
 * heading's own (possibly multi-line, h1..h4-sized) first line, so
 * folding/unfolding only rotates the SAME `Chevron` glyph IN PLACE and
 * never shifts it. Shared by the anchor row's own chevron (`RowItem`'s
 * render, inside its pane) and the folded row's own ▸ (`.fold`,
 * `RenderedDiff`'s own render, below) — both boxes sit flush with their
 * own row's top edge (`.pane`/`.fold` neither one has its own top
 * margin), so the same `top` lands at the same y relative to either. */
const DECL_CHEVRON_TOP_PX = 8;

/** `.pane`'s own plain `padding-left` (no "+" strip reserved) —
 * `RenderedDiff.module.css`'s `.pane`, kept in sync by eye, same
 * convention `STRIP_WIDTH_PX` already uses for the OTHER case (comments
 * allowed). 16px (was 12): the paired line (3px, `.unitPairedLine*`, #520)
 * and the sign's 12px box (`.unitSign`, `left: 3px`) sit in it. */
const PANE_PLAIN_PADDING_LEFT_PX = 16;

/** Where a section's own fold ▾/▸ box starts, in px from its row's own
 * left edge (an ABSOLUTELY positioned child's `left` is measured from its
 * positioned ancestor's own padding-box edge, which sits at the SAME x
 * whatever that ancestor's own `padding-left` happens to be) — the same x
 * the pane's own content would otherwise start at (`STRIP_WIDTH_PX` while
 * the "+" strip reserves room for itself, `PANE_PLAIN_PADDING_LEFT_PX`
 * otherwise), so the chevron reads as sitting just right of that strip,
 * never inside it. Shared by the anchor row's own pane (`RowItem`'s
 * render) and the folded row's own bar (`RenderedDiff`'s render) — one
 * function, so the two can't land at different x. */
function declChevronLeft(commentsAllowed: boolean): number {
  return commentsAllowed ? STRIP_WIDTH_PX : PANE_PLAIN_PADDING_LEFT_PX;
}

interface HoverPlus {
  side: DiffSide;
  unitIndex: number;
  line: number;
  top: number;
}

function marksEqual(a: MarkInfo[], b: MarkInfo[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.key !== y.key || x.side !== y.side || x.top !== y.top || x.count !== y.count) return false;
  }
  return true;
}
function signsEqual(a: SignMark[], b: SignMark[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.side !== y.side || x.unitIndex !== y.unitIndex || x.top !== y.top || x.sign !== y.sign) return false;
  }
  return true;
}
function pairedLinesEqual(a: PairedLine[], b: PairedLine[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.side !== y.side || x.unitIndex !== y.unitIndex || x.segment !== y.segment || x.top !== y.top || x.height !== y.height) return false;
  }
  return true;
}
function boxEqual(a: Box | null, b: Box | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.top === b.top && a.left === b.left && a.width === b.width;
}
function highlightEqual(a: HighlightBox | null, b: HighlightBox | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.side === b.side && a.top === b.top && a.height === b.height;
}
function statusTopEqual(a: StatusTop, b: StatusTop): boolean {
  return a === b;
}

/** A NEW draft's own target, threaded down to whichever ONE row hosts it —
 * `startLine` (M4 review fix b2) keeps a multi-line range set in the RAW
 * view intact if that same draft is still open once its unit resolves here
 * (rendered mode never itself offers range-setting, but a
 * draft can arrive already carrying one from before the toggle). */
interface DraftText {
  side: DiffSide;
  line: number;
  startLine: number | null;
}

interface RowItemProps {
  row: RenderedRow;
  rowIndex: number;
  /** M4 review fix B2: this file's own path — `declDomId(path, key)` is
   * this row's DOM `id` when it's a decl anchor, so the rendered-mode
   * scroll-to-declaration effect (`RenderedDiff`'s own, below) can find it
   * with a plain `document.getElementById`, same as raw's `Row`/`FoldedRow`
   * do for `SplitDiff.tsx`'s own version. */
  path: string;
  theme: Theme;
  sessionId: number;
  /** Issue #109 a4 — see `HtmlBlockPane`'s own doc. Stable across a row's
   * OWN re-renders the same way `byUnit`/`commentable` are (built once in
   * `RenderedDiff` via `useMemo`), so it doesn't itself defeat `memo` here. */
  urlCtx: MarkdownFileUrlContext;
  diffRows: DiffRow[];
  commentable: Map<number, CommentableSides>;
  commentsAllowed: boolean;
  headMatches: boolean;
  hideComments: boolean;
  byUnit: Map<string, LineThread[]>;
  /** Issue #347: Claude's suggestions per unit key (same key space as
   * `byUnit`, `lib/renderedComments.ts`'s `placeRenderedSuggestions`) —
   * counted in the unit's mark and drawn under its threads in the popover. */
  suggestionsByUnit: Map<string, Suggestion[]>;
  /** Issue #347: whether a suggestion card offers Accept / Edit (a
   * `pull_request` session; a `local_branch` one only has Deny). */
  canAcceptSuggestions: boolean;
  /** Issue #1007: whether a popover may have a Comments tab (a `pull_request` session whose threads are read). */
  commentTab: boolean;
  commentsHeld: boolean;
  /** Issue #774 (docs/design.md §41): the current question threads per unit
   * key (`lib/renderedComments.ts`'s `placeRenderedQuestions`) — counted in
   * the unit's mark and drawn after its comment threads (tabbed with them
   * when both are there) in the popover. */
  questionsByUnit: Map<string, QuestionThread[]>;
  /** Issue #774: the tabs a NEW draft's editor offers here. */
  commentModes: CommentModes;
  threadFolds: Map<string, boolean>;
  setThreadFolded: (threadId: string, folded: boolean) => void;
  /** The one thread id (if any) an open EDIT/REPLY targets — its own unit's
   * mark/popover must stay visible regardless of `hideComments`, same
   * exception `SplitDiff.tsx`'s `threadsByRow` makes for the raw view, and
   * (M4 review fix b3) the ONLY thread this popover still shows once
   * `hideComments` is on. */
  forcedThreadId: string | null;
  /** `null` unless THIS row is the one with the open popover — M4 review
   * fix n2: the caller (`RenderedDiff`'s own `renderRow`) narrows this
   * (and `isForcedOpen`/`recomputeGridPadding` below) to the ONE matching
   * row before rendering, the same way `draftUnitRef` already was, so
   * every OTHER row keeps receiving a stable `null` and `memo` bails out
   * for them — the raw shared `openRef` state used to go to every row
   * unnarrowed, so opening/closing anywhere re-rendered (and re-measured)
   * the whole file. */
  openRef: RenderedUnitRef | null;
  isForcedOpen: boolean;
  onToggleOpen: (ref: RenderedUnitRef, triggerEl: HTMLButtonElement) => void;
  onCloseManual: () => void;
  onOpenComment: (side: DiffSide, line: number) => void;
  registerPopoverEl: (el: HTMLDivElement | null) => void;
  /** M4 review fix b5: only given to the open row (`null` elsewhere, same
   * narrowing as `openRef`) — called from a layout effect keyed on
   * `openBox` below, so the grid's own bottom padding (`RenderedDiff.tsx`'s
   * `useRenderedPopoverGridPadding`) still catches the popover's box
   * merely MOVING (switching units within this row, or the box settling
   * after Shiki/fonts) without its SIZE changing, which the hook's own
   * `ResizeObserver`s alone wouldn't. */
  recomputeGridPadding: (() => void) | null;
  /** The NEW draft's own target unit, ONLY on the one row that actually
   * needs it (`null` on every other row — M4 review fix a6: passing a
   * fresh object to every mounted row on every keystroke defeated `memo`
   * for the whole file, not just the row that has anything to show). */
  draftUnitRef: RenderedUnitRef | null;
  draftText: DraftText | null;
  /** Set only when this row is a `section` decl's own anchor row (M4
   * "Markdown" k3 stage c, #37, docs/design.md §19 "宣言") — its status
   * lane shows THIS decl's own A/M/D badge (instead of the block's A/D)
   * plus the Viewed checkbox. `null` for every other row, which keeps its
   * ordinary block-level A/D badges and an empty checkbox column. */
  declEntry: DeclEntry | null;
  /** docs/design.md §19 「範囲線」 (#651): this row's slice of its section's
   * range line (`computeRenderedRangeLines`); `null` draws none. */
  rangeLine: RangeLine | null;
  /** Set only on the row where the front matter (`DeclKind::Header`) shows
   * its badge + checkbox (#650, `headerAnchorRow`). The row always has the
   * decl DOM id; the ▾, the indent and `data-decl-anchor-key` need
   * `headerFoldable` too. */
  headerEntry: DeclEntry | null;
  /** The front matter has a fold range (`renderedDeclLayout`'s
   * `headerFoldable`, #1044): its `headerEntry` row then also carries the
   * ▾, the indent and `data-decl-anchor-key`, like a section's anchor row. */
  headerFoldable: boolean;
  onToggleDeclViewed: (key: string, viewed: boolean) => void;
  /** A section's own fold ▾, inline in its heading's own pane (M4
   * "Markdown" k3 stage c review, #37) — the SAME override `SplitDiff.tsx`'s
   * own ▾ sets (`RenderedDiff`'s own `onToggleFold`, threaded down here
   * unchanged), so raw and rendered stay in sync via the shared
   * `declFolds`/`setDeclFolds` (`store.ts`). Only ever called on a row
   * whose `declEntry` is set. */
  onToggleDeclFold: (entry: DeclEntry) => void;
  /** docs/design.md §20 "検索": every search match on THIS row
   * (`RenderedDiff`'s own `renderRow`, `search.matchesForRow` —
   * `EMPTY_SEARCH_MATCHES` while the bar is closed, same "bar closed ⇒ no
   * visual trace" gate raw's `SplitDiff.tsx` uses). Which of these (if any)
   * is "current" is deliberately NOT a prop — `RowItem` reads it itself,
   * directly off the store (`useAppStore(s => currentInRow(searchMatches,
   * s.searchCurrent))`, below), rather than receiving it from
   * `RenderedDiff`'s own render loop — same perf reasoning as raw's own
   * `RowProps.searchMatches` doc: `lib/search.ts`'s `currentInRow` returns
   * a content-comparable primitive, so zustand's default equality skips
   * re-rendering every OTHER row just because "current" stepped elsewhere. */
  searchMatches: LineSearchMatch[];
  /** Issue #229 (docs/design.md §2 "Unified 表示" "描画差分"): draw this row
   * in the one-column layout — one comment-mark lane, the blocks
   * `unifiedRenderedSides` names stacked in one pane column (base above
   * head), and the status lane. */
  unified: boolean;
  /** Issue #489: draw the `+` / `-` signs (the `showDiffSigns` setting, read once by `RenderedDiff`). */
  showSigns: boolean;
}

/** One `RenderedRow`'s 5-column grid line (base's own comment-mark lane /
 * base pane / head's own comment-mark lane / head pane / the shared status
 * lane — M4 "Markdown" k3 stage c, `RenderedDiff.module.css`'s `.row`), with
 * comment marks/popover (stage b, #37, docs/design.md §19 "レンダー差分"
 * "コメント"). `position: relative` (decision b4 "Popover")
 * so the popover/highlight can be positioned absolutely within it, and the
 * whole row's own `z-index` bumps only while ITS popover is open, so it
 * paints over the rows below it rather than being painted over by them
 * (ordinary DOM/paint order otherwise, since `.grid` establishes no
 * stacking context of its own) — kept BELOW `FileHeader`'s own sticky
 * `z-index: 2`, so it never paints over the sticky file header once
 * scrolled underneath it.
 *
 * `memo`'d — every prop below is either a primitive, a store/query-derived
 * reference that's already stable across a draft's own keystrokes
 * (`byUnit`/`commentable`/`diffRows`/`threadFolds`), or a value from
 * `RenderedDiff` kept stable the same way (`onToggleOpen` et al.,
 * `openRef`/`draftUnitRef` — see their own docs, both narrowed to `null`
 * on every row but the one they actually apply to). Only the ONE row
 * actually affected by a change (the open row, or the one row a draft
 * targets) ever re-renders; typing in a draft's textarea touches neither,
 * since `CommentEditor` reads `commentDraft` straight from the store
 * itself rather than through props from here.
 */
const RowItem = memo(function RowItem({
  row,
  rowIndex,
  path,
  theme,
  sessionId,
  urlCtx,
  diffRows,
  commentable,
  commentsAllowed,
  headMatches,
  hideComments,
  byUnit,
  suggestionsByUnit,
  canAcceptSuggestions,
  commentTab,
  commentsHeld,
  questionsByUnit,
  commentModes,
  threadFolds,
  setThreadFolded,
  forcedThreadId,
  openRef,
  isForcedOpen,
  onToggleOpen,
  onCloseManual,
  onOpenComment,
  registerPopoverEl,
  recomputeGridPadding,
  draftUnitRef,
  draftText,
  declEntry,
  rangeLine,
  headerEntry,
  headerFoldable,
  onToggleDeclViewed,
  onToggleDeclFold,
  searchMatches,
  unified,
  showSigns,
}: RowItemProps) {
  const t = useT();
  // docs/design.md §20 "検索": which of THIS row's own `searchMatches` (if
  // any) is "current" — read directly off the store (see
  // `RowItemProps.searchMatches`'s own doc), not received as a prop.
  const currentKey = useAppStore((s) => currentInRow(searchMatches, s.searchCurrent));
  const { side: currentSearchSide, start: currentSearchStart } = parseCurrentInRow(currentKey);
  // Issue #229 (Unified): which of the row's two panes are drawn at all —
  // both, always, in Split (a missing side is the `.empty` filler there).
  // Memoized per row: `unifiedRenderedSides` compares the two blocks' whole
  // HTML, which shouldn't rerun on every hover/measure render.
  const sides = useMemo(() => (unified ? unifiedRenderedSides(row) : SPLIT_SIDES), [unified, row]);
  // The topmost drawn block's side (`lib/unified.ts`'s
  // `unifiedRenderedFirstSide`, from the memoized `sides`).
  // Issue #229 d5 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに合成
  // する" "表"): a two-block table row drawn as ONE merged table
  // (`lib/unified.ts`'s `unifiedTableMerge`) — one pane, each table row
  // (`<tr data-merged-left/right>`) standing for its own side's unit. Its
  // header row is head's, so the topmost side is head.
  const merge = useMemo(() => (unified ? unifiedBlockMerge(row, diffRows) : null), [unified, row, diffRows]);
  // Per row, not per measure pass: the changed units of each side and the
  // units compared word by word (`lib/renderedInlineDiff.ts`).
  const baseChangedUnits = useMemo(() => (row.base ? changedUnits(row.base, 'left', diffRows) : new Set<number>()), [row, diffRows]);
  const headChangedUnits = useMemo(() => (row.head ? changedUnits(row.head, 'right', diffRows) : new Set<number>()), [row, diffRows]);
  const unitPairs = useMemo(
    () =>
      baseChangedUnits.size + headChangedUnits.size > 0
        ? [...pairUnits(row.base, row.head, diffRows), ...pairCodeUnits(row.base, row.head, diffRows)]
        : [],
    [row, diffRows, baseChangedUnits, headChangedUnits],
  );
  const unifiedFirstSide: DiffSide = merge || !sides.base ? 'right' : 'left';
  // M4 "Markdown" k3 stage c review (#37): which side hosts this heading
  // row's own fold ▾ — keyed on the DECL's own status, not `row.base`'s
  // presence: a renamed heading pairs a DELETED decl's old heading (base)
  // with an ADDED decl's new one (head) onto the very same physical row
  // (`declAnchorRows`'s own review fix B6 doc), so `row.base` can be
  // non-null even though THIS decl (the added one, which keeps the row)
  // has no base-side heading of its own at all — only `status === 'added'`
  // correctly says so. Base side for every other status (modified/
  // unchanged always have a heading on both sides; deleted only on base).
  // Only ever consulted while `foldDecl` is set (a fold anchor row); harmless
  // to compute unconditionally otherwise.
  //
  // Issue #229 (Unified): the one-column layout draws the row's first block
  // on top (a really-same unchanged pair's head block only), so a non-added section's ▾
  // goes on that topmost block rather than always on base.
  //
  // The front matter (#1044) has no heading of its own: its ▾ goes on the
  // side that has a block (base when there is one, else head) in Split, and
  // on the topmost block in Unified.
  const foldDecl = declEntry ?? (headerFoldable ? headerEntry : null);
  const chevronSide: DiffSide = declEntry
    ? declEntry.status === 'added'
      ? 'right'
      : unified
        ? unifiedFirstSide
        : 'left'
    : unified
      ? unifiedFirstSide
      : row.base
        ? 'left'
        : 'right';
  const sideShown = (side: DiffSide) => (side === 'left' ? sides.base : sides.head);
  // Unified: an `unchanged` row whose base block isn't drawn — its base-side
  // threads were joined onto the head block's units
  // (`lib/unified.ts`'s `unifyRenderedByUnit`), so the popover's cards say
  // which side they're on (`unifiedSideMarks`, the same chips raw's Unified
  // layout puts under a context line).
  const joinedSides = unified && row.base !== null && !sides.base;
  // d5: likewise a merged table's row drawn once for both sides — its head
  // unit may hold the base unit's joined threads.
  const mergedTwinHeads = useMemo(() => new Set(merge ? merge.baseTwin.values() : []), [merge]);
  const rowElRef = useRef<HTMLDivElement | null>(null);
  const baseOuterRef = useRef<HTMLElement | null>(null);
  const headOuterRef = useRef<HTMLElement | null>(null);
  const basePaneRef = useRef<HTMLDivElement | null>(null);
  const headPaneRef = useRef<HTMLDivElement | null>(null);

  const [marks, setMarks] = useState<MarkInfo[]>([]);
  // Issue #489: the `showDiffSigns` setting and the changed units' signs.
  const [signMarks, setSignMarks] = useState<SignMark[]>([]);
  const [pairedLines, setPairedLines] = useState<PairedLine[]>([]);
  const [openBox, setOpenBox] = useState<Box | null>(null);
  const [highlight, setHighlight] = useState<HighlightBox | null>(null);
  const [hoverPlus, setHoverPlus] = useState<HoverPlus | null>(null);
  const [statusTop, setStatusTop] = useState<StatusTop | null>(null);
  // docs/design.md §20 "検索": an `html` block's own
  // search-match overlay boxes — `measure()` below fills this via
  // `rangeFromTextNodes`/`Range.getClientRects()`, the same "found via a DOM
  // pass, kept as state" pattern `marks`/`highlight` already use. A `code`
  // block needs none of this (its matches render as real `<mark>`s inside
  // `ShikiCode`, via `baseBlockMatches`/`headBlockMatches` below, routed
  // through as plain props — no measurement needed).
  const [searchHighlights, setSearchHighlights] = useState<SearchHighlightBox[]>([]);
  // this row's own ranges currently registered in
  // the shared CSS Custom Highlight API sets (`searchHighlightRegistry.ts`)
  // — a plain ref, not state, since updating a browser-global registry is a
  // side effect `measure()` performs imperatively (same category as its own
  // `el.classList.toggle(...)` for unit tints), not something React itself
  // needs to re-render for. Only ever non-empty while
  // `HIGHLIGHT_API_SUPPORTED`; stays at `emptyRowHighlightRanges()`
  // otherwise (the fallback overlay path, `searchHighlights` above, owns
  // the visual instead).
  const registeredHighlightsRef = useRef<RowHighlightRanges>(emptyRowHighlightRanges());
  // Unregisters this row's own ranges when it unmounts (folded away, the
  // file collapsed, hideViewed hid it, ...) — otherwise a stale `Range`
  // would keep highlighting text that's no longer even on screen (or DOM
  // nodes since detached/reused), since nothing else ever clears it.
  useEffect(() => () => clearRowHighlights(registeredHighlightsRef.current), []);

  // `searchMatches` (this ROW's matches, either side mixed together) split
  // into each side's own block-relative list, `'both'` (a context row,
  // unchanged text on both sides) counted on BOTH — docs/design.md §20
  // "検索": "ハイライトは両側に付ける". `current` is resolved here by
  // comparing `(side, start)` against the `currentSearchSide`/
  // `currentSearchStart` this component derived from the store above, same
  // technique raw's own `leftSearch`/`rightSearch` (`SplitDiff.tsx`) use.
  const baseBlockMatches = useMemo<SideMatches>(() => {
    if (searchMatches.length === 0) return EMPTY_SIDE_MATCHES;
    const out = searchMatches
      .filter((m) => m.side === 'base' || m.side === 'both')
      .map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }));
    return out.length > 0 ? out : EMPTY_SIDE_MATCHES;
  }, [searchMatches, currentSearchSide, currentSearchStart]);
  const headBlockMatches = useMemo<SideMatches>(() => {
    if (searchMatches.length === 0) return EMPTY_SIDE_MATCHES;
    const out = searchMatches
      .filter((m) => m.side === 'head' || m.side === 'both')
      .map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }));
    return out.length > 0 ? out : EMPTY_SIDE_MATCHES;
  }, [searchMatches, currentSearchSide, currentSearchStart]);
  // Whether THIS row's "current" match (if any) is on the base/head
  // side — drives `paneClass`'s own current-match gutter line below.
  const baseHasCurrentMatch = baseBlockMatches.some((m) => m.current);
  const headHasCurrentMatch = headBlockMatches.some((m) => m.current);
  // M4 review fix d2: every unit's own measured extent, per side — a plain
  // ref (not state): only ever read reactively from a mouse-move handler,
  // never something a render itself needs to reflect.
  const unitExtentsRef = useRef<Map<DiffSide, UnitExtent[]>>(new Map());

  // M4 review fix n2: `openRef` is `null` unless THIS row is the open one
  // (narrowed by the caller — see `RowItemProps.openRef`'s own doc), so
  // there's no longer a `rowIndex` to compare against here at all.
  const isOpenHere = openRef !== null;

  const paneRefOf = useCallback((side: DiffSide) => (side === 'left' ? basePaneRef : headPaneRef), []);
  const outerRefOf = useCallback((side: DiffSide) => (side === 'left' ? baseOuterRef : headOuterRef), []);

  // Tags every unit element with `data-unit-index` (hover delegation, see
  // `onPaneHover` below) and measures the subset that actually needs a
  // pixel position right now: every unit with threads (a mark in its own
  // side's comment-mark lane — `hideComments` drops it UNLESS it's
  // `forcedThreadId`'s own unit, same exception the raw view makes), plus
  // the currently open unit (its popover box + highlight). One combined DOM
  // pass (docs/design.md §19,
  // decision b5: "measure with getBoundingClientRect... in a layout
  // effect"). A unit whose element `locateUnitElement` can't find still
  // gets a mark/popover box — falls back to the PANE's own top/left/width
  // (offset 0 within it) rather than being skipped and shown nowhere at
  // all.
  // Issue #649: the images in the panes when the last `measure` ran (a fresh
  // set each pass) — a `load` of one of these needs no re-measure, its frame
  // is already right.
  const seenImagesRef = useRef(new WeakSet<Element>());
  const measure = useCallback(() => {
    const rowEl = rowElRef.current;
    if (!rowEl) return;
    const rowRect = rowEl.getBoundingClientRect();
    const nextMarks: MarkInfo[] = [];
    const nextSigns: SignMark[] = [];
    const nextPairedLines: PairedLine[] = [];
    let nextOpenBox: Box | null = null;
    let nextHighlight: HighlightBox | null = null;
    let nextStatusTop: StatusTop = null;
    const nextExtents = new Map<DiffSide, UnitExtent[]>();
    // docs/design.md §20 "検索": an `html` block's own
    // search-match overlay boxes, one per `Range.getClientRects()` rect —
    // see `SearchHighlightBox`'s own doc for why a match can produce more
    // than one. Only ever filled while `!HIGHLIGHT_API_SUPPORTED` — the
    // primary path (below) registers `Range`s with the browser's
    // own CSS Custom Highlight API instead, which needs no positioned
    // overlay at all.
    const nextSearchHighlights: SearchHighlightBox[] = [];
    // This row's own match/current `Range`s for the PRIMARY
    // (Highlight API) path — reconciled into the shared registry once, after
    // both sides have been walked (below the `forEach`), via
    // `syncRowHighlights`.
    const nextMatchRanges: Range[] = [];
    const nextCurrentRanges: Range[] = [];
    // docs/design.md §19 "語単位の差分" (#88): the units compared word by
    // word (`pairedBase`/`pairedHead`: painted with the paired class and the
    // left-edge line, not the whole-unit tint) and the changed words' ranges.
    // A pair whose text is the same up to whitespace (#302) is in the set too,
    // with no range unless a format differs — `pairedInlineRanges` returns
    // empty ranges, not `null`. Empty without the Highlight API — the whole
    // unit stays tinted then.
    const pairedBase = new Set<number>();
    const pairedHead = new Set<number>();
    const nextInlineRemoved: Range[] = [];
    const nextInlineAdded: Range[] = [];
    // docs/design.md §19 "画像の印" (#649): the images (and, for a word-compared
    // pair, the task-list checkboxes, #302) inside a word-compared
    // unit's changed range, per unit (a tinted unit's own images are all
    // marked, below). The classes are cleared first, every pass — an image
    // that stops being the changed one keeps no frame — on both sides' roots
    // (one root in a merged block, so not per side).
    const pairedImagesBase = new Map<number, Element[]>();
    const pairedImagesHead = new Map<number, Element[]>();
    const seenImages = new WeakSet<Element>();
    seenImagesRef.current = seenImages;
    // (A Set: a merged block has one root for both sides.)
    for (const root of new Set([outerRefOf('left').current, outerRefOf('right').current])) {
      root?.querySelectorAll(IMAGE_SELECTOR).forEach((img) => seenImages.add(img));
      root?.querySelectorAll(`.${styles.imageMarkRemoved}, .${styles.imageMarkAdded}`).forEach((img) => {
        img.classList.remove(styles.imageMarkRemoved, styles.imageMarkAdded);
      });
    }
    if (HIGHLIGHT_API_SUPPORTED && row.base && row.head && sideShown('left') && sideShown('right')) {
      const { base, head } = row;
      const baseOuter = outerContainerFor(base, outerRefOf('left').current);
      const headOuter = outerContainerFor(head, outerRefOf('right').current);
      const baseChanged = baseChangedUnits;
      const headChanged = headChangedUnits;
      const elOf = (side: DiffSide, block: RenderedBlock, outer: HTMLElement | null, u: number) =>
        merge ? (outer?.querySelector<HTMLElement>(mergedUnitSelector(side, u)) ?? null) : locateUnitElement(outer, block, u);
      for (const pair of unitPairs) {
        // Drawn once (the same on both sides): nothing to compare. A `plainHead`
        // unit (a list item whose number alone changed, a table's header row
        // that isn't the same row on both sides) is deliberately drawn
        // untinted and not word-compared either.
        if (merge && (merge.baseTwin.has(pair.base) || merge.plainHead.has(pair.head))) continue;
        if (!baseChanged.has(pair.base) && !headChanged.has(pair.head)) continue;
        const baseEl = elOf('left', base, baseOuter, pair.base);
        const headEl = elOf('right', head, headOuter, pair.head);
        if (!baseEl || !headEl || baseEl === headEl) continue;
        const ranges = base.type === 'code' ? pairedCodeLineRanges(baseEl, headEl) : pairedInlineRanges(baseEl, headEl);
        if (!ranges) continue;
        pairedImagesBase.set(pair.base, ranges.removedImages);
        pairedImagesHead.set(pair.head, ranges.addedImages);
        pairedBase.add(pair.base);
        pairedHead.add(pair.head);
        nextInlineRemoved.push(...ranges.removed);
        nextInlineAdded.push(...ranges.added);
      }
    }
    // M4 "Markdown" k3 stage c review (#37): the status lane only ever
    // shows anything on a decl-anchor row (the section's own A/M/D badge +
    // checkbox) or the front matter's anchor row (#650) now — an ordinary
    // block row's status lane is empty, so there's nothing to position there
    // at all. Center on the ROW's first
    // line — the first unit of whichever side has one, preferring head
    // when both do (docs/design.md §19 "宣言").
    // Issue #229 (Unified): the row's topmost drawn block instead.
    const statusSide: DiffSide | null = declEntry || headerEntry
      ? unified
        ? unifiedFirstSide
        : row.head
          ? 'right'
          : row.base
            ? 'left'
            : null
      : null;
    // M4 review fix B7: this side's own pane origin, captured so the
    // fallback below (no unit element at all to center on — an empty
    // fenced code block has zero units, so the per-unit loop never even
    // runs for it) still has something to anchor to.
    let statusSidePaneTop: number | null = null;

    (['left', 'right'] as const).forEach((side) => {
      const block = renderedBlockOf(row, side);
      if (!block) return;
      // Issue #229 (Unified): a block that isn't drawn (an unchanged row's
      // base) has no DOM to measure, tint or search in.
      if (!sideShown(side)) return;
      const outer = outerContainerFor(block, outerRefOf(side).current);
      const pane = paneRefOf(side).current;
      const paneRect = pane ? pane.getBoundingClientRect() : null;
      const paneOrigin = pane && paneRect ? relativeTopLeft(paneRect, rowRect, rowEl) : null;
      const paneWidth = paneRect ? paneRect.width : 0;
      if (side === statusSide) statusSidePaneTop = paneOrigin?.top ?? null;
      const extents: UnitExtent[] = [];
      // M4 "Markdown" k3 stage c review (#37, docs/design.md §19 "塗りは
      // 変わった単位だけ"): which of THIS block's units actually changed on
      // THIS side — tints only those units' own DOM elements (below),
      // never the whole pane.
      const changed = side === 'left' ? baseChangedUnits : headChangedUnits;
      // d5: a merged table's element for unit `u` of this side — `null` for a
      // base unit drawn once as a head row (it has no row of its own; its
      // threads, like its search matches, go with the head row).
      const mergedEl = (u: number): HTMLElement | null =>
        side === 'left' && merge?.baseTwin.has(u) ? null : (outer?.querySelector<HTMLElement>(mergedUnitSelector(side, u)) ?? null);

      // an `html` block's own search matches can't be
      // wrapped in a React `<mark>` (the text lives inside sanitized
      // `dangerouslySetInnerHTML` content) — measured here instead, the
      // same "found via a DOM pass" convention as `marks`/`highlight`
      // above. `code` blocks need none of this: their matches render as
      // real `<mark>`s inside `ShikiCode` (`baseBlockMatches`/
      // `headBlockMatches` routed through as plain props, `Pane`'s own
      // `matches`), no measurement required.
      //
      // `collectTextNodes(outer)` runs ONCE per block/side (not once PER
      // MATCH, which would re-walk this same container's whole text-node
      // tree from scratch for every one) — `rangeFromTextNodes` then reuses
      // that same index for every match this side has.
      //
      // `HIGHLIGHT_API_SUPPORTED` picks the PRIMARY path — just
      // collect the `Range`s themselves (`nextMatchRanges`/
      // `nextCurrentRanges`, reconciled into the shared CSS Custom Highlight
      // API registry once both sides are done, below the `forEach`) — over
      // the FALLBACK overlay-box path (`nextSearchHighlights`, only used
      // where the runtime lacks the API): a registered highlight paints
      // correctly BEHIND the actual text regardless of which element it
      // sits inside (an added/removed unit's own `.unitTintAdded`/
      // `.unitTintRemoved` background included), which no DOM-overlay
      // z-index/`isolation` trick can fully replicate once such a tint is
      // involved — see `.searchHighlight`'s own CSS doc for the fallback's
      // own (best-effort, imperfect in that one case) attempt.
      if (block.type === 'html' && outer) {
        const sideMatches = side === 'left' ? baseBlockMatches : headBlockMatches;
        if (sideMatches.length > 0) {
          // d5: a merged table holds this side's rows apart (and some of
          // them not at all), so a match's block offsets are cut per table
          // row first (`tableUnitTextRanges`/`splitMatchByUnit`) and each
          // piece found inside its own row's element.
          const textIndex = merge ? null : collectTextNodes(outer);
          const unitTag = merge ? unitTagOf(merge) : 'tr';
          const unitIndex = merge ? unitTextIndex(block, unitTag, theme) : null;
          const rangesOf = (start: number, end: number): Range[] => {
            if (textIndex) {
              const r = rangeFromTextNodes(textIndex, start, end);
              return r ? [r] : [];
            }
            const out: Range[] = [];
            for (const piece of splitMatchByUnit(unitIndex!, start, end)) {
              const el = mergedEl(piece.unit);
              const nodes = el ? ownTextNodes(el, unitTag) : [];
              const r = el ? rangeFromTextNodes({ nodes, lengths: nodes.map((n) => n.data.length) }, piece.start, piece.end) : null;
              if (r) out.push(r);
            }
            return out;
          };
          for (const m of sideMatches) for (const range of rangesOf(m.start, m.end)) {
            if (HIGHLIGHT_API_SUPPORTED) {
              (m.current ? nextCurrentRanges : nextMatchRanges).push(range);
              continue;
            }
            // Fallback (pane-relative, not row-relative — these
            // overlay divs are rendered as children of `.pane`, whose LEFT
            // edge sits offset from the row's own left edge by however many
            // mark-lane/pane columns precede it; an absolutely positioned
            // child's `top`/`left` resolve against its OWN containing
            // block's padding edge, never the row's).
            if (!paneRect || !pane) continue;
            for (const rect of range.getClientRects()) {
              if (rect.width <= 0 || rect.height <= 0) continue; // A degenerate/collapsed rect — nothing to draw.
              const pos = relativeTopLeft(rect, paneRect, pane);
              nextSearchHighlights.push({ side, top: pos.top, left: pos.left, width: rect.width, height: rect.height, current: m.current });
            }
          }
        }
      }

      block.units.forEach((_, unitIndex) => {
        // d5: a base unit a merged table draws as a head row isn't a unit of
        // its own here at all (no extent, mark, tint or popover).
        if (merge && side === 'left' && merge.baseTwin.has(unitIndex)) return;
        const el = merge ? mergedEl(unitIndex) : locateUnitElement(outer, block, unitIndex);
        if (el) {
          el.dataset.unitIndex = String(unitIndex);
          // Toggled every pass (not just added) so a unit that stops being
          // the changed one — e.g. after a refresh reshuffles line ranges —
          // doesn't keep a stale tint from an earlier measurement. The tint,
          // paired line and sign all come from one `renderedUnitMark`.
          // d6: a merged list's item whose number alone changed is drawn
          // untinted (`plainHead`), and so is a merged table's header row
          // that isn't the same row on both sides (#252).
          const mark = renderedUnitMark(side, {
            changed: changed.has(unitIndex),
            paired: side === 'left' ? pairedBase.has(unitIndex) : pairedHead.has(unitIndex),
            plainHead: merge?.plainHead.has(unitIndex) ?? false,
          });
          el.classList.toggle(styles.unitTintRemoved, side === 'left' && mark.tint);
          el.classList.toggle(styles.unitPairedRemoved, side === 'left' && mark.paired);
          el.classList.toggle(styles.unitPairedAdded, side === 'right' && mark.paired);
          el.classList.toggle(styles.unitTintAdded, side === 'right' && mark.tint);
          // Issue #649: a whole-unit tint frames all of the unit's own images
          // (a mermaid diagram's `<img>` too); a word-compared one only the
          // images and task-list checkboxes in a changed range.
          const ownImages = unitOwnImages(el);
          const markedImages = mark.tint
            ? ownImages
            : mark.paired
              ? ((side === 'left' ? pairedImagesBase : pairedImagesHead).get(unitIndex) ?? [])
              : [];
          for (const img of markedImages) img.classList.add(side === 'left' ? styles.imageMarkRemoved : styles.imageMarkAdded);
          // #252: a merged table's header row isn't tinted (`plainHead`), so the
          // images in its removed / added columns' headings are framed here —
          // the column's ground would not show behind an opaque image.
          if (side === 'right' && merge?.kind === 'table' && merge.plainHead.has(unitIndex)) {
            for (const [attr, cls] of [['data-merged-removed', styles.imageMarkRemoved], ['data-merged-added', styles.imageMarkAdded]] as const) {
              el.querySelectorAll(`th[${attr}]`).forEach((th) => th.querySelectorAll(IMAGE_SELECTOR).forEach((img) => img.classList.add(cls)));
            }
          }
          // Issue #520: a word-compared unit's line, whatever `showSigns` says.
          if (pane && paneRect && mark.paired) {
            unitLineSegmentsInPane(el, paneRect, pane.clientTop).forEach((seg, segment) => {
              nextPairedLines.push({ side, unitIndex, segment, ...seg });
            });
          }
          // Issue #489: the sign sits in the pane's left padding, on the
          // unit's first line.
          if (showSigns && pane && paneRect && mark.sign) {
            nextSigns.push({ side, unitIndex, top: signTopInPane(el, paneRect, pane.clientTop), sign: mark.sign });
          }
        }
        const elTop = el ? relativeTopLeft(el.getBoundingClientRect(), rowRect, rowEl).top : (paneOrigin?.top ?? 0);
        const elHeight = el ? el.getBoundingClientRect().height : 0;
        // M4 review fix d2: every unit's own extent, not just threaded
        // ones — the "+" strip needs to resolve ANY pointer Y to a unit.
        extents.push({ unitIndex, top: elTop, bottom: elTop + elHeight });

        // M4 "Markdown" k3 stage c ("アイコンの縦位置"): a mark centers on
        // its OWN unit's first line, same `firstLineRect` technique the
        // "+" already uses (M4 review fix d3) — not just top-aligned to
        // the unit's whole (possibly multi-line) box.
        const key = renderedUnitKey({ rowIndex, side, unitIndex });
        const threads = byUnit.get(key);
        // Issue #347: Claude's suggestions on this unit count in its mark too
        // (and hide with `hideComments`, unlike a forced edit/reply thread).
        const shownSuggestions = hideComments ? 0 : (suggestionsByUnit.get(key)?.length ?? 0);
        const shownQuestions = hideComments ? 0 : (questionsByUnit.get(key)?.length ?? 0);
        const threadCount = threads?.length ?? 0;
        if (threadCount > 0 || shownSuggestions > 0 || shownQuestions > 0) {
          const forced = threads !== undefined && forcedThreadId !== null && threads.some((t) => t.id === forcedThreadId);
          if (!hideComments || forced) {
            const line1 = el ? firstLineRect(el) : null;
            const markTop = line1
              ? line1.top + line1.height / 2 - rowRect.top - rowEl.clientTop - MARK_SIZE_PX / 2
              : elTop;
            nextMarks.push({ key, side, top: markTop, count: threadCount + shownSuggestions + shownQuestions });
          }
        }

        if (side === statusSide && unitIndex === 0) {
          const line1 = el ? firstLineRect(el) : null;
          if (line1) {
            nextStatusTop = line1.top + line1.height / 2 - rowRect.top - rowEl.clientTop - STATUS_ICON_SIZE_PX / 2;
          }
        }

        if (isOpenHere && openRef && openRef.side === side && openRef.unitIndex === unitIndex) {
          // Drawn INSIDE the pane (its own `position: relative` box), so
          // pane-relative — Issue #229 review a2: in Unified the head pane
          // of a two-block row sits a whole base pane lower than the row's
          // top (in Split every pane starts at the row's top, `paneOrigin.top`
          // 0, so nothing changes there). `clientTop`: the pair's head pane's
          // own dashed top border (`.panePairHead`) — absolute children start
          // inside it.
          nextHighlight = { side, top: elTop - (paneOrigin && pane ? paneOrigin.top + pane.clientTop : 0), height: elHeight };
          if (paneOrigin) {
            // M4 "Markdown" k3 stage c ("ポップオーバー"): 8px below the
            // unit's own bottom edge, inset 8px from the pane's own left/
            // right edges (replaces stage b's flush/full-width placement).
            nextOpenBox = {
              top: elTop + elHeight + POPOVER_GAP_PX,
              left: paneOrigin.left + POPOVER_GAP_PX,
              width: Math.max(0, paneWidth - POPOVER_GAP_PX * 2),
            };
          }
        }
      });
      nextExtents.set(side, extents);
    });
    unitExtentsRef.current = nextExtents;
    // M4 review fix B7: nothing in the per-unit loop above ever set a top
    // (no unit at all on `statusSide`, e.g. an empty fenced code block) —
    // fall back to the pane's own top edge rather than silently showing no
    // badge/checkbox for this row.
    if (nextStatusTop === null && statusSidePaneTop !== null) {
      nextStatusTop = statusSidePaneTop + STATUS_FALLBACK_OFFSET_PX;
    }

    setMarks((prev) => (marksEqual(prev, nextMarks) ? prev : nextMarks));
    setSignMarks((prev) => (signsEqual(prev, nextSigns) ? prev : nextSigns));
    setPairedLines((prev) => (pairedLinesEqual(prev, nextPairedLines) ? prev : nextPairedLines));
    setOpenBox((prev) => (boxEqual(prev, nextOpenBox) ? prev : nextOpenBox));
    setHighlight((prev) => (highlightEqual(prev, nextHighlight) ? prev : nextHighlight));
    setStatusTop((prev) => (statusTopEqual(prev, nextStatusTop) ? prev : nextStatusTop));
    setSearchHighlights((prev) => (searchHighlightsEqual(prev, nextSearchHighlights) ? prev : nextSearchHighlights));
    // Reconciles this row's own ranges into the shared CSS
    // Custom Highlight API sets (a no-op besides forgetting `prev` when
    // `!HIGHLIGHT_API_SUPPORTED`) — imperative, not `setState`, since
    // nothing here is React-rendered (`syncRowHighlights`'s own doc).
    registeredHighlightsRef.current = syncRowHighlights(registeredHighlightsRef.current, {
      match: nextMatchRanges,
      current: nextCurrentRanges,
      inlineRemoved: nextInlineRemoved,
      inlineAdded: nextInlineAdded,
    });
    // Review m2: `urlCtx` isn't read inside this callback's own body, but
    // it HAS to be a dep anyway — `HtmlBlockPane`'s `rewriteMarkdownBlockHtml`
    // (keyed on the SAME `urlCtx`) swaps `dangerouslySetInnerHTML` whenever
    // it changes (e.g. `repo` arriving once `useRepos` resolves), which
    // replaces every unit element in this pane outright — `data-unit-index`/
    // the tint classes `measure` applied
    // rarely changes just from a `src` swap, the `ResizeObserver` below
    // never fires to re-run this on its own. Depending on `urlCtx` here
    // gives `measure` a new identity exactly when that swap happens, so
    // the `useLayoutEffect` right below re-runs and re-applies them to the
    // fresh DOM. `urlCtx` is intentionally a dep below despite not being
    // read above.
    //
    // Review c1 (#158): `theme` is the same story — not read inside this
    // callback's own body, but `Markdown.tsx`'s `HtmlSegment` re-runs its
    // own `pinColorSchemeMedia(html, theme)` `useMemo` whenever `theme`
    // changes (docs/design.md §7 "テーマ" → "Markdown の
    // `<picture><source media>`"), which swaps `dangerouslySetInnerHTML`
    // for any `html` block that mentions `prefers-color-scheme` the exact
    // same way a `urlCtx` change does — replacing the unit elements
    // `measure` last attached `data-unit-index`/the tint classes/search
    // Ranges to. Without `theme` as a dep here, a theme flip would leave
    // those stale until something else (a resize, say) happened to
    // re-trigger `measure` on its own. `dropColorModeOnly` (#188) swaps the
    // DOM on a theme flip the same way (it removes `#gh-*-mode-only`
    // elements), and the search offsets used here are counted per theme.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    row,
    rowIndex,
    byUnit,
    suggestionsByUnit,
    questionsByUnit,
    hideComments,
    forcedThreadId,
    isOpenHere,
    openRef,
    outerRefOf,
    paneRefOf,
    diffRows,
    baseChangedUnits,
    headChangedUnits,
    unitPairs,
    declEntry,
    headerEntry,
    headerFoldable,
    urlCtx,
    theme,
    baseBlockMatches,
    headBlockMatches,
    unified,
    sides,
    merge,
    showSigns,
  ]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  // `measure` itself is recreated whenever any of its deps changes (e.g.
  // `openRef`) — kept in a ref, updated every render, so the
  // `ResizeObserver` effect below can call the LATEST `measure` without
  // needing it in ITS OWN dependency array, and so never tears down and
  // rebuilds the observer just because `measure`'s identity moved.
  const measureRef = useRef(measure);
  useEffect(() => {
    measureRef.current = measure;
  });

  // Mounts once per row (and again when its panes are replaced, below):
  // re-measures on resize (Shiki tokenizing
  // and web fonts loading both change heights after the first paint —
  // docs/design.md §19, decision b5). Observes BOTH panes, not just the
  // row: the row's own height tracks its TALLER side (CSS Grid row
  // sizing), so the SHORTER side changing height alone never resizes the
  // row itself, yet its own units' offsets still need re-measuring.
  useEffect(() => {
    const rowEl = rowElRef.current;
    const baseEl = basePaneRef.current;
    const headEl = headPaneRef.current;
    if (!rowEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureRef.current());
    // Issue #649: an image's frame needs putting back when an `<img>` is
    // swapped in or out without the pane's size changing — a missing image
    // replaced by its placeholder (`handleMarkdownImageError`, which has run
    // by the time this listener does), or an image or a mermaid diagram
    // finishing loading. Coalesced into one microtask (a page of broken
    // images fires many). Re-measuring only toggles classes and ranges, which
    // move nothing, so it can't fire another `ResizeObserver` or `load`.
    let imageMeasureQueued = false;
    const onImageEvent = (e: Event) => {
      // Only images in the panes can carry a frame (not a popover's thread
      // or an avatar). A plain image finishing loading is skipped when the
      // last `measure` already saw it; a new `<img>` (a diagram swapped in)
      // is not.
      const target = e.target;
      if (!(target instanceof Element)) return;
      // An `error` is always handled. A repo image's `error` can't be tested
      // against the panes: React's root capture runs before this row's, swaps
      // the `<img>` for a placeholder and so takes it out of the pane. Any
      // other `error` is rare, so it re-measures too.
      if (e.type === 'load') {
        const left = outerRefOf('left').current;
        const right = outerRefOf('right').current;
        if (!left?.contains(target) && !right?.contains(target)) return;
        if (seenImagesRef.current.has(target)) return;
      }
      if (imageMeasureQueued) return;
      imageMeasureQueued = true;
      queueMicrotask(() => {
        imageMeasureQueued = false;
        measureRef.current();
      });
    };
    rowEl.addEventListener('error', onImageEvent, true);
    rowEl.addEventListener('load', onImageEvent, true);
    observer.observe(rowEl);
    if (baseEl) observer.observe(baseEl);
    if (headEl) observer.observe(headEl);
    return () => {
      observer.disconnect();
      rowEl.removeEventListener('error', onImageEvent, true);
      rowEl.removeEventListener('load', onImageEvent, true);
    };
    // Issue #229 review b1: re-attached whenever the pane divs themselves
    // are replaced — Split ⇄ Unified renders them in different parents, and
    // Unified mounts only the drawn ones (`sides`) — so a pane that appeared
    // after mount is watched too.
  }, [unified, sides.base, sides.head, merge, outerRefOf]);

  // M4 review fix b5: while this row hosts the open popover, tells the
  // grid's own bottom-padding measurement to re-check whenever `openBox`
  // (this row's OWN popover position) settles — covers a plain MOVE
  // (switching to a different unit within this same row, or the position
  // settling after Shiki/fonts finish) that a `ResizeObserver` alone would
  // miss, since neither the popover's nor the grid's own SIZE necessarily
  // changes. `recomputeGridPadding` is only non-null on the open row (see
  // `RowItemProps` doc); its own equality guard makes any redundant call
  // here (e.g. `openBox` settling to the same value it already had) a
  // no-op.
  useLayoutEffect(() => {
    if (isOpenHere) recomputeGridPadding?.();
  }, [isOpenHere, openBox, recomputeGridPadding]);

  const openThreads = isOpenHere && openRef ? (byUnit.get(renderedUnitKey(openRef)) ?? EMPTY_THREADS) : EMPTY_THREADS;
  // M4 review fix b3: once `hideComments` is on, a FORCED popover (an
  // edit/reply keeping it open) shows only the thread it's actually
  // editing/replying to — every other thread on the same unit hides, same
  // as everywhere else `hideComments` applies. A MANUAL popover never
  // reaches this state at all: `RenderedDiff`'s own `hideComments` effect
  // closes it the instant the toggle turns on.
  const visibleOpenThreads = hideComments
    ? openThreads.filter((t) => forcedThreadId !== null && t.id === forcedThreadId)
    : openThreads;
  // Issue #347: this popover's suggestions (none while `hideComments` — a
  // forced popover only ever keeps the thread being edited).
  const openSuggestions =
    !hideComments && isOpenHere && openRef ? (suggestionsByUnit.get(renderedUnitKey(openRef)) ?? EMPTY_SUGGESTIONS) : EMPTY_SUGGESTIONS;
  // Issue #774: this popover's question threads (none while `hideComments`).
  const openQuestions =
    !hideComments && isOpenHere && openRef ? (questionsByUnit.get(renderedUnitKey(openRef)) ?? EMPTY_QUESTIONS) : EMPTY_QUESTIONS;
  const isDraftHere = isOpenHere && draftUnitRef !== null && openRef !== null && renderedUnitKey(draftUnitRef) === renderedUnitKey(openRef);
  // Issue #1007: with the tabs drawn, the popover's new draft is edited inside them.
  const popoverNewDraft = hideComments
    ? undefined
    : { path, anchor: cardTabAnchor(visibleOpenThreads, openQuestions), commentTab, modes: commentModes };
  const draftInTabs = isDraftHere && draftText !== null && popoverNewDraft !== undefined && cardTabsShown(visibleOpenThreads.length, openQuestions.length, popoverNewDraft);

  // The ONLY thing that should ever CLEAR the "+" is leaving the pane
  // entirely (`onPaneLeave`), genuinely entering a DIFFERENT unit's own
  // content, or the pointer leaving the "+" strip while over no unit's
  // content either (see `onPaneMove` below) — never a target with no
  // `[data-unit-index]` ancestor sitting OUTSIDE the strip (the pane's own
  // right-hand padding, or the "+" button itself, tagged
  // `data-rendered-plus` so this can recognize and ignore it explicitly).
  // `lastHoverUnit` additionally skips recomputing (and re-`setState`ing)
  // when the pointer is still resolving to the exact same unit it already
  // was — moving within one unit's own text fires several bubbled
  // `mousemove`s without this actually needing to do anything.
  const lastHoverUnit = useRef<{ side: DiffSide; unitIndex: number } | null>(null);
  // Shared by `onPaneMove` (a real DOM hover/strip move) and the effect
  // below (M4 review fix n6: `diffRows`/`commentable` finishing loading
  // while the pointer stayed put) — both need the exact same "is this
  // unit's last commentable line still there" check, and (M4 review fix
  // d3) the exact same first-line centering, against whichever DOM element
  // the unit currently has.
  const updateHoverPlus = useCallback(
    (side: DiffSide, unitIndex: number) => {
      const rowEl = rowElRef.current;
      const block = renderedBlockOf(row, side);
      if (!block || !rowEl) {
        setHoverPlus(null);
        return;
      }
      // M4 #128, docs/design.md §19 "mermaid" d1: a mermaid block's own
      // collapsed unit spans the whole block including its fence lines
      // (`collapseMermaidUnits`) so existing threads gather onto it no
      // matter which line they're anchored to — but a NEW comment must
      // still land on a CONTENT line, never a fence, which
      // `commentLine`'s default scan (the unit's own full `start_line`..
      // `end_line`) would otherwise be free to reach. NOT
      // `[block.first_line, block.end_line - 1]` — an UNCLOSED fence at EOF
      // (` ```mermaid\none\ntwo\n`, no closing ` ``` ` at all) has no
      // closing-fence line to subtract 1 for in the first place, so comrak's
      // own `end_line` for it already IS the last content line, and `- 1`
      // would land one line short (or even on `start_line` for a one-line
      // unclosed block). `first_line + (content line count) - 1` is correct
      // either way — the same line-count convention `ShikiCode`'s own
      // `firstLine` fallback (`text.split('\n')`) already uses, which is how
      // the server counted `units` for this block to begin with
      // (`crates/core/src/markdown.rs`'s `line_count`).
      let maxLine: number | undefined;
      let minLine: number | undefined;
      if (block.type === 'code' && block.lang === 'mermaid') {
        maxLine = block.first_line + block.text.split('\n').length - 1;
        minLine = block.first_line;
      }
      const line = commentLine(block.units, unitIndex, side, diffRows, commentable, maxLine, minLine);
      if (line === null) {
        setHoverPlus(null);
        return;
      }
      const pane = paneRefOf(side).current;
      // d5: in a merged table both sides' rows share one pane (and their unit
      // indices), so the row is looked up by side too.
      const unitEl = pane?.querySelector<HTMLElement>(merge ? mergedUnitSelector(side, unitIndex) : `[data-unit-index="${unitIndex}"]`);
      if (!pane || !unitEl) {
        setHoverPlus(null);
        return;
      }
      // M4 review fix d3: centers on the unit's own FIRST LINE box (its
      // actual line height — a heading's is taller than body text's), not
      // the unit's whole element (wrong for a multi-line paragraph: it
      // would center on the paragraph as a whole, not its first line) and
      // not a fixed offset from the element's own top (wrong whenever an
      // element's line height isn't exactly what raw mode's monospace rows
      // use).
      //
      // Pane-relative (Issue #229 review a2): the "+" is drawn inside the
      // pane, and in Unified the head pane of a two-block row starts below
      // the base pane rather than at the row's top. The same value as a
      // row-relative one in Split, where every pane starts at the row's top.
      const line1 = firstLineRect(unitEl);
      const top = line1.top + line1.height / 2 - pane.getBoundingClientRect().top - pane.clientTop - PLUS_SIZE_PX / 2;
      setHoverPlus({ side, unitIndex, line, top });
    },
    [row, diffRows, commentable, paneRefOf, merge],
  );
  // M4 review fix d2: `mousemove`, not `mouseover` — the "+" strip (the
  // pane's own left padding) has no child elements of its own to enter, so
  // `mouseover` alone would never fire again while the pointer just slides
  // down through it.
  const onPaneMove = useCallback(
    (side: DiffSide) => (e: React.MouseEvent<HTMLDivElement>) => {
      if (!commentsAllowed) return;
      const target = e.target as HTMLElement;
      if (target.closest('[data-rendered-plus]')) return; // Hovering the "+" itself — keep showing it.

      // `unitSide`: d5 — a merged table's one pane holds both sides' rows
      // (tagged `data-unit-side` by `measure`), so the row names its side.
      const selectUnit = (unitIndex: number, unitSide: DiffSide = side) => {
        const last = lastHoverUnit.current;
        if (last && last.side === unitSide && last.unitIndex === unitIndex) return; // Same unit — nothing changed.
        lastHoverUnit.current = { side: unitSide, unitIndex };
        updateHoverPlus(unitSide, unitIndex);
      };

      // d5: a merged table's row says its own side and unit (`mergedUnitAt`).
      const mergedHit = merge ? mergedUnitAt(target) : null;
      if (mergedHit) {
        selectUnit(mergedHit.unit, mergedHit.side);
        return;
      }
      const unitEl = merge ? null : target.closest<HTMLElement>('[data-unit-index]');
      if (unitEl) {
        selectUnit(Number(unitEl.dataset.unitIndex));
        return;
      }

      // Not over any unit's own content — check the "+" strip (the pane's
      // own left padding, where the "+" itself is drawn): pick the unit at
      // the pointer's Y among the already-measured extents, the same way
      // the raw view's line-number column does.
      const pane = paneRefOf(side).current;
      const rowEl = rowElRef.current;
      if (!pane || !rowEl) return;
      const paneRect = pane.getBoundingClientRect();
      const x = e.clientX - paneRect.left;
      if (x < 0 || x >= STRIP_WIDTH_PX) return; // Outside the strip too — keep whatever's already showing.
      const rowRect = rowEl.getBoundingClientRect();
      const y = e.clientY - rowRect.top - rowEl.clientTop;
      // d5: a merged table's strip covers both sides' rows (which never
      // overlap vertically).
      for (const s of merge ? (['left', 'right'] as const) : [side]) {
        const unitIndex = unitAtY(unitExtentsRef.current.get(s) ?? [], y);
        if (unitIndex !== null) {
          selectUnit(unitIndex, s);
          return;
        }
      } // Between units — keep the last one (no flicker).
    },
    [commentsAllowed, updateHoverPlus, paneRefOf, merge],
  );
  const onPaneLeave = useCallback(() => {
    lastHoverUnit.current = null;
    setHoverPlus(null);
  }, []);
  // M4 review fix n6: `onPaneMove` only ever fires on a genuine DOM
  // pointer event, so a unit hovered BEFORE `diffRows`/`commentable`
  // finished loading would otherwise never get a second look once they
  // arrive — `commentLine` always returned `null` (nothing was commentable
  // yet) and nothing re-evaluated it. Re-runs the exact same check the
  // moment either changes, as long as the pointer is still over some unit.
  useEffect(() => {
    const last = lastHoverUnit.current;
    if (!last) return;
    updateHoverPlus(last.side, last.unitIndex);
  }, [diffRows, commentable, updateHoverPlus]);

  // M4 "Markdown" k3 stage c review (#37): a pane itself carries no tint of
  // its own any more — only the CHANGED units within it do (`measure`'s own
  // `changedUnits`/`.unitTintRemoved`/`.unitTintAdded`, applied straight to
  // each unit's own DOM element). `.empty` (the far side of a one-sided
  // row) is unaffected — it still stands in for a genuinely missing side.
  // docs/design.md §20 "検索": the "current" match's own pane gets the same
  // orange gutter line raw's `.gutterSearchCurrent`
  // draws — `current` is whichever of `baseBlockMatches`/
  // `headBlockMatches` actually has a `current: true` entry (computed
  // below, once each, rather than re-deriving it here per pane).
  const paneClass = (present: boolean, side: 'base' | 'head', current: boolean, pairHead: boolean) =>
    [
      styles.pane,
      side === 'base' ? styles.paneBase : styles.paneHead,
      present ? '' : styles.empty,
      commentsAllowed ? styles.paneCommentable : '',
      current ? styles.paneSearchCurrent : '',
      pairHead ? styles.panePairHead : '',
      declEntry || headerEntry ? styles.paneDeclAnchor : '',
    ].join(' ');

  // `side === null` (Issue #229, Unified): the one lane shows every mark,
  // each already measured against its own side's unit.
  const renderMarkLane = (side: DiffSide | null, className: string) => (
    <div className={className}>
      {marks
        .filter((m) => side === null || m.side === side)
        .map((m) => {
          const open = openRef !== null && renderedUnitKey(openRef) === m.key;
          return (
            <button
              key={m.key}
              type="button"
              className={styles.mark}
              style={{ top: m.top }}
              // Tagged so the document-level outside-click handler
              // (`RenderedDiff`'s own effect) can recognize and ignore a
              // mousedown that lands on a mark BEFORE this `onClick`
              // fires — otherwise the mousedown closed the popover first
              // and the following click just reopened it, making a mark
              // unable to close its own popover.
              data-rendered-mark="true"
              onClick={(e) => onToggleOpen(parseRenderedUnitKey(m.key), e.currentTarget)}
              title={t('diff.rendered.threads', { n: m.count })}
              aria-label={t('diff.rendered.showThreads', { n: m.count })}
              aria-expanded={open}
            >
              <CommentsIcon size={11} />
              {m.count > 1 && <span className={styles.markCount}>{m.count}</span>}
            </button>
          );
        })}
    </div>
  );

  // One side's pane — Split puts the two next to each other (each after its
  // own mark lane), Unified stacks the drawn ones (`sides`) in one column.
  // `pairHead` (Unified): the head block of a `modified` pair, drawn right
  // under its base block (`.panePairHead`'s divider).
  //
  // `'merged'` (d5): the one pane of a merged table (`merge`), holding both
  // sides' rows — it stands in as BOTH sides' pane and outer element, so
  // `measure`'s per-side pass finds each side's rows in it, and every
  // overlay (the "+", the open unit's wash, search boxes) of either side is
  // drawn in it.
  const renderPane = (side: DiffSide | 'merged', pairHead: boolean) => {
    const isMerged = side === 'merged';
    const isBase = side === 'left';
    const block = isMerged ? null : isBase ? row.base : row.head;
    const blockMatches = isBase ? baseBlockMatches : headBlockMatches;
    const shows = (s: DiffSide) => isMerged || s === side;
    const hasCurrent = isMerged ? baseHasCurrentMatch || headHasCurrentMatch : isBase ? baseHasCurrentMatch : headHasCurrentMatch;
    return (
      <div
        className={paneClass(isMerged || block !== null, isBase ? 'base' : 'head', hasCurrent, pairHead)}
        ref={
          isMerged
            ? (el: HTMLDivElement | null) => {
                basePaneRef.current = el;
                headPaneRef.current = el;
              }
            : isBase
              ? basePaneRef
              : headPaneRef
        }
        // queried from OUTSIDE this component (`RenderedDiff`'s
        // own row-anchor search-landing effect, which has no ref into any
        // particular `RowItem`) to find the right pane's own code-line div/
        // `.html` container without guessing at DOM child order.
        data-pane-side={side}
        // §2「選択とコピー」: the pane is the text cell `lib/copySide.ts` copies from.
        data-copy-side={unified ? 'unified' : side}
        // (Unified stacks a changed row's base and head panes too: they are one column.)
        data-copy-rendered=""
        data-copy-empty={isMerged ? (merge ? undefined : '') : block ? undefined : ''}
        // d6: which unit element the merged block has, for the landing.
        data-merged-unit-tag={isMerged && merge ? unitTagOf(merge) : undefined}
        onMouseMove={onPaneMove(isMerged ? 'right' : side)}
        onMouseLeave={onPaneLeave}
      >
        {/* M4 "Markdown" k3 stage c review (#37): this heading row's own
         * (or, #1044, the foldable front matter's anchor row's) fold ▾ — a real sibling `<button>`, never injected into the
         * heading's own sanitized HTML. Fixed `top`/`left`
         * (`DECL_CHEVRON_TOP_PX`/`declChevronLeft`) so folding/unfolding
         * only rotates it IN PLACE — see those constants' own doc. Only on
         * `chevronSide` (the base pane, or the head pane for an ADDED
         * section — no base heading to put it next to at all; the front
         * matter's rule is at `chevronSide`), so there's still only ONE
         * chevron per row. */}
        {foldDecl && shows(chevronSide) && (
          <button
            type="button"
            className={styles.declChevron}
            style={{ top: DECL_CHEVRON_TOP_PX, left: declChevronLeft(commentsAllowed) }}
            onClick={() => onToggleDeclFold(foldDecl)}
            aria-label={t('diff.rendered.foldSection')}
            title={t('diff.rendered.foldSection')}
          >
            <Chevron open size={DECL_CHEVRON_ICON_SIZE_PX} />
          </button>
        )}
        {isMerged && merge && (
          <IndentedPane indent={foldDecl ? DECL_CHEVRON_SIZE_PX + DECL_CHEVRON_GAP_PX : null}>
            <MergedBlockPane
              row={row}
              plan={merge}
              theme={theme}
              urlCtx={urlCtx}
              wrapperRef={(el) => {
                baseOuterRef.current = el;
                headOuterRef.current = el;
              }}
            />
          </IndentedPane>
        )}
        {block && (
          <IndentedPane indent={foldDecl && chevronSide === side ? DECL_CHEVRON_SIZE_PX + DECL_CHEVRON_GAP_PX : null}>
            <Pane
              block={block}
              theme={theme}
              outerRef={(el) => ((isBase ? baseOuterRef : headOuterRef).current = el)}
              side={isBase ? 'base' : 'head'}
              urlCtx={urlCtx}
              matches={blockMatches}
              onRendered={() => measureRef.current()}
            />
          </IndentedPane>
        )}
        {pairedLines
          .filter((l) => shows(l.side))
          .map((l) => (
            <div
              key={`${l.side}:${l.unitIndex}:${l.segment}`}
              className={`${styles.unitPairedLine} ${l.side === 'left' ? styles.unitPairedLineRemoved : styles.unitPairedLineAdded}`}
              style={{ top: l.top, height: l.height }}
              aria-hidden
            />
          ))}
        {signMarks
          .filter((m) => shows(m.side))
          .map((m) => (
            <div
              key={`${m.side}:${m.unitIndex}`}
              className={`${styles.unitSign} ${m.sign === '-' ? styles.unitSignRemoved : styles.unitSignAdded}`}
              style={{ top: m.top }}
              aria-hidden
            >
              {m.sign}
            </div>
          ))}
        {highlight && shows(highlight.side) && (
          <div className={styles.unitHighlight} style={{ top: highlight.top, height: highlight.height }} aria-hidden />
        )}
        {/* docs/design.md §20 "検索": an `html` block's own
         * search-match overlay(s) — see `SearchHighlightBox`'s own doc for
         * why a match can draw more than one of these. Translucent, so the
         * text underneath (painted earlier, by `<Pane>` above) still reads
         * through (`RenderedDiff.module.css`'s own doc on `.searchHighlight`). */}
        {searchHighlights
          .filter((h) => shows(h.side))
          .map((h, i) => (
            <div
              key={i}
              className={`${styles.searchHighlight} ${h.current ? styles.searchHighlightCurrent : styles.searchHighlightMatch}`}
              style={{ top: h.top, left: h.left, width: h.width, height: h.height }}
              aria-hidden
            />
          ))}
        {commentsAllowed && hoverPlus && shows(hoverPlus.side) && (
          <button
            type="button"
            className={styles.plus}
            style={{ top: hoverPlus.top }}
            data-rendered-plus="true"
            onClick={() => onOpenComment(hoverPlus.side, hoverPlus.line)}
            title={t('diff.addComment')}
            aria-label={t('diff.addComment')}
          >
            <PlusIcon />
          </button>
        )}
      </div>
    );
  };

  const pair = unified && sides.base && sides.head && !merge;
  // Unified, `joinedSides` (or a merged table's row drawn once for both
  // sides, d5): which chip each card of the open popover gets.
  const popoverMarks = unifiedSideMarks(
    joinedSides || (merge !== null && openRef?.side === 'right' && mergedTwinHeads.has(openRef.unitIndex)),
    visibleOpenThreads.some((t) => t.side === 'left') ||
      openSuggestions.some((sg) => sg.side === 'left') ||
      openQuestions.some((q) => q.side === 'left') ||
      (isDraftHere && draftText?.side === 'left'),
  );

  // Issue #651: the anchor row's line starts below the measured `statusTop`
  // (`undefined` = a CSS-positioned start; `null` = not measured, draw none).
  const rangeStyle =
    rangeLine?.top === 'anchor' ? (statusTop === null ? null : { top: statusTop + RANGE_LINE_ANCHOR_OFFSET_PX }) : undefined;

  return (
    // `zIndex: 1` — enough to paint over the rows BELOW this one (which
    // stay at the default `auto`/0), but still under
    // `FileHeader.module.css`'s own sticky header (`z-index: 2`).
    <div
      // M4 review fix B2: a decl-anchor row's own DOM id, same
      // `declDomId(path, key)` raw's `Row` uses — lets the rendered-mode
      // scroll-to-declaration effect (`RenderedDiff`'s own, below) find it
      // with a plain `document.getElementById`, no virtualizer to ask. The
      // front matter's checkbox row has one even when it can't fold (#650
      // shape), so `n`/`p` and the tree's jump land there (docs/design.md §19).
      id={declEntry || headerEntry ? declDomId(path, (declEntry ?? headerEntry)!.key) : undefined}
      className={unified ? `${styles.row} ${styles.rowUnified}` : styles.row}
      style={isOpenHere ? { zIndex: 1 } : undefined}
      ref={rowElRef}
      // M4 "Markdown" k3 stage c: a decl-anchor row's own hook for the
      // sticky "current declaration" strip's scroll computation
      // (`RenderedDiff`'s own effect, below) — only ever present on the
      // ONE row `foldDecl` names (a section's anchor row, or the foldable
      // front matter's).
      data-decl-anchor-key={foldDecl ? foldDecl.key : undefined}
      // M4 review fix B3: lets the sticky-strip computation (`RenderedDiff`'s
      // own effect, below) tell an ordinary row apart from a `declFolded`/
      // gap row (neither of which renders a `RowItem` at all, so they tag
      // their own root div directly instead — see `RenderedDiff`'s render)
      // by walking `.grid`'s own DOM children, and look this row's own
      // decl RANGE up by index without needing its own `rowIndex` prop
      // threaded any further than this one attribute.
      data-row-kind="row"
      data-row-index={rowIndex}
    >
      {unified ? (
        <>
          {/* Issue #229 (Unified): ONE comment-mark lane — every mark sits
           * at its own unit's height, and base/head blocks never share a
           * height here (they're stacked), so one lane can't be ambiguous.
           * A `modified` pair's lane carries the pair's left rule
           * (`.markLanePair`). */}
          {renderMarkLane(null, pair ? `${styles.markLaneLeft} ${styles.markLanePair}` : styles.markLaneLeft)}
          <div className={styles.unifiedPanes} data-copy-holds>
            {merge ? (
              renderPane('merged', false)
            ) : (
              <>
                {sides.base && renderPane('left', false)}
                {sides.head && renderPane('right', pair)}
              </>
            )}
          </div>
        </>
      ) : (
        <>
          {/* M4 "Markdown" k3 stage c (#37, docs/design.md §19 "宣言"): one
           * comment-mark lane per side — a block's base/head rows don't line
           * up 1:1, so a single shared lane (stage b) can't say which side a
           * mark belongs to without the two potentially overlapping. */}
          {renderMarkLane('left', styles.markLaneLeft)}
          {renderPane('left', false)}
          {renderMarkLane('right', styles.markLaneRight)}
          {renderPane('right', false)}
        </>
      )}
      {/* M4 "Markdown" k3 stage c review (#37, raw に揃える): the shared
       * status lane shows the section's own A/M/D badge(s) + Viewed
       * checkbox ONLY on a decl-anchor row (or the front matter's
       * anchor row, #650) — same as raw's own
       * `DeclControls`, which never has anything to say about an ordinary
       * block row either. `RenderedRow.added`/`removed` (the old per-block
       * A/D badges this replaced) are no longer read here — the changed-
       * unit tint (`measure`'s own `changedUnits`) is what shows where the
       * changes are now. M4 review fix B5: the checkbox (and "changed
       * since viewed" mark) are gated on `status !== 'unchanged'` the same
       * way `DeclControls` itself does (§6, "unchanged の宣言は確認対象
       * 外") — an unchanged decl only reaches an anchor row at all via a
       * manual ▾/▸ (its own `collapsed` never defaults true), and even
       * then has nothing here to check/uncheck. `DeclStatusBadge` already
       * renders nothing of its own for `'unchanged'`, so only the
       * checkbox/changed-mark need the explicit guard. */}
      <div className={styles.statusLane}>
        {(declEntry ?? headerEntry) && statusTop !== null && (
          <div className={styles.statusIcons} style={{ top: statusTop }}>
            <RenderedDeclControls decl={(declEntry ?? headerEntry)!} onToggleViewed={onToggleDeclViewed} />
          </div>
        )}
        {/* Issue #651: the section's range line (the same thermometer as
         * raw's `.rangeLine`, §7 「範囲線」). The anchor row starts it 2px
         * under the 12px checkbox (which ends at `statusTop` + 13); every
         * other start is `.rangeTopCap` or flat. Sections without a checkbox
         * (unchanged / read-only) get no line (#1134). */}
        {rangeLine && rangeStyle !== null && (
          <span
            aria-hidden
            className={[
              styles.rangeLine,
              rangeLine.top === 'anchor' ? styles.rangeTopAnchor : rangeLine.top === 'cap' ? styles.rangeTopCap : '',
              rangeLine.bottom === 'ball' ? styles.rangeBottomBall : '',
            ]
              .filter(Boolean)
              .join(' ')}
            style={rangeStyle}
          />
        )}
      </div>
      {isOpenHere && openRef && openBox && (
        <div ref={registerPopoverEl} className={styles.popover} data-copy-skip style={openBox}>
          {!isForcedOpen && (
            <div className={styles.popoverHead}>
              <CloseButton size={20} onClick={onCloseManual} />
            </div>
          )}
          <CardTabs
            tabKey={`rendered\0${path}\0${renderedUnitKey(openRef)}`}
            followKeys={[
              ...visibleOpenThreads.flatMap((t) => (t.line === null ? [] : [cardTabKey(path, t.side, t.line)])),
              ...openQuestions.map((q) => cardTabKey(path, q.side, q.line)),
              ...(draftInTabs && draftText ? [cardTabKey(path, draftText.side, draftText.line)] : []),
            ]}
            commentCount={visibleOpenThreads.length}
            questionCount={openQuestions.length}
            newDraft={popoverNewDraft}
            editor={
              draftInTabs && draftText ? (
                <CommentEditor
                  sessionId={sessionId}
                  position={draftPositionLabel(draftText.side, draftText.line, draftText.startLine)}
                  side={draftText.side}
                  placement="inline"
                  rows={diffRows}
                  modes={commentModes}
                  bare
                />
              ) : undefined
            }
            comments={
              <>
              {visibleOpenThreads.map((t) => {
                const folded = threadFolds.get(t.id) ?? t.resolved;
                return (
                  <ThreadCard
                    key={t.id}
                    sessionId={sessionId}
                    thread={t}
                    headMatches={headMatches}
                    folded={folded}
                    onToggleFold={() => setThreadFolded(t.id, !folded)}
                    sideMark={t.side === 'left' ? popoverMarks.left : popoverMarks.right}
                    rows={diffRows}
                  />
                );
              })}
              </>
            }
            questions={
              <>
              {openQuestions.map((q) => (
                <QuestionCard
                  key={`question-${q.id}`}
                  sessionId={sessionId}
                  thread={q}
                  sideMark={q.side === 'left' ? popoverMarks.left : popoverMarks.right}
                  post={commentTab ? { enabled: commentModes.comment, held: commentsHeld } : undefined}
                />
              ))}
              </>
            }
          />
          {openSuggestions.map((sg) => (
            <SuggestionCard
              key={`suggestion-${sg.id}`}
              sessionId={sessionId}
              suggestion={sg}
              canAccept={canAcceptSuggestions}
              sideMark={sg.side === 'left' ? popoverMarks.left : popoverMarks.right}
            />
          ))}
          {isDraftHere && draftText && !draftInTabs && (
            <CommentEditor
              sessionId={sessionId}
              position={draftPositionLabel(draftText.side, draftText.line, draftText.startLine)}
              side={draftText.side}
              placement="inline"
              rows={diffRows}
              modes={commentModes}
              sideMark={draftText.side === 'left' ? popoverMarks.left : popoverMarks.right}
            />
          )}
        </div>
      )}
    </div>
  );
});

// `RenderedDisplayItem`/`buildRenderedDisplayItems`/`isRunExpanded`
// (2026-09-25 review, #131) moved to `lib/renderedComments.ts` —
// `lib/useSearch.ts` needs the exact same row/run/decl-fold decision this
// component renders from (docs/design.md §20 "検索" "範囲") to tell whether
// a rendered-mode match is currently displayed, for a file that may not even
// be mounted right now (virtualization). See that module's own doc for the
// split. `findRunContaining` — this component's OWN former helper for
// EXPANDING a run a search landing hid inside — was removed outright rather
// than moved (p3/2026-09-26 review): a search landing never expands a run
// anymore (docs/design.md §20 "範囲" skips it instead), so nothing calls it
// any longer.

/**
 * docs/design.md §20 "検索" "着地": where exactly a search
 * landing should align to within row `rowIndex` — the `RectSource`
 * `alignUnderHeader` (`lib/scrollAlign.ts`) nudges `scrollTop` against.
 * `side`/`start` come straight off the `'renderedRow'` `ScrollAnchor`
 * (`SearchBar.tsx`'s `landOn`, `lib/history.ts`'s own doc on why they're put
 * THERE instead of this effect re-deriving "the current match" from search
 * state at landing time). `code`: the specific content line's
 * own `[data-line]` div (real `<mark>`s already highlight it — see
 * `CodeBlockPane`/`ShikiCode`'s own `matches` prop). `html`: a zero-width
 * `Range` collapsed at `start` (`renderedDiffDom.ts`'s `caretAt`) — only the
 * vertical LANDING position is needed here (the full-width highlight box is
 * a separate concern, `measure()`'s own `searchHighlights`, which has the
 * match's real `end` too), and `Range` itself implements
 * `getBoundingClientRect()`, so no separate "wrap it in an element" step is
 * needed (`lib/scrollAlign.ts`'s own doc on `alignUnderHeader`'s `getEl`).
 * `null` when anything along the way isn't there (the row/pane isn't
 * mounted yet, or the diff changed since) — `alignUnderHeader` already
 * treats that as "not mounted yet, try again next frame".
 *
 * Re-run fresh on every `alignUnderHeader` pass (never cached) — see
 * `caretAt`'s own doc on why that's both correct and cheap enough.
 */
function renderedMatchLandingTarget(gridEl: HTMLElement, rowIndex: number, row: RenderedRow, side: DiffSide, start: number, theme: Theme): RectSource | null {
  const rowEl = gridEl.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"]`);
  if (!rowEl) return null;
  const block = renderedBlockOf(row, side);
  if (!block) return null;
  // Issue #229 d5: a merged table (Unified) — the match's table row first
  // (`tableUnitTextRanges`), then the caret inside that row's own element
  // (a base row drawn once lands on its head twin, `mergedUnitSelector`).
  const mergedEl = rowEl.querySelector<HTMLElement>('[data-pane-side="merged"]');
  if (mergedEl) return mergedLandingTarget(mergedEl, block, side, start, mergedEl.dataset.mergedUnitTag === 'li' ? 'li' : 'tr', theme);
  const paneEl = rowEl.querySelector<HTMLElement>(`[data-pane-side="${side}"]`);
  if (!paneEl) return null;
  if (block.type === 'code') {
    const dataLine = block.first_line + matchLineIndex(block.text, start);
    return paneEl.querySelector<HTMLElement>(`[data-line="${dataLine}"]`);
  }
  const container = htmlContainerOf(paneEl);
  return container ? caretAt(container, start) : null;
}

/**
 * Where a revealed unit's element sits (docs/design.md §24 "ジャンプはカードが
 * 見える状態で着地する"), for the landing's `alignUnderHeader`: the unit's own
 * element — a merged Unified table/list's, an html block's `li`/`tr`/root, a
 * code block's line — falling back to its pane, then its row. `null` while the
 * row isn't mounted yet (`alignUnderHeader` retries next frame).
 */
function renderedUnitLandingTarget(gridEl: HTMLElement, row: RenderedRow | undefined, ref: RenderedUnitRef): HTMLElement | null {
  const rowEl = gridEl.querySelector<HTMLElement>(`[data-row-index="${ref.rowIndex}"]`);
  if (!rowEl) return null;
  const mergedEl = rowEl.querySelector<HTMLElement>('[data-pane-side="merged"]');
  if (mergedEl) return mergedEl.querySelector<HTMLElement>(mergedUnitSelector(ref.side, ref.unitIndex)) ?? mergedEl;
  const paneEl = rowEl.querySelector<HTMLElement>(`[data-pane-side="${ref.side}"]`);
  const block = row ? renderedBlockOf(row, ref.side) : null;
  if (!paneEl || !block) return paneEl ?? rowEl;
  const unit = block.units[ref.unitIndex];
  if (block.type === 'code') return (unit && paneEl.querySelector<HTMLElement>(`[data-line="${unit.start_line}"]`)) ?? paneEl;
  return locateUnitElement(htmlContainerOf(paneEl), block, ref.unitIndex) ?? paneEl;
}

interface Props {
  sessionId: number;
  path: string;
  /** `rendered mode on AND this file is Markdown` — gates the fetch itself
   * (`useRenderedDiff`'s own `enabled`), not just whether this component is
   * mounted, so a stray remount during the rendered/raw toggle's own
   * transition never issues a request a non-Markdown/raw file has no use
   * for (docs/design.md §19: "Go セッションでは一切呼ばない"). */
  enabled: boolean;
  /** M4 "Markdown" k3 stage b (#37): the same three the raw view's
   * `SplitDiff`/`FileDiffBody` get from `FileDiffSection` — see that
   * component's own `Props` doc on each. */
  isPullRequest: boolean;
  commentsHeld: boolean;
  /** Issue #774 (docs/design.md §41): whether a question can be asked about
   * this file (`FileDiffSection` judges the session and the file). Omitted
   * means `false`. */
  questionsAllowed?: boolean;
  sessionHeadSha: string;
  /** Issue #109 a4 (docs/design.md §19 "ファイル内の相対 URL") — see
   * `FileDiffSection.tsx`'s own `Props` doc on both; folded into `urlCtx`
   * (below) alongside `sessionId`/`isPullRequest`/`sessionHeadSha` above. */
  repo: { owner: string; name: string } | null;
  baseSha: string;
  /** M4 "Markdown" k3 stage c (#37): the same mutation callback
   * `FileDiffSection.tsx` already hands `SplitDiff`/`FileHeader` — a decl's
   * Viewed checkbox (status lane, or the sticky strip) calls this directly. */
  onToggleDeclViewed: (key: string, viewed: boolean) => void;
  /** Reports which `section` decl's heading row is the last one scrolled
   * above the sticky file header, so `FileHeader`'s own "current
   * declaration" strip works in rendered mode too (stage c) — same shape
   * `SplitDiff.tsx` already reports for the raw view. `null` while nothing
   * has scrolled past yet. */
  onStickyUnitChange: (sticky: { key: string; toggleFold: (entry: DeclEntry) => void } | null) => void;
  /** The sticky file header's own height, in px — `FileDiffSection.tsx`'s
   * own measurement, the same value `FileDiffBody`/`SplitDiff` already get. */
  headerHeight: number;
  /** The app's own scroll container — needed to compute the sticky decl the
   * same way `SplitDiff.tsx` does (a scroll position compared against
   * `headerHeight`), since this component isn't virtualized and so has no
   * virtualizer of its own to ask. */
  scrollElRef: RefObject<HTMLDivElement | null>;
}

/** Everything every `<RowItem>` needs that ISN'T narrowed to a single row
 * (M4 review fix n7: `renderRow` below builds a `<RowItem>` from this plus
 * a `row`/`rowIndex`, replacing what used to be two near-identical 21-prop
 * JSX blocks). */
interface RowCommon {
  path: string;
  theme: Theme;
  sessionId: number;
  /** Issue #109 a4 — see `HtmlBlockPane`'s own doc. */
  urlCtx: MarkdownFileUrlContext;
  diffRows: DiffRow[];
  commentable: Map<number, CommentableSides>;
  commentsAllowed: boolean;
  headMatches: boolean;
  hideComments: boolean;
  byUnit: Map<string, LineThread[]>;
  suggestionsByUnit: Map<string, Suggestion[]>;
  canAcceptSuggestions: boolean;
  /** Issue #1007: whether a popover may have a Comments tab (a `pull_request` session whose threads are read). */
  commentTab: boolean;
  commentsHeld: boolean;
  questionsByUnit: Map<string, QuestionThread[]>;
  commentModes: CommentModes;
  threadFolds: Map<string, boolean>;
  setThreadFolded: (threadId: string, folded: boolean) => void;
  forcedThreadId: string | null;
  openRef: RenderedUnitRef | null;
  isForcedOpen: boolean;
  onToggleOpen: (ref: RenderedUnitRef, triggerEl: HTMLButtonElement) => void;
  onCloseManual: () => void;
  onOpenComment: (side: DiffSide, line: number) => void;
  registerPopoverEl: (el: HTMLDivElement | null) => void;
  recomputeGridPadding: () => void;
  draftRef: RenderedUnitRef | null;
  draftText: DraftText | null;
  declByAnchorRow: Map<number, DeclEntry>;
  /** Issue #651: per rendered row index, see `RowItemProps.rangeLine`. */
  rangeLines: Map<number, RangeLine>;
  headerAnchor: DeclAnchor | null;
  /** `renderedDeclLayout`'s `headerFoldable`, see `RowItemProps`. */
  headerFoldable: boolean;
  onToggleDeclViewed: (key: string, viewed: boolean) => void;
  onToggleDeclFold: (entry: DeclEntry) => void;
  /** docs/design.md §20 "検索": the app-wide search results
   * (`SearchProvider`) — `renderRow` below narrows it to this ONE row's own
   * matches (`searchOpen ? matchesForRow(path, rowIndex) : []`, same
   * "bar closed ⇒ no visual trace" gate raw's `SplitDiff.tsx` uses) before
   * ever constructing `<RowItem>`'s props, so `RowItem`'s own `memo` only
   * ever sees a change on a row whose OWN matches actually moved. Which
   * match (if any) is "current" is `RowItem`'s own concern, read straight
   * off the store — not resolved here. */
  searchOpen: boolean;
  matchesForRow: (path: string, row: number) => LineSearchMatch[];
  /** Issue #229 — see `RowItemProps.unified`. */
  unified: boolean;
  /** Issue #489 — see `RowItemProps.showSigns`. */
  showSigns: boolean;
}

const EMPTY_SEARCH_MATCHES: LineSearchMatch[] = [];

/** M4 review fix n2/n7: builds one `<RowItem>`, narrowing `openRef`/
 * `isForcedOpen`/`recomputeGridPadding` (only the row `common.openRef`
 * itself names gets them — every other row gets the stable `null`/`false`)
 * and `draftUnitRef`/`draftText` (only the row `common.draftRef` names)
 * right here, so `RowItem`'s own `memo` only ever sees an actual prop
 * change on the ONE row a given interaction affects. */
function renderRow(row: RenderedRow, rowIndex: number, common: RowCommon) {
  const isOpenRow = common.openRef !== null && common.openRef.rowIndex === rowIndex;
  const isDraftRow = common.draftRef !== null && common.draftRef.rowIndex === rowIndex;
  const rowSearchMatches = common.searchOpen ? common.matchesForRow(common.path, rowIndex) : EMPTY_SEARCH_MATCHES;
  return (
    <RowItem
      key={rowIndex}
      row={row}
      rowIndex={rowIndex}
      path={common.path}
      theme={common.theme}
      sessionId={common.sessionId}
      urlCtx={common.urlCtx}
      diffRows={common.diffRows}
      commentable={common.commentable}
      commentsAllowed={common.commentsAllowed}
      headMatches={common.headMatches}
      hideComments={common.hideComments}
      byUnit={common.byUnit}
      suggestionsByUnit={common.suggestionsByUnit}
      canAcceptSuggestions={common.canAcceptSuggestions}
      commentTab={common.commentTab}
      commentsHeld={common.commentsHeld}
      questionsByUnit={common.questionsByUnit}
      commentModes={common.commentModes}
      threadFolds={common.threadFolds}
      setThreadFolded={common.setThreadFolded}
      forcedThreadId={common.forcedThreadId}
      openRef={isOpenRow ? common.openRef : null}
      isForcedOpen={isOpenRow && common.isForcedOpen}
      onToggleOpen={common.onToggleOpen}
      onCloseManual={common.onCloseManual}
      onOpenComment={common.onOpenComment}
      registerPopoverEl={common.registerPopoverEl}
      recomputeGridPadding={isOpenRow ? common.recomputeGridPadding : null}
      draftUnitRef={isDraftRow ? common.draftRef : null}
      draftText={isDraftRow ? common.draftText : null}
      declEntry={common.declByAnchorRow.get(rowIndex) ?? null}
      rangeLine={common.rangeLines.get(rowIndex) ?? null}
      headerEntry={common.headerAnchor?.rowIndex === rowIndex ? common.headerAnchor.decl : null}
      headerFoldable={common.headerFoldable}
      onToggleDeclViewed={common.onToggleDeclViewed}
      onToggleDeclFold={common.onToggleDeclFold}
      searchMatches={rowSearchMatches}
      unified={common.unified}
      showSigns={common.showSigns}
    />
  );
}

/**
 * M4 "Markdown" k3 (#37, docs/design.md §19 "レンダー差分"): the rendered
 * block-level split diff for one Markdown file, shown instead of
 * `SplitDiff` while the session-wide `rendered` toggle is on
 * (`FileDiffSection.tsx`).
 *
 * Comments (stage b): unlike the raw view, an existing thread never splices
 * a card into the flow (it would break a table/list's own layout and move
 * the scroll position in a long document — decision a2) — instead every
 * unit with threads gets a small mark in its own side's comment-mark lane
 * (stage c: one lane left of the base pane, one left of the head pane —
 * see `RenderedDiff.module.css`'s `.row`), clicking it
 * opens a popover floating just below that unit (`RowItem`'s own
 * `openRef`/`openBox`), and a NEW draft's editor opens the SAME way once
 * its own unit is resolved (`lib/renderedComments.ts`'s `placeRenderedDraft`).
 * `FileDiffSection.tsx`'s `CommentsTail` still renders whatever doesn't map
 * to a unit at all (a table delimiter row, a blank line between blocks) —
 * this component only ever places things it can resolve to a `Unit`.
 */
export function RenderedDiff({
  sessionId,
  path,
  enabled,
  isPullRequest,
  commentsHeld,
  questionsAllowed = false,
  sessionHeadSha,
  repo,
  baseSha,
  onToggleDeclViewed,
  onStickyUnitChange,
  headerHeight,
  scrollElRef,
}: Props) {
  const t = useT();
  const readOnly = useReadOnly();
  const theme = useTheme();
  // docs/design.md §20 "検索": this file's own share of the
  // app-wide search state — same "read the shared context, gate every
  // visual trace on `search.open`" convention raw's `SplitDiff.tsx` already
  // follows (see that component's own doc: a closed bar has no next/prev
  // trigger at all — Enter/Shift+Enter only exist inside the bar's own
  // input — so there's no closed-bar navigation left to draw for either).
  const search = useSearchContext();
  // `store.ts`'s `landedNonce` claim action — see
  // that field's own doc, and the row-anchor scroll effect below (this
  // component's counterpart of `SplitDiff.tsx`'s own `markLanded` use).
  const markLanded = useAppStore((s) => s.markLanded);
  // Store-backed (`store.ts`'s `renderedExpandedRows`, 2026-09-25 review,
  // #131), not component-local the way this used to be — same "search needs
  // to see this even for an unmounted file" reasoning as raw's own
  // `gapExpanded` (`SplitDiff.tsx`). Only SUBSCRIBED here — resolving it
  // against the current `renderedVersion` (2026-09-26 review, b3 rework v2)
  // needs `renderedRows`, defined further down, so that step happens there
  // instead; see `renderedVersion`'s own doc.
  const renderedExpandedRowsEntry = useAppStore((s) => s.renderedExpandedRows.get(path));
  const setRenderedExpandedRowsForPath = useAppStore((s) => s.setRenderedExpandedRows);
  const gridElRef = useRef<HTMLDivElement | null>(null);
  // M4 review fix B3: this component returns an early loading/error
  // placeholder (below) on its first render or two, before the real
  // `.grid` element (which owns `gridElRef`) ever mounts at all — a plain
  // ref alone can't tell the sticky-strip listener effect (which needs
  // `gridElRef.current` to attach a `ResizeObserver`) to try again once it
  // finally does, since a ref update alone triggers no re-render. This
  // state flips once the grid's own callback ref actually runs, giving
  // that effect something to depend on.
  const [gridMounted, setGridMounted] = useState(false);

  const query = useRenderedDiff(sessionId, path, enabled);
  // M4 #128, docs/design.md §19 "mermaid" d1: a mermaid block's own
  // per-line `units` (the server always sends one per raw text line, same
  // as any other code block) are collapsed into ONE — that collapse
  // happens in `api/queries.ts`'s `useRenderedDiff` itself (its own
  // `select`, over `lib/renderedComments.ts`'s `collapseMermaidRows`), not
  // here: `FileDiffSection.tsx` reads the SAME query, cache-only
  // (`useRenderedDiff(..., false)`), and needs to see the identical
  // collapsed shape this component does (`collapseMermaidRows`'s own doc
  // has the full story on why a per-component collapse can't be trusted to
  // agree). `query.data.rows` below is already collapsed by the time either
  // component sees it.
  const renderedRows = query.data?.rows ?? EMPTY_RENDERED_ROWS;
  // This file's own per-CONTENT signature of `renderedRows` — the version
  // tag `renderedExpandedRows`/`renderedOpenPopover` writes are stamped with
  // (2026-09-26 review, b3 rework v2, #131 — replaces an earlier attempt
  // that used `FileDiff.head_sha`: SESSION-wide, so it invalidated this
  // state on ANY push, even one that never touched this file, regressing the
  // pre-lift behavior of an unchanged file keeping its opened runs/popover
  // across a push — TanStack Query's structural sharing keeps ITS `rows`
  // reference, and so its local state, stable). `lib/rowsSignature.ts`'s
  // `renderedRowsSignature` is memoized per `rows` ARRAY identity and hashes
  // only the fields `collapseMermaidRows` never touches (a block's own
  // `type`/text-or-html/line range, plus the row's `status`/`added`/
  // `removed` — never `units`) — see that module's own doc — so this agrees
  // with a signature computed over the RAW `/diffs` response for the same
  // file (`lib/useSearch.ts`'s own `fileVersionByPath`) even though the two
  // are different arrays (this component's own SELECTED/collapsed
  // `renderedRows`, vs. `/diffs`' raw ones).
  const renderedVersion = renderedRowsSignature(renderedRows);
  const expandedRows = versionedExpandedRows(renderedExpandedRowsEntry, renderedVersion);
  const setExpandedRows = useCallback(
    (updater: (prev: Set<number>) => Set<number>) => setRenderedExpandedRowsForPath(path, renderedVersion, updater),
    [setRenderedExpandedRowsForPath, path, renderedVersion],
  );

  // Shares the cache with the raw view (`FileDiffBody`'s own `useFileDiff`,
  // and `FileDiffSection`'s read-only `fileDiffCache`) — `lib/comments.ts`'s
  // row-level primitives (`commentableRows`/`lineRowIndex`, via
  // `lib/renderedComments.ts`) are what this component reuses rather than
  // inventing its own notion of "commentable" (docs/design.md §19, decision
  // b2). Always `true` (not gated by `enabled` a second time): the rendered
  // fetch above already gates on it, and the raw diff is immutable/
  // `staleTime: Infinity` either way, so there's no extra cost to always
  // asking for it once this component is even mounted at all. `decls` (M4
  // "Markdown" k3 stage c) comes from this SAME query — the raw view's own
  // `commentDecls` (`FileDiffSection.tsx`) reads the exact
  // same `FileDiff.decls` field, so there's no separate fetch to add here.
  const diffQuery = useFileDiff(sessionId, path, true);
  // Issue #137: drops a pending expand this diff can never spend.
  useCancelUnservableDeclExpand(path, diffQuery, true);
  const diffRows = diffQuery.data?.rows ?? EMPTY_DIFF_ROWS;
  // Issue #109 a4: `HtmlBlockPane`'s own URL rewrite needs this per file,
  // not per row — built once here (not per `<RowItem>`) so its identity
  // stays stable across a re-render that touches neither `diffQuery.data`
  // nor any of the session-level props (`memo`'d `RowItem`s below rely on
  // that).
  //
  // Real-app bug fix (post-#109, rebase): `v` is `sessionHeadSha`
  // (`SessionInfo.head_sha`), NOT `diffQuery.data?.head_sha`. The earlier
  // version read `v` off THIS component's own `diffQuery` — but that
  // query, and this component itself, only exist once the file is
  // EXPANDED; nothing about "rendered mode is on" makes `diffQuery`
  // resolve any sooner than it otherwise would, and in the real app it
  // was observed to leave `v` `undefined` (and, with it, `vReady` false
  // under the design this replaced) indefinitely for a file opened
  // straight into rendered mode — every repo image sat with no `src` and
  // no placeholder, exactly the "nothing shows but the outside sentinel"
  // symptom (the outside sentinel doesn't need `v` at all). `sessionHeadSha`
  // is a required prop, present synchronously from this component's very
  // first render, so `v` is simply never "not yet known" — the whole
  // hold-off-until-ready mechanism (`vReady`/`isVReady`, review m2/m3)
  // this replaced is no longer needed: an image's `src` is fully resolved
  // on the FIRST render, so it's never loaded once and then again. `v`
  // still changes over this component's LIFETIME exactly when it should —
  // a Refresh that moves the session's head re-renders with a new
  // `sessionHeadSha`, the same "the content may have changed" reload
  // `ImageDiff.tsx`'s own `v` already does.
  const diffCommit = diffScopeOf(useDiffSource());
  const urlCtx: MarkdownFileUrlContext = useMemo(
    () => ({
      sessionId,
      commit: diffCommit,
      v: sessionHeadSha,
      isPullRequest,
      repo,
      baseSha,
      headSha: sessionHeadSha,
      brokenClassNames: { broken: mdStyles.broken, label: mdStyles.brokenLabel },
      origin: window.location.origin,
      t,
    }),
    [sessionId, diffCommit, isPullRequest, repo, baseSha, sessionHeadSha, t],
  );
  // A folded section's label is its heading line as written (`## Options`),
  // matching the raw view's folded rows and heading gaps (M4 "Markdown"
  // k3b). A section with no rows of its own falls back to `#`s from its
  // key's level plus its name.
  const sectionLabel = (decl: DeclEntry): string => {
    if (decl.kind !== 'section') return declLabel(decl, path);
    const first = decl.segments[0];
    const row = first ? diffRows[first.start] : undefined;
    const text = row ? (row.right?.text ?? row.left?.text) : undefined;
    if (text !== undefined) return text;
    const level = /^h(\d):/.exec(decl.key)?.[1];
    return level ? `${'#'.repeat(Number(level))} ${decl.name}` : declLabel(decl, path);
  };
  const commentable = useMemo(() => commentableRows(diffRows), [diffRows]);
  const decls = diffQuery.data?.decls ?? null;

  // Self-fetched, same "TanStack Query dedupes the identical key" reasoning
  // as `SplitDiff.tsx`'s own `useThreads` call.
  const threadsQuery = useThreads(sessionId, isPullRequest);
  const commentsOpen = isPullRequest && !commentsHeld && !threadsQuery.isError;
  // Issue #774: the "+" appears where either tab can be used; `commentsAllowed`
  // below (what the rows and the strip read) is that union.
  const commentsAllowed = commentsOpen || questionsAllowed;
  const commentModes = useMemo<CommentModes>(
    () => ({ comment: commentsOpen, question: questionsAllowed, held: isPullRequest && commentsHeld }),
    [commentsOpen, questionsAllowed, isPullRequest, commentsHeld],
  );
  const headMatches = threadsQuery.data ? threadsQuery.data.head_sha === sessionHeadSha : true;
  const fileThreads = useMemo(
    () => (threadsQuery.data ? lineThreadsOf(threadsQuery.data.threads).filter((t) => t.path === path) : EMPTY_THREADS),
    [threadsQuery.data, path],
  );

  const placed = useMemo(
    () => placeRenderedThreads(fileThreads, renderedRows, diffRows, headMatches),
    [fileThreads, renderedRows, diffRows, headMatches],
  );
  // Issue #229 (docs/design.md §2 "Unified 表示" "描画差分"): the one-column
  // layout draws a really-same `unchanged` pair's head block only (and a merged
  // table's unchanged rows once, d5), so a thread on its
  // base block's unit joins the head block's twin unit
  // (`lib/unified.ts`'s `unifyRenderedByUnit` — `lib/useSearch.ts` re-keys
  // the same way for its popover check). Every unit key below (marks, the
  // open popover, an edit/reply's forced popover) is in this space.
  const unified = useAppStore(selectShownDiffLayout) === 'unified';
  // Issue #489: read once here, passed to every `RowItem`.
  const showSigns = useAppStore((s) => s.showDiffSigns);
  const byUnit = useMemo(() => (unified ? unifyRenderedByUnit(placed.byUnit, renderedRows, diffRows) : placed.byUnit), [unified, placed.byUnit, renderedRows, diffRows]);

  // Issue #347 (docs/design.md §24 "画面"): Claude's suggestions, placed on the
  // same units as the threads (`placeRenderedSuggestions`) and re-keyed the
  // same way in Unified.
  const fileSuggestions = useFileSuggestions(sessionId, path);
  const suggestionsByUnit = useMemo(() => {
    const raw = placeRenderedSuggestions(fileSuggestions, renderedRows, diffRows);
    return unified ? unifyRenderedByUnit(raw, renderedRows, diffRows) : raw;
  }, [fileSuggestions, renderedRows, diffRows, unified]);

  // Issue #774: the current question threads, placed on the same units.
  const fileQuestions = useFileQuestions(sessionId, path);
  const questionsByUnit = useMemo(() => {
    const raw = placeRenderedQuestions(fileQuestions, renderedRows, diffRows);
    return unified ? unifyRenderedByUnit(raw, renderedRows, diffRows) : raw;
  }, [fileQuestions, renderedRows, diffRows, unified]);

  const hideComments = useAppStore((s) => s.hideComments);
  // Notes (§103) are the Develop changes' own: a note's draft is not drawn in Review, nor a comment's in the Develop changes.
  const notesCtx = useWorktreeNotes();
  const notesOn = notesCtx !== null;
  const noteShown = snapshotNoteRange(notesCtx?.range ?? 'branch');
  const commentDraft = useAppStore((s) => diffDraftOfKind(s.commentDraft, notesOn, noteShown, notesCtx?.unpushedGone ?? false));
  const openCommentDraft = useAppStore((s) => s.openCommentDraft);
  const threadFolds = useAppStore((s) => s.threadFolds);
  const setThreadFolded = useAppStore((s) => s.setThreadFolded);
  // M4 "Markdown" k3 stage c (#37, docs/design.md §19 "宣言"): the same
  // session-wide toggles `FileDiffSection.tsx`'s own `renderedRowFoldedOrHidden`
  // calls already gate on for draft/thread tail-placement (M4 review fix
  // B1) — read directly here too (rather than threaded through as props) so
  // this component's own visual fold/hide agrees with that placement
  // automatically, the same "reads the store itself" convention
  // `hideComments`/`commentDraft` above already use.
  const hideViewed = useAppStore((s) => s.hideViewed);
  const setHideViewed = useAppStore((s) => s.setHideViewed);
  const focusUnit = useAppStore((s) => s.focusUnit);
  // M4 review fix B2: this file's own current selection — only ever read
  // for the scroll-to-declaration effect below (`useSelectionFor` narrows
  // Zustand's own subscription to changes for THIS path alone, same as
  // `FileDiffSection.tsx`'s own use of it).
  const selection = useSelectionFor(path);

  // One layout for anchors, orphans, the header's anchor and every fold
  // range (`renderedDeclLayout`, docs/design.md §19 #1044) — the same
  // function `renderedRowFoldedOrHidden` and the search call.
  const declLayout = useMemo(
    () =>
      decls
        ? renderedDeclLayout(decls, diffRows, renderedRows)
        : { anchors: [] as DeclAnchor[], orphans: [] as DeclEntry[], headerAnchor: null, headerFoldable: false, ranges: [] as DeclRange[] },
    [decls, diffRows, renderedRows],
  );
  const declAnchors = declLayout.anchors;
  const ranges = declLayout.ranges;
  // M4 review fix E0: every `section` decl that got no row to anchor to at
  // all (empty `segments`, an unresolvable/wrong-target heading line, or a
  // same-row collision with an earlier decl — `declAnchorRows`'s own doc) —
  // rendered as trailing folded rows after the file's last row, mirroring
  // raw's own `emptySegmentUnits` (`SplitDiff.tsx`, docs/design.md §7).
  // `isHiddenByViewed` filtered here (not inside the pure helper) — same
  // "hidden while `hideViewed` is on and it's viewed-and-not-changed-since"
  // rule raw's own version applies before it ever builds a `FoldedRow` for
  // one.
  const emptySegmentDecls = useMemo(
    () => declLayout.orphans.filter((d) => !isHiddenByViewed(d, hideViewed)),
    [declLayout, hideViewed],
  );
  const rangeByRow = useMemo(() => {
    const arr: (DeclRange | undefined)[] = new Array(renderedRows.length);
    for (const r of ranges) for (let i = r.start; i < r.end; i++) arr[i] = r;
    return arr;
  }, [ranges, renderedRows.length]);
  const declByAnchorRow = useMemo(() => {
    const m = new Map<number, DeclEntry>();
    for (const a of declAnchors) m.set(a.rowIndex, a.decl);
    return m;
  }, [declAnchors]);
  // #650: the front matter's badge + checkbox row (skips rows a section
  // already anchors). With `declLayout.headerFoldable` (#1044) the same row
  // also holds its ▾; the fold range itself is in `ranges`.
  const headerAnchor = declLayout.headerAnchor;
  const declsByKey = useMemo(() => {
    const m = new Map<string, DeclEntry>();
    for (const d of decls ?? []) m.set(d.key, d);
    return m;
  }, [decls]);

  // The reader's own ▾/▸ on a `declFolded` row — same `lib/decls.ts`'s
  // `isFolded`/`FoldOverride` `SplitDiff.tsx` uses (see that module's own
  // doc for why it's paired with the server `collapsed` it was taken
  // against rather than a standing veto). Store-backed, not component-
  // local, so raw and rendered agree on it across the file header's
  // rendered/raw toggle — see `store.ts`'s own doc on `declFolds`.
  // `setDeclFolds` wraps the store action with `path` baked in, same as
  // `SplitDiff.tsx`'s own wrapper, so every call site below keeps the exact
  // `setDeclFolds((prev) => ...)` shape it had as local `useState` state.
  // The reset — unlike the popover state further below — is keyed on
  // `diffRows` (the shared `useFileDiff` fetch), not this component's own
  // `renderedRows`, so it clears in lockstep with `SplitDiff.tsx`'s own
  // reset regardless of which of the two is mounted when that fetch
  // actually changes; see the `clearedForDiffRowsRef` effect below.
  const declFolds = useAppStore((s) => s.declFolds.get(path) ?? EMPTY_DECL_FOLDS);
  const setDeclFoldsForPath = useAppStore((s) => s.setDeclFolds);
  const clearDeclFoldsForPath = useAppStore((s) => s.clearDeclFolds);
  const setDeclFolds = useCallback(
    (updater: (prev: Map<string, FoldOverride>) => Map<string, FoldOverride>) => setDeclFoldsForPath(path, updater),
    [setDeclFoldsForPath, path],
  );
  // Drops any override the server's OWN `collapsed` has since moved away
  // from (a later Viewed toggle — the checkbox here, `v`, or the sticky
  // strip's own checkbox — none of which go through this map at all). n2
  // review fix (2026-09-26, #131): a `useLayoutEffect`, not the render-time
  // "adjusted during render" idiom this used to share with `SplitDiff.tsx`'s
  // identical check — `setDeclFolds` writes to the STORE (read by other
  // components too, `SplitDiff.tsx`/`SearchProvider` included), which is only
  // safe to do mid-render for a component's own LOCAL state; a shared store
  // write mid-render risks React's "Cannot update a component while
  // rendering a different component". No mount-skip guard needed (unlike the
  // `prevDiffRows` effect just below) — this is inherently idempotent
  // (nothing stale, no write) and SHOULD also prune on a fresh mount if
  // `declFolds` already has a genuinely stale entry for this path from
  // before.
  useLayoutEffect(() => {
    if (!decls) return;
    let stale: string[] | null = null;
    for (const [key, override] of declFolds) {
      const entry = declsByKey.get(key);
      if (entry && entry.collapsed !== override.against) (stale ??= []).push(key);
    }
    if (stale) {
      setDeclFolds((prev) => {
        const next = new Map(prev);
        for (const key of stale) next.delete(key);
        return next;
      });
    }
  }, [decls, declFolds, declsByKey, setDeclFolds]);
  // `declFolds`'s own reset — see its doc above for why this is `diffRows`,
  // not `renderedRows`. Separate `clearedForDiffRowsRef` tracking from the
  // `clearedForRenderedRowsRef` one further below (which still drives the popover
  // reset): the two fetches don't necessarily change identity at the same
  // moment. Also a `useLayoutEffect` (n2 review fix, same reasoning as the
  // pruning effect just above) — `clearedForDiffRowsRef`-guarded, not a plain
  // dependency array, so a fresh MOUNT doesn't wipe out an override that
  // already legitimately existed for this path (returning from raw mode,
  // say) — see `SplitDiff.tsx`'s own identical `clearedForRowsRef` for the
  // same reasoning in full.
  const clearedForDiffRowsRef = useRef(diffRows);
  useLayoutEffect(() => {
    if (clearedForDiffRowsRef.current === diffRows) return;
    clearedForDiffRowsRef.current = diffRows;
    clearDeclFoldsForPath(path);
  }, [diffRows, path, clearDeclFoldsForPath]);

  // Issue #137 (docs/design.md §7 "ファイルの宣言の一括開閉" 開く): spends the
  // "expand changed declarations" intent a header press left while this
  // file's diff was not yet here (or the file was collapsed), AFTER the clear
  // above so the clear can't wipe what it writes. Runs on mount too, and
  // again when `decls` appears: this component can be mounted before the
  // diff arrives. Not while the diff is refetching: the cached rows are
  // about to be replaced, and the clear would then wipe what was just opened.
  // Layout effect, not render: it writes the store (see the clear above).
  const diffFetching = diffQuery.isFetching;
  useLayoutEffect(() => {
    if (!decls || diffFetching) return;
    const state = useAppStore.getState();
    if (!state.consumeDeclExpand(path)) return;
    state.setDeclFolds(path, (prev) => expandedFolds(prev, decls, state.hideViewed));
  }, [diffRows, decls, diffFetching, path]);
  const onToggleFold = useCallback(
    (entry: DeclEntry) => {
      setDeclFolds((prev) => {
        const next = new Map(prev);
        next.set(entry.key, { folded: !isFolded(entry, prev.get(entry.key)), against: entry.collapsed });
        return next;
      });
      focusUnit(path, entry.status !== 'unchanged' ? entry.key : null);
    },
    [focusUnit, path, setDeclFolds],
  );
  // #1044: a front matter folded while rows above its anchor row are open
  // collapses to a summary at ROW 0, which can lie above the viewport (a
  // section's range starts at its anchor row, so this never happens there).
  // Whatever caused the open -> folded change (▾, the checkbox's Viewed, the
  // strip, `v`, fold-all) goes through this one effect: when the summary is
  // above the sticky header, scroll back to it. Mount, unhiding, unfolding
  // and changes nobody asked for do not move anything: a push (`diffRows`
  // changed, which clears the folds) or a Split/Unified switch can fold the
  // header while the reader is further down.
  const foldableHeaderDecl = declLayout.headerFoldable ? ranges[0]!.decl : null;
  const foldableHeaderKey = foldableHeaderDecl?.key ?? null;
  const headerVisible = foldableHeaderDecl !== null && !isHiddenByViewed(foldableHeaderDecl, hideViewed);
  const headerIsFolded = foldableHeaderDecl !== null && isFolded(foldableHeaderDecl, declFolds.get(foldableHeaderDecl.key));
  const headerOpen = headerVisible && !headerIsFolded;
  const headerFolded = headerVisible && headerIsFolded;
  const wasHeaderOpenRef = useRef(headerOpen);
  const prevAlignInputsRef = useRef({ diffRows, unified });
  useLayoutEffect(() => {
    const was = wasHeaderOpenRef.current;
    const prev = prevAlignInputsRef.current;
    wasHeaderOpenRef.current = headerOpen;
    prevAlignInputsRef.current = { diffRows, unified };
    if (prev.diffRows !== diffRows || prev.unified !== unified) return;
    if (!was || !headerFolded || foldableHeaderKey === null) return;
    const id = declDomId(path, foldableHeaderKey);
    const scrollEl = scrollElRef.current;
    const el = document.getElementById(id);
    if (!scrollEl || !el) return;
    if (el.getBoundingClientRect().top >= scrollEl.getBoundingClientRect().top + headerHeight - 1) return;
    return alignUnderHeader(scrollElRef, () => document.getElementById(id), headerHeight);
  }, [headerOpen, headerFolded, foldableHeaderKey, path, scrollElRef, headerHeight, diffRows, unified]);

  const draftForFile = commentDraft?.subject === 'line' && commentDraft.path === path ? commentDraft : null;
  const isNewDraftForFile = draftForFile !== null && draftForFile.commentId === null && draftForFile.replyToThreadId === null;
  // Split out to primitives — `draftForFile` itself is a fresh object every
  // keystroke (its own `text` changing), which would otherwise force every
  // `useMemo` below to recompute (and hand DOWNSTREAM consumers — `RowItem`
  // via `memo` — a fresh, `!==`-different value) on every keystroke, for a
  // placement that only ever depends on `side`/`line`/`startLine`.
  const draftSide = isNewDraftForFile ? draftForFile?.side : undefined;
  const draftLine = isNewDraftForFile ? draftForFile?.line : undefined;
  // M4 review fix b2: threaded through the same way as `draftSide`/
  // `draftLine`, so the popover's own position label keeps a range a RAW
  // draft already had (`L5–7`), instead of collapsing it to just `L7`.
  const draftStartLine = isNewDraftForFile ? (draftForFile?.startLine ?? null) : undefined;

  // The NEW draft's own unit (decision b2: "draft placement works the same
  // way" as an existing thread's — via the SAME `placeRenderedDraft`
  // `FileDiffSection.tsx` calls, so the two can never disagree about an
  // orphaned/not-rendered draft).
  const draftPlacementResult = useMemo(
    () =>
      draftSide !== undefined && draftLine !== undefined
        ? placeRenderedDraft(draftSide, draftLine, renderedRows, diffRows, commentable)
        : null,
    [draftSide, draftLine, renderedRows, diffRows, commentable],
  );
  // M4 review fix B1: a resolved inline target whose own row is currently
  // folded/hidden (its own decl's Viewed/`h`) is treated as unresolved here
  // — same as if `placeRenderedDraft` had returned `'not_rendered'` — so
  // `forcedRef` (below) never gets stuck pointing at a unit `buildItems`
  // no longer renders a `RowItem` for at all. `FileDiffSection.tsx`'s own
  // `renderedDraftPlacement` makes the SAME check (against the SAME shared
  // `renderedRowFoldedOrHidden`), which is what pushes this draft into the
  // tail as `'folded'` instead — the two can't disagree.
  // Issue #229: in Unified, moved onto the unit that's actually drawn (the
  // same re-keying as `byUnit` above).
  const draftRefRaw =
    draftPlacementResult?.kind === 'inline' &&
    !renderedRowFoldedOrHidden(decls, diffRows, renderedRows, hideViewed, draftPlacementResult.ref.rowIndex, draftForFile?.releasedFromCard ? declFolds : undefined)
      ? unified
        ? unifiedRenderedUnitRef(draftPlacementResult.ref, renderedRows, diffRows)
        : draftPlacementResult.ref
      : null;
  const draftKey = draftRefRaw ? renderedUnitKey(draftRefRaw) : null;
  // Stabilized by KEY, not by the (freshly allocated every computation)
  // object itself — `useMemo` here returns the SAME reference across
  // renders as long as `draftKey` reads the same, which is what keeps
  // `forcedRef`/`openRef` below (and so `RowItem`'s own props)
  // referentially stable across a draft's keystrokes.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on `draftKey` alone; see the comment above.
  const draftRef = useMemo(() => draftRefRaw, [draftKey]);
  const draftText = useMemo(
    () => (draftSide !== undefined && draftLine !== undefined ? { side: draftSide, line: draftLine, startLine: draftStartLine ?? null } : null),
    [draftSide, draftLine, draftStartLine],
  );

  // The thread id an EDIT/REPLY draft targets, if any — same computation
  // `FileDiffSection.tsx`'s own `draftTargetThread` makes, kept local here
  // too since this component needs the THREAD ID (to force its unit's
  // popover open) independently of that component's own tail-fallback use.
  // Keyed on the two primitive draft fields that actually matter, not the
  // whole `draftForFile` object.
  const draftReplyToThreadId = draftForFile?.replyToThreadId ?? null;
  const draftCommentId = draftForFile?.commentId ?? null;
  const draftTargetThreadId = useMemo(() => {
    if (isNewDraftForFile || (draftReplyToThreadId === null && draftCommentId === null)) return null;
    if (draftReplyToThreadId !== null) return draftReplyToThreadId;
    return fileThreads.find((t) => t.comments.some((c) => c.id === draftCommentId))?.id ?? null;
  }, [isNewDraftForFile, draftReplyToThreadId, draftCommentId, fileThreads]);

  // Which unit (if any) `draftTargetThreadId` lives on, among the ones
  // placed inline — `null` when it's tail-placed instead (nothing for this
  // component to force open; `FileDiffSection.tsx`'s own `CommentsTail`
  // handles staying visible there via `forcedThreadId`). Stabilized by key,
  // same reasoning as `draftRef` above.
  let editRefRaw: RenderedUnitRef | null = null;
  if (draftTargetThreadId !== null) {
    for (const [key, threads] of byUnit) {
      if (threads.some((t) => t.id === draftTargetThreadId)) {
        // M4 review fix B1: same "row currently folded/hidden" check
        // `draftRefRaw` above makes — an EDIT/REPLY on a thread whose unit's
        // row just folded away (its own decl ticked Viewed, or `h`) must
        // stop forcing that unit's (now unrendered) popover open too.
        const ref = parseRenderedUnitKey(key);
        if (!renderedRowFoldedOrHidden(decls, diffRows, renderedRows, hideViewed, ref.rowIndex, draftForFile?.releasedFromCard ? declFolds : undefined)) {
          editRefRaw = ref;
        }
        break;
      }
    }
  }
  const editKey = editRefRaw ? renderedUnitKey(editRefRaw) : null;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on `editKey` alone; see `draftRef`'s own comment.
  const editRef = useMemo(() => editRefRaw, [editKey]);

  // A row that holds a thread (while not `hideComments`) or the current
  // draft's target must not fold into a run's summary (decision b3). The
  // draft's own row (`draftRef`/`editRef`) is pinned UNCONDITIONALLY —
  // regardless of `hideComments` — since an open editor must stay visible
  // no matter what (same rule `SplitDiff.tsx`'s own `commentPinnedRows`
  // follows for the raw view). Declared here — earlier than it's otherwise
  // needed (`buildItems`, at render time, further down) — because `items`
  // (below, `useMemo`d from this) is needed by both the render loop and
  // `lib/useSearch.ts`'s own `computeRenderedDisplayedRows` (independently,
  // for a file that may not even be mounted here — see that module's own
  // doc), which is what decides whether a `'renderedRow'` search anchor's
  // row is inside a collapsed run at all — a search landing never expands
  // one anymore (2026-09-25 review, #131: docs/design.md §20 "検索" "範囲"
  // skips it instead), so this component's own row-anchor landing effect no
  // longer needs `items` for that purpose, only for its unrelated pinning
  // math just below.
  const pinnedRowIndices = useMemo(() => {
    const set = new Set<number>();
    if (!hideComments) {
      for (const key of byUnit.keys()) set.add(parseRenderedUnitKey(key).rowIndex);
      for (const key of suggestionsByUnit.keys()) set.add(parseRenderedUnitKey(key).rowIndex);
      for (const key of questionsByUnit.keys()) set.add(parseRenderedUnitKey(key).rowIndex);
    }
    if (draftRef) set.add(draftRef.rowIndex);
    if (editRef) set.add(editRef.rowIndex);
    // M4 "Markdown" k3 stage c: a CHANGED decl's own anchor row must never
    // fold into an ordinary unchanged-run summary either — same
    // `status !== 'unchanged'` rule `SplitDiff.tsx`'s own `pinnedRows`
    // applies (docs/design.md §6, "unchanged の宣言は hunk gap に乗せる":
    // only an UNCHANGED section is deliberately left OUT of this, so a run
    // of several untouched sections still merges into one gap instead of
    // fragmenting into one per heading). A row already inside a FOLDED/
    // HIDDEN decl range doesn't need this (buildItems jumps over the whole
    // range before ever consulting `pinned`), so pinning an anchor that
    // happens to also be folded/hidden is harmless, not contradictory.
    for (const a of declAnchors) {
      if (a.decl.status !== 'unchanged') set.add(a.rowIndex);
    }
    return set;
  }, [byUnit, suggestionsByUnit, questionsByUnit, hideComments, editRef, draftRef, declAnchors]);

  // The FULL `RenderedDisplayItem[]` `buildRenderedDisplayItems`
  // (`lib/renderedComments.ts`) produces — computed here (via `useMemo`,
  // ahead of every hook below and every early loading/error return further
  // down) rather than inline in the render body, so BOTH the render loop
  // (below) and the row-anchor search-landing effect (further down) can use
  // the SAME array to find whether a target row is currently hiding inside
  // a collapsed `'run'` — a landing effect can't call a plain function
  // defined after an early return (hooks must run unconditionally, every
  // render), and duplicating `buildRenderedDisplayItems`' own run-boundary
  // logic in a second, independent function risked the two silently
  // drifting apart. `lib/useSearch.ts` calls the SAME function again,
  // independently, to decide navigability for a file that isn't even
  // mounted here at all — see that module's own doc.
  const items = useMemo(
    () => buildRenderedDisplayItems(renderedRows, pinnedRowIndices, rangeByRow, declFolds, hideViewed),
    [renderedRows, pinnedRowIndices, rangeByRow, declFolds, hideViewed],
  );

  // Issue #651 (docs/design.md §19 「範囲線」): each visible row's slice of
  // its section's range line; a collapsed run inside the section draws a
  // flat slice too, and one hiding the start / end closes the line (#1134).
  const rangeLines = useMemo(() => computeRenderedRangeLines(items, ranges, expandedRows, readOnly), [items, ranges, expandedRows, readOnly]);

  // Forced open (decision b4 "Popover": "does not close on outside click
  // while the current draft targets a thread or unit in it") — an EDIT/
  // REPLY's own thread takes precedence (there both a `draftRef` and an
  // `editRef` could theoretically resolve, but `isNewDraftForFile` already
  // makes them mutually exclusive: `draftRef` is only ever computed for a
  // NEW draft, `editRef` only for an EDIT/REPLY one). Automatically stable
  // across keystrokes too: both operands already are.
  const forcedRef = editRef ?? draftRef;

  // Store-backed (`store.ts`'s `renderedOpenPopover`, 2026-09-25 review,
  // #131), not component-local the way this used to be — a rendered-mode
  // comment only shows inside this popover (docs/design.md §20 "検索" "範囲"
  // "s6"), so `lib/useSearch.ts` needs to see whether it's open even for a
  // file that isn't mounted here at all right now. Held as the unit's own
  // string KEY (`lib/renderedComments.ts`'s `renderedUnitKey`), not the
  // `RenderedUnitRef` object itself — a plain string is what the store can
  // hold without importing that type, and every comparison below already
  // went through `renderedUnitKey` anyway; `manualOpenRef` is derived back
  // from it for the rest of this component, which otherwise works with refs
  // throughout. Does NOT cover a FORCED popover (`forcedRef`, below) — same
  // "a reader can't be typing in that editor and driving search at once"
  // narrow gap `renderedOpenPopover`'s own doc explains.
  //
  // Version-tagged against `renderedVersion` (the SAME per-content signature
  // `expandedRows` above resolves against), not cleared on a `renderedRows`
  // identity change (2026-09-26 review, b3 rework v2 — `renderedVersion`'s
  // own doc, and `store.ts`'s `gapExpanded`'s, have the full reasoning): a
  // MANUAL popover pointing at a `RenderedUnitRef` from before a refresh
  // could otherwise name a unit that means something completely different
  // (or no longer exists) — `versionedOpenPopoverKey` simply treats a
  // stamped-with-a-different-version entry as unset, whether that's because
  // THIS component's own `renderedRows` moved on or because a push happened
  // while the file was unmounted.
  const manualOpenEntry = useAppStore((s) => s.renderedOpenPopover.get(path));
  const manualOpenKey = versionedOpenPopoverKey(manualOpenEntry, renderedVersion);
  const setRenderedOpenPopoverForPath = useAppStore((s) => s.setRenderedOpenPopover);
  const manualOpenRef = useMemo(() => (manualOpenKey ? parseRenderedUnitKey(manualOpenKey) : null), [manualOpenKey]);
  const setManualOpenRef = useCallback(
    (next: RenderedUnitRef | null) => setRenderedOpenPopoverForPath(path, renderedVersion, next ? renderedUnitKey(next) : null),
    [setRenderedOpenPopoverForPath, path, renderedVersion],
  );
  const openRef = forcedRef ?? manualOpenRef;
  const isForcedOpen = forcedRef !== null;

  // Returns focus to the mark that opened a MANUAL popover once it closes
  // via × or Escape (not an outside click — the reader clicked somewhere
  // else on purpose, so focus should follow THAT, not jump back). Written
  // directly by a mark's own click (`onToggleOpen` below) — unconditionally,
  // even when that click is the one CLOSING its own popover (re-clicking
  // the open mark): the value is simply never read again until the next
  // genuine open, since closing leaves nothing for × /Escape to act on.
  // Irrelevant for a FORCED popover (never opened by clicking a mark in
  // the first place — `onToggleOpen` itself no-ops while `forcedRef` is
  // set, so this is simply never written in that case). Also cleared by the
  // `hideComments` effect just below (the only remaining render-time reset
  // for this popover — the ROW-staleness reset a `renderedRows`-identity
  // effect used to do here is gone, superseded by the version tag above).
  const openerElRef = useRef<HTMLButtonElement | null>(null);

  // M4 review fix b3: a MANUAL popover ignores `hideComments` otherwise —
  // its own mark disappears (measure()'s own `!hideComments || forced`
  // check) while the popover itself stayed open. Also a `useLayoutEffect`
  // now (n2 review fix, same store-write reasoning as above) — no mount-skip
  // guard needed here: closing an ALREADY-open popover the instant
  // `hideComments` is (or already was) on, on mount included, is exactly the
  // right thing to do (a popover has no mark to reopen from while comments
  // are hidden either way).
  useLayoutEffect(() => {
    if (hideComments && manualOpenRef !== null) {
      setManualOpenRef(null);
      openerElRef.current = null;
    }
  }, [hideComments, manualOpenRef, setManualOpenRef]);

  // Issue #347: a manual popover left with nothing in it closes — Deny on the
  // last suggestion of a unit (or, alike, deleting its last thread) would
  // otherwise leave an empty popover behind. "Nothing" = no thread, no
  // suggestion (`hideComments` already closes it above) and no draft; a
  // draft or an edit/reply makes the popover forced, which this leaves alone.
  const manualOpenKeyNow = manualOpenRef ? renderedUnitKey(manualOpenRef) : null;
  const manualHasContent =
    manualOpenKeyNow !== null &&
    ((byUnit.get(manualOpenKeyNow)?.length ?? 0) > 0 ||
      (suggestionsByUnit.get(manualOpenKeyNow)?.length ?? 0) > 0 ||
      (questionsByUnit.get(manualOpenKeyNow)?.length ?? 0) > 0);
  const suggestionMutating = useSuggestionsMutating(sessionId);
  const closeEmptyPopover = shouldCloseEmptyPopover({
    manualOpen: manualOpenKeyNow !== null,
    forced: forcedRef !== null,
    hasContent: manualHasContent,
    suggestionMutating,
  });
  useLayoutEffect(() => {
    if (closeEmptyPopover) {
      setManualOpenRef(null);
      openerElRef.current = null;
    }
  }, [closeEmptyPopover, setManualOpenRef]);

  const onToggleOpen = useCallback(
    (ref: RenderedUnitRef, triggerEl: HTMLButtonElement) => {
      if (forcedRef) return; // A forced popover can't be replaced by a manual one — see this component's own doc.
      openerElRef.current = triggerEl;
      setManualOpenRef(manualOpenRef && renderedUnitKey(manualOpenRef) === renderedUnitKey(ref) ? null : ref);
    },
    [forcedRef, manualOpenRef, setManualOpenRef],
  );
  const closeManual = useCallback(
    (returnFocus: boolean) => {
      if (forcedRef) return;
      setManualOpenRef(null);
      if (returnFocus) openerElRef.current?.focus();
      openerElRef.current = null;
    },
    [forcedRef, setManualOpenRef],
  );
  const onCloseManual = useCallback(() => closeManual(true), [closeManual]);
  const onOpenComment = useCallback(
    (side: DiffSide, line: number) => openCommentDraft(path, side, line, { mode: commentsOpen ? 'comment' : 'question' }),
    [openCommentDraft, path, commentsOpen],
  );

  // M4 review fix n7: the popover-vs-grid measurement, extracted into its
  // own hook — see that hook's own doc. `popoverElRef` is reused below for
  // outside-click detection (the SAME element this hook already tracks).
  const { registerPopoverEl, registerGridEl, popoverElRef, extraGridBottomPadding, recomputeGridPadding } =
    useRenderedPopoverGridPadding();

  // Closes a MANUAL (not forced) popover on Escape or an outside click —
  // decision b4: "Closed by an × button, Escape, or clicking outside."
  useEffect(() => {
    if (manualOpenRef === null || forcedRef !== null) return;
    function onPointerDown(e: MouseEvent) {
      const target = pressOrigin(e.target) as HTMLElement; // an attachment counts as its owner (§48)
      // A mousedown that lands on a MARK is left alone — that mark's own
      // `onClick` (fired right after, on the same click) is what should
      // decide the new state (open a different one, or close this one by
      // re-clicking it); closing it here first just means the click
      // immediately after reopens the very popover the reader was trying
      // to close.
      if (target.closest('[data-rendered-mark]')) return;
      if (isPressOnLayerAbove(target, popoverElRef.current)) return; // a dialog above takes this press (§48)
      if (popoverElRef.current && !popoverElRef.current.contains(target)) closeManual(false); // No focus return for an outside click.
    }
    function onKeyDown(e: KeyboardEvent) {
      // A dialog-level Escape handler elsewhere in the app
      // (`HelpOverlay`/`ReviewDialog`) runs in the CAPTURE phase and calls
      // `stopImmediatePropagation`, which already keeps this (bubble-
      // phase) listener from ever seeing that keypress while such a
      // dialog is open — this `defaultPrevented` check is a second,
      // explicit guard for the same intent.
      if (e.defaultPrevented || e.key !== 'Escape') return;
      closeManual(true);
    }
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [manualOpenRef, forcedRef, closeManual, popoverElRef]);

  // M4 "Markdown" k3 stage c (#37, docs/design.md §19 "宣言"): the sticky
  // "current declaration" strip (`FileHeader`, one level up). M4 review fix
  // B3: mirrors raw's OWN algorithm (`SplitDiff.tsx`) rather than the
  // simpler-but-wrong "last anchor row above the header" this used to be —
  // the FIRST row genuinely visible below the sticky chrome (+ a
  // `STICKY_SLIVER_PX` sliver, same reasoning as raw's own), unless that
  // row's own decl's anchor row is ALSO still on screen (below the header) (would
  // just duplicate what's already visible), or the first such row is itself
  // a `declFolded`/gap row (its own label already IS the information the
  // strip would repeat). Unlike `SplitDiff.tsx` (whose virtualizer only
  // keeps a WINDOW of rows in the DOM, so it answers this from virtual item
  // indices), this component keeps every row in the DOM at all times — the
  // rendered-mode-appropriate equivalent is a direct `getBoundingClientRect`
  // walk over `[data-row-kind]` (`RowItem`'s own root, and the synthetic
  // `declFolded`/gap rows' own — `RenderedDiff`'s render), in DOM order,
  // rather than reaching for anything virtualizer-shaped.
  const lastStickyKeyRef = useRef<string | null | undefined>(undefined); // M4 review fix B4: see below.
  // `measureRef`-style indirection (same trick `RowItem`'s own `measureRef`
  // uses): the scroll/resize LISTENERS attach once (their own effect,
  // below) and always call the LATEST closure here — recreated every
  // render, so `rangeByRow`/`ranges`/`onToggleFold` etc. are never
  // stale the way capturing them directly in a dependency-array-gated
  // effect (the pre-B3 version) would be after e.g. a local ▾/▸ fold
  // changes `rangeByRow` without necessarily re-running THAT effect.
  const stickyRecomputeRef = useRef<() => void>(() => {});
  useEffect(() => {
    stickyRecomputeRef.current = () => {
      if (ranges.length === 0) {
        if (lastStickyKeyRef.current !== null) {
          lastStickyKeyRef.current = null;
          onStickyUnitChange(null);
        }
        return;
      }
      const scrollEl = scrollElRef.current;
      const gridEl = gridElRef.current;
      if (!scrollEl || !gridEl) return;
      const headerBottom = scrollEl.getBoundingClientRect().top + headerHeight + STICKY_SLIVER_PX;
      // The decision itself is `lib/renderedStrip.ts`'s `stickyStripKey`
      // (the strip's rule: docs/design.md §7 "sticky 帯", and rendered's
      // own algorithm: §19 "ヘッダーの「現在の宣言」帯"; the rendered
      // landings reuse the very same test against the post-landing
      // position: §20 "着地").
      const key = stickyStripKey(readStripRows(gridEl), stripLookupOf(gridEl, rangeByRow), headerBottom);
      if (lastStickyKeyRef.current === key) return;
      lastStickyKeyRef.current = key;
      onStickyUnitChange(key === null ? null : { key, toggleFold: onToggleFold });
    };
  });
  useEffect(() => {
    const scrollEl = scrollElRef.current;
    const gridEl = gridElRef.current;
    if (!scrollEl || !gridEl) return;
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        stickyRecomputeRef.current();
      });
    };
    schedule();
    scrollEl.addEventListener('scroll', schedule, { passive: true });
    // M4 review fix B3: a `ResizeObserver` on the grid too, not just
    // scroll — a local ▾/▸ fold, `h`, expanding an unchanged run, or Shiki/
    // web-font loading all change the grid's own layout (which row ends up
    // "first below the chrome") without the reader scrolling at all.
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(schedule);
      observer.observe(gridEl);
    }
    return () => {
      scrollEl.removeEventListener('scroll', schedule);
      observer?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
    // M4 review fix B3: `gridMounted` — not just `scrollElRef` — since this
    // component's OWN `.grid` element (holding `gridElRef`) doesn't exist
    // yet on the loading/error-placeholder render(s) every mount starts
    // with; without it, this effect ran once against a still-null
    // `gridElRef.current` and never got another chance to attach once the
    // real grid showed up.
  }, [scrollElRef, gridMounted]);
  // docs/design.md §11 "着地の補正": scrolls to the
  // declaration `selection` points at within THIS file — the rendered-mode
  // counterpart of `SplitDiff.tsx`'s own scroll-to-declaration effect, much
  // simplified: every decl-anchor/`declFolded`/E0-trailer row already
  // carries a stable `declDomId(path, key)` DOM id (`RowItem`'s own root,
  // and the synthetic rows' own — `RenderedDiff`'s render), so this only
  // ever needs raw's OWN `segments: []` branch (a plain `scrollIntoView` +
  // header-clearance nudge, then `alignUnderHeader` to correct for a
  // reflow settling late — Shiki tokenizing, web fonts) rather than
  // anything virtualizer-index-based. Also adds a `selection.anchor`
  // branch below (docs/design.md §20 "検索" "着地") — the one thing M4
  // "Markdown" k3 never offered before search landings existed: rendered
  // Markdown still has no Ctrl+Shift+click/peek of its own at all, so a
  // `'renderedRow'` anchor (only ever produced by a search landing) is the
  // only kind this branch ever needs to handle.
  useLayoutEffect(() => {
    if (selection.path !== path || (selection.decl === null && selection.anchor === null) || !selection.scroll) return;
    // `store.ts`'s `landedNonce`, read
    // IMPERATIVELY (`useAppStore.getState()`, never a reactive
    // `useAppStore(s => s.landedNonce)` subscription) — see that field's
    // own doc for why: this used to be a component-local `useRef`, which
    // reset to `null` on every mount and so re-scrolled for a nonce that
    // had ALREADY landed (via `SplitDiff.tsx`, before a raw→rendered
    // toggle, e.g.) the instant this component remounted for no new
    // selection at all.
    if (useAppStore.getState().landedNonce === selection.nonce) return;
    const entry = selection.decl !== null ? declsByKey.get(selection.decl) : undefined;
    // §11 "ジャンプ先が畳まれていたら展開する": an explicit jump (`[`/`]`,
    // `n`/`p` with `unfold`) landing on a folded declaration unfolds it
    // first, via the SAME local override a ▾ click applies — checks
    // `isFolded` again (not just `selection.unfold`) to avoid looping: this
    // branch's own `setDeclFolds` call changes `declFolds`'s identity (a
    // dependency of this whole effect), which re-runs it, and this run must
    // be a no-op (`isFolded` now reads `false`) rather than setting an
    // equivalent-but-freshly-allocated override forever. A search landing
    // (`SearchBar.tsx`'s `landOn`) also names the row's own covering section
    // as `selection.decl`, but never reaches this branch at all since a
    // 2026-09-25 review (#131): it always passes `unfold: false` now
    // (docs/design.md §20 "検索" "範囲" — a folded section is never a search
    // target to begin with).
    if (entry && selection.unfold && isFolded(entry, declFolds.get(entry.key))) {
      setDeclFolds((prev) => {
        const next = new Map(prev);
        next.set(entry.key, { folded: false, against: entry.collapsed });
        return next;
      });
      return;
    }

    // docs/design.md §20 "検索" 段階 2a "b4": a search landing on a specific
    // INLINE comment thread (`SearchBar.tsx`'s `landOn` builds a
    // `{kind: 'thread', threadId, commentId}` anchor — the ONLY producer of
    // this anchor kind) whose popover lives in THIS view — resolved fresh
    // from this render's own `placed.byUnit` (never a row/unit recorded at
    // search time, so it can't disagree with where the mark/popover actually
    // renders). A thread NOT placed inline here at all (tail-placed, or
    // `useThreads` hasn't loaded yet) falls through to nothing —
    // `FileDiffSection.tsx`'s own tail-landing effect (or a later run of
    // THIS effect, once threads load) is what finishes it, never the plain
    // declaration-first-line landing further down.
    //
    // No run/popover/card opening here (2026-09-25 review, #131 — this used
    // to expand the run, force the popover open, and unfold the card, each
    // re-running once its own state change landed): docs/design.md §20
    // "検索" "範囲" now skips a comment behind any of those
    // (`lib/useSearch.ts`'s own `filterNavigable`) rather than opening them,
    // so a `'thread'` anchor is only ever built for a comment whose popover
    // is ALREADY open (`store.ts`'s `renderedOpenPopover`) and card already
    // unfolded (`threadFolds`). m3 review fix (2026-09-26): does NOT wait
    // for `[data-comment-id]` to already exist before calling `markLanded` —
    // right after a REMOUNT (raw↔rendered toggle, or scrolling back into
    // view) the popover's own box (`openBox`) hasn't measured yet on this
    // exact commit even though `openRef` already matches, so the element can
    // still be one render behind on this very first pass. `markLanded` claims
    // the nonce unconditionally (same as the row-anchor branches below, and
    // as this branch itself did before a prior refactor added the guard this
    // removes) and `alignUnderHeader`'s own getter is re-invoked every frame
    // for up to its watch window, which is what actually waits out that one
    // extra pass — without this, a landing that missed the first frame would
    // never retry at all (nothing left in this effect's deps would change).
    if (selection.anchor?.kind === 'thread') {
      const ref = unitRefOfInlineThread(byUnit, selection.anchor.threadId);
      if (!ref) return;
      const scrollEl = scrollElRef.current;
      if (!scrollEl) return;
      const gridEl = gridElRef.current;
      if (!gridEl) return;
      // Whether the strip lands over the thread is decided from where the
      // thread's element sits (the popover is absolute inside its row, so
      // lining it up with the header can push the heading row off the top)
      // — docs/design.md §20 "着地" (Issue #605); see `landingClearanceOf`.
      const clearance = landingClearanceOf(
        gridEl,
        scrollEl,
        rangeByRow,
        ranges.length > 0,
        headerHeight,
      );
      const commentId = selection.anchor.commentId;
      markLanded(selection.nonce);
      return alignUnderHeader(
        scrollElRef,
        () => findCommentEl(gridElRef.current, commentId),
        clearance,
      );
    }

    // docs/design.md §20 "検索" "着地": a search landing on
    // a specific RENDERED row — `SearchBar.tsx`'s `landOn` builds a
    // `{kind: 'renderedRow', rowIndex, side, start}` `ScrollAnchor`
    // (`lib/history.ts`'s own doc on why this is a SEPARATE kind from raw's
    // `'row'`/`'peek'`, never the same one reinterpreted): `rowIndex` is a
    // `RenderedDiffResponse.rows` index, and `side`/`start` name the exact
    // match this landing is FOR directly (no re-deriving "the
    // current match" from search state here at all). Explicitly `=== 'renderedRow'`
    // (not "anything that isn't `'row'`") — a raw `'row'`/`'peek'` anchor
    // left over from BEFORE a rendered→raw→rendered round trip, or simply a
    // stale one, is deliberately ignored here (falls through to the plain
    // declaration-first-line landing below) rather than misread against
    // this view's own `RenderedRow[]`.
    //
    // No run-opening here (2026-09-25 review, #131 — this used to expand a
    // collapsed run around `rowIndex` when `selection.unfold` was set): a
    // `'renderedRow'` anchor is ONLY ever produced by a search landing
    // (`SearchBar.tsx`'s `landOn`, always `unfold: false` now), and
    // `lib/useSearch.ts`'s own `filterNavigable` already keeps a match inside
    // a collapsed run from ever becoming "current" to begin with — so this
    // row is always already displayed by the time this runs.
    if (selection.anchor?.kind === 'renderedRow') {
      const { rowIndex, side: matchSide, start: matchStart } = selection.anchor;
      if (rowIndex < 0 || rowIndex >= renderedRows.length) return; // Stale (the diff changed since) — nothing to land on.
      const gridEl = gridElRef.current;
      const scrollEl = scrollElRef.current;
      if (!gridEl || !scrollEl) return;
      const row = renderedRows[rowIndex];
      // docs/design.md §20 "着地" (Issue #605): rendered rows vary in height,
      // so whether `FileHeader`'s sticky strip would cover the landed match
      // can't be read off row numbers the way raw's `'row'` landing does —
      // `landingClearanceOf` runs the strip's own test against the
      // post-landing position instead (a mid-section match leaves its
      // heading off-screen and the strip shows; a heading's own match, a row
      // with no range, or a row above its range's anchor row doesn't).
      const clearance = landingClearanceOf(
        gridEl,
        scrollEl,
        rangeByRow,
        ranges.length > 0,
        headerHeight,
      );
      markLanded(selection.nonce);
      return alignUnderHeader(
        scrollElRef,
        () =>
          (row ? renderedMatchLandingTarget(gridEl, rowIndex, row, matchSide, matchStart, theme) : null) ??
          gridEl.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"]`),
        clearance,
      );
    }

    // docs/design.md §24 "ジャンプはカードが見える状態で着地する" (#800, #810):
    // `useJumpToRow` (Suggestions / Questions / Checks の annotation) names the
    // line it jumps to on the raw `'row'` anchor (`line`); the unit covering it
    // is resolved HERE, against this view's own (mermaid-collapsed) rows —
    // through `unifiedRenderedUnitRef` in Unified, so the key matches the one
    // `byUnit` / the marks use — and opened as a manual popover when it has
    // a thread, suggestion or Question (an empty unit, or a draft / edit
    // forcing another unit open, lands without opening). A line in no unit (a
    // table delimiter row, a fence, a blank line between blocks) lands on the
    // nearest rendered row (`nearestRenderedRow`) without opening anything —
    // never on the declaration below, even when one covers it. A row inside a
    // collapsed run of unchanged rows opens the run first (an `unfold` jump,
    // like a folded declaration above); without `unfold` the run stays shut
    // and the landing targets its summary, which carries only the first
    // row's `data-row-index`. The popover opens only for an explicit jump
    // (`selection.flash`): `setView`'s restore after a Commits round trip
    // brings the selection back with its anchor (`flash: false`) and must
    // not reopen a popover the reader closed. A search landing
    // (`'renderedRow'` / `'thread'`) never gets here and opens nothing, and
    // the anchor is not a history entry's (`selectDecl`, not `jumpTo`), so
    // `[` / `]` never reopen it. The section the landing row sits in
    // (`rangeByRow[landRow]`) is NOT necessarily `selection.decl` (that one is
    // decided from the raw row), so it is opened here too (#815): an `unfold`
    // jump clears `h` when it hides that section (only for an explicit jump,
    // `selection.flash`: `setView`'s restore keeps `unfold` but must not undo an
    // `h` the reader set since), then unfolds it with the same override as
    // above when it is also folded (two re-runs), then lands (found or not —
    // `[data-row-index]` isn't mounted while the section is folded or
    // hidden). A section still hidden (a restore) is not unfolded either, so
    // no `{folded: false}` waits behind `h`. Without `unfold` a folded
    // section stays shut and the landing targets its summary row, and a
    // hidden one lands on nothing, as before.
    if (selection.anchor?.kind === 'row' && selection.anchor.line !== undefined && selection.anchor.side !== undefined && selection.anchor.side !== 'both') {
      if (renderedRows.length === 0) return; // Not loaded yet — a later run lands.
      const found = findRenderedUnit(renderedRows, selection.anchor.side, selection.anchor.line);
      const landRow = found?.rowIndex ?? nearestRenderedRow(renderedRows, selection.anchor.side, selection.anchor.line);
      const gridEl = gridElRef.current;
      const scrollEl = scrollElRef.current;
      if (landRow === null || !gridEl || !scrollEl) return; // `landRow` is null only for empty rows (returned above); the grid isn't mounted yet — a later run lands.
      const range = rangeByRow[landRow];
      if (range && selection.unfold && selection.flash && isHiddenByViewed(range.decl, hideViewed)) {
        setHideViewed(false); // `hideViewed` changes, which re-runs this effect.
        return;
      }
      const rangeFolded = range !== undefined && isFolded(range.decl, declFolds.get(range.decl.key));
      if (range && rangeFolded && selection.unfold && !isHiddenByViewed(range.decl, hideViewed)) {
        setDeclFolds((prev) => {
          const next = new Map(prev);
          next.set(range.decl.key, { folded: false, against: range.decl.collapsed });
          return next;
        });
        return; // `isFolded` reads false on the re-run, so this does not loop.
      }
      const clearance = landingClearanceOf(
        gridEl,
        scrollEl,
        rangeByRow,
        ranges.length > 0,
        headerHeight,
      );
      if (range && rangeFolded && !isHiddenByViewed(range.decl, hideViewed)) {
        // Still shut: only the section's summary row is mounted.
        const summaryId = declDomId(path, range.decl.key);
        markLanded(selection.nonce);
        return alignUnderHeader(scrollElRef, () => document.getElementById(summaryId), clearance);
      }
      const run = items.find(
        (it): it is Extract<typeof it, { type: 'run' }> =>
          it.type === 'run' && landRow >= it.key && landRow < it.key + it.rows.length,
      );
      const folded = run !== undefined && !isRunExpanded(run, expandedRows);
      if (folded && selection.unfold) {
        setExpandedRows((prev) => {
          const next = new Set(prev);
          for (let j = 0; j < run.rows.length; j++) next.add(run.key + j);
          return next;
        });
        return; // The expansion changes `expandedRows`, which re-runs this effect.
      }
      if (folded) {
        // Still shut: only the summary (the run's first row index) is mounted.
        markLanded(selection.nonce);
        return alignUnderHeader(scrollElRef, () => gridEl.querySelector<HTMLElement>(`[data-row-index="${run.key}"]`), clearance);
      }
      if (!found) {
        markLanded(selection.nonce);
        return alignUnderHeader(scrollElRef, () => gridEl.querySelector<HTMLElement>(`[data-row-index="${landRow}"]`), clearance);
      }
      const ref = unified ? unifiedRenderedUnitRef(found, renderedRows, diffRows) : found;
      const key = renderedUnitKey(ref);
      const hasContent =
        (byUnit.get(key)?.length ?? 0) > 0 ||
        (suggestionsByUnit.get(key)?.length ?? 0) > 0 ||
        (questionsByUnit.get(key)?.length ?? 0) > 0;
      if (selection.flash && hasContent && !hideComments && forcedRef === null) setManualOpenRef(ref);
      const row = renderedRows[ref.rowIndex];
      markLanded(selection.nonce);
      return alignUnderHeader(scrollElRef, () => renderedUnitLandingTarget(gridEl, row, ref), clearance);
    }

    if (selection.decl === null) return; // No anchor either (guarded at the top) — nothing left to do.
    const targetId = declDomId(path, selection.decl);
    const el = document.getElementById(targetId);
    const scrollEl = scrollElRef.current;
    if (!el || !scrollEl) return; // Not mounted yet (a stale key) — nothing to land on.
    el.scrollIntoView({ block: 'start' });
    scrollEl.scrollTop -= headerHeight;
    markLanded(selection.nonce);
    // The strip covers a target inside a range whose anchor row is above it
    // (a front matter that can't fold sits inside a section's range): same
    // clearance as the row landings. A folded row or an anchor row gets
    // plain `headerHeight`.
    const gridEl = gridElRef.current;
    const clearance = gridEl ? landingClearanceOf(gridEl, scrollEl, rangeByRow, ranges.length > 0, headerHeight) : headerHeight;
    return alignUnderHeader(scrollElRef, () => document.getElementById(targetId), clearance);
  }, [
    selection,
    path,
    headerHeight,
    scrollElRef,
    declFolds,
    setDeclFolds,
    hideViewed,
    setHideViewed,
    declsByKey,
    ranges,
    rangeByRow,
    renderedRows,
    theme,
    markLanded,
    // 段階 2a "b4": the 'thread' anchor branch's own inline-placement lookup.
    byUnit,
    // #800: the row anchor's reveal branch.
    items,
    expandedRows,
    setExpandedRows,
    suggestionsByUnit,
    questionsByUnit,
    diffRows,
    unified,
    hideComments,
    forcedRef,
    setManualOpenRef,
  ]);
  // Clears the strip when this component unmounts outright (the reader
  // switched back to raw mode, or the raw store's `expanded` — see
  // `FileDiffSection.tsx`'s own reset effect for the collapse case, which
  // this one doesn't cover: that effect is keyed on `expanded` alone, not
  // on the rendered/raw toggle). `onStickyUnitChange` is `setSticky`
  // itself one level up — a `useState` setter, stable by React's own
  // guarantee — so this intentionally never re-runs mid-life.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount-only; see the comment above.
  useEffect(() => () => onStickyUnitChange(null), []);
  // m3 review fix (2026-09-26, #131): clears this path's own MANUAL popover
  // from the store on unmount (raw↔rendered toggle, or scrolling far enough
  // that a parent stops mounting this file at all) — a manually opened
  // popover is exactly as ephemeral as `SplitDiff.tsx`'s own `peeks`, and
  // docs/design.md §20 "検索" "s6" already treats "not currently displayed"
  // as "not mounted" for search purposes; leaving a stale `renderedOpenPopover`
  // entry behind would otherwise reopen the SAME popover the instant this
  // file remounts (the reader never asked for that again). This is purely a
  // UX choice, not a correctness one, unlike before the b3 rework (2026-09-26
  // review): a push resolving the stale unit key onto a completely different
  // unit, or a stale-across-`hideComments` popover, are both now caught by
  // the version tag above regardless of mount state — see `manualOpenKey`'s
  // own doc. `setRenderedOpenPopoverForPath` is a store action, stable by
  // zustand's own guarantee, and `path` is this component's own prop for as
  // long as it's mounted — so, like the sticky-strip cleanup just above, this
  // intentionally never re-runs mid-life, only on genuine unmount (the
  // version passed doesn't matter for a `null` key — closing always wins).
  // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount-only; see the comment above.
  useEffect(() => () => setRenderedOpenPopoverForPath(path, null, null), []);

  if (query.isLoading || diffQuery.isLoading) {
    // Same `key` as FileDiffSection's placeholders, for the same reason (a failure must not reuse this div).
    return (
      <div key="estimated-height-placeholder" className={styles.status} {...{ [ESTIMATED_HEIGHT_ATTR]: '' }}>
        {t('diff.file.loadingDiff')}
      </div>
    );
  }
  if (query.isError) {
    return <div className={styles.status}>{query.error.message}</div>;
  }
  // M4 review fix b4: without this, a failed raw-diff fetch left `diffRows`
  // silently falling back to `EMPTY_DIFF_ROWS` — the rendered blocks still
  // drew fine, but every "+"/hover-comment feature went quietly dead (no
  // line is ever commentable against an empty diff), with nothing on
  // screen to say why. `FileDiffSection.tsx`'s own fallback comment relies
  // on this status line actually existing.
  if (diffQuery.isError) {
    return <div className={styles.status}>{diffQuery.error.message}</div>;
  }
  if (!query.data) {
    return null;
  }

  const common: RowCommon = {
    path,
    theme,
    sessionId,
    urlCtx,
    diffRows,
    commentable,
    commentsAllowed,
    headMatches,
    hideComments,
    byUnit,
    suggestionsByUnit,
    canAcceptSuggestions: isPullRequest,
    commentTab: isPullRequest && threadsQuery.data !== undefined,
    commentsHeld,
    questionsByUnit,
    commentModes,
    threadFolds,
    setThreadFolded,
    forcedThreadId: draftTargetThreadId,
    openRef,
    isForcedOpen,
    onToggleOpen,
    onCloseManual,
    onOpenComment,
    registerPopoverEl,
    recomputeGridPadding,
    draftRef,
    draftText,
    declByAnchorRow,
    rangeLines,
    headerAnchor,
    headerFoldable: declLayout.headerFoldable,
    onToggleDeclViewed,
    onToggleDeclFold: onToggleFold,
    searchOpen: search.open,
    matchesForRow: search.matchesForRow,
    unified,
    showSigns,
  };

  // M4 review fix n8: a FLAT list, each row keyed by its own ABSOLUTE row
  // index (never a per-run-relative one like `${runStart}-${j}`) — a run
  // that later SPLITS (a row in the middle gets pinned by a new thread)
  // used to change every row AFTER the split point's key, since each one's
  // `j` shifted; React then saw a "new" element at the old key and
  // remounted it (losing `RowItem`'s own measured state, re-triggering its
  // `ResizeObserver` setup) even though that row never actually moved.
  // Issue #229 (Unified): the folded-section / unchanged-run / trailer rows
  // below use the one-column grid too (`.rowUnified`: their label spans
  // just the one pane column).
  const rowClass = unified ? `${styles.row} ${styles.rowUnified}` : styles.row;
  const rendered: React.ReactNode[] = [];
  for (const item of items) {
    if (item.type === 'row') {
      rendered.push(renderRow(item.row, item.key, common));
    } else if (item.type === 'declFolded') {
      // M4 "Markdown" k3 stage c: a viewed `section` (or ranged preamble) decl's own one-line
      // summary — spans the two panes + head's own mark lane
      // (`grid-column: 2 / 5`, `.fold`'s own CSS), same placement the mock
      // uses (docs/design.md §19 "宣言"). The base mark lane and status
      // lane stay their own (mostly empty, except the status lane's own
      // badge+checkbox) cells either side of it, so this row still lines
      // up with every other. Stage c review (#37): its own ▸ sits at the
      // exact same box (`DECL_CHEVRON_TOP_PX`/`declChevronLeft`) the
      // heading row's own ▾ used — folding/unfolding a section just swaps
      // ONE row for the other at that same document position, so the SAME
      // `Chevron`, at the SAME box, reads as rotating in place rather than
      // jumping. The label text matches the unchanged-blocks gap row's own
      // 11px/muted size (`.fold`'s own CSS), not a bold heading — this is
      // a folded PREVIEW, not a section title.
      const declFoldedMatchCount = search.open ? search.countInRowRange(path, item.key, item.key + item.hiddenCount) : 0;
      rendered.push(
        <div
          key={`decl-${item.key}`}
          id={declDomId(path, item.decl.key)}
          className={rowClass}
          // M4 review fix B3: tells the sticky-strip computation this is a
          // FOLDED row, not an ordinary one — the strip stays hidden while
          // one of these is the first thing below the chrome, same as raw
          // (its own label already says what the strip would).
          data-row-kind="folded"
        >
          <div className={styles.markLaneLeft} />
          <button type="button" className={styles.fold} onClick={() => onToggleFold(item.decl)}>
            <span
              className={styles.declChevronStatic}
              style={{ top: DECL_CHEVRON_TOP_PX, left: declChevronLeft(commentsAllowed) }}
              aria-hidden
            >
              <Chevron open={false} size={DECL_CHEVRON_ICON_SIZE_PX} />
            </span>
            <span style={{ marginLeft: declChevronLeft(commentsAllowed) + DECL_CHEVRON_SIZE_PX + DECL_CHEVRON_GAP_PX }}>
              {sectionLabel(item.decl)} · {t('diff.rendered.blocks', { n: item.hiddenCount })}
              {/* docs/design.md §20 "検索": matches hidden
               * inside this folded section — `search.open` is already baked
               * into `matchCount` itself (0 while closed), so no extra gate
               * here, same convention raw's own `GapRow`/`FoldedRow` use. */}
              {declFoldedMatchCount > 0 && <span className={styles.searchMatchBadge}>{t('common.matches', { n: declFoldedMatchCount })}</span>}
            </span>
          </button>
          <div className={styles.statusLane}>
            {/* M4 review fix B8: a single-line row (this one always is —
             * its own text never wraps to a second line) centers with plain
             * CSS flex alignment (`.statusIconsFold`), not the
             * `firstLineRect`-measured `top` the multi-line-capable
             * `RowItem` rows need — this row is never measured by
             * `RowItem`'s own `measure()` at all (it isn't one), so there's
             * no `statusTop` here to use even if it wanted to. */}
            <div className={styles.statusIconsFold}>
              <RenderedDeclControls decl={item.decl} onToggleViewed={onToggleDeclViewed} />
            </div>
          </div>
        </div>,
      );
    } else if (isRunExpanded(item, expandedRows)) {
      item.rows.forEach((row, j) => rendered.push(renderRow(row, item.key + j, common)));
    } else {
      const runMatchCount = search.open ? search.countInRowRange(path, item.key, item.key + item.rows.length) : 0;
      rendered.push(
        <div
          key={item.key}
          className={rowClass}
          data-row-kind="gap"
          // docs/design.md §20 "検索": the run's own FIRST row —
          // lets `SearchBar.tsx`'s origin measurement (`measureOrigin`)
          // place the screen's top row here when it's a collapsed run's
          // summary that's actually at the fold, same as an ordinary
          // mounted row's `data-row-index` (`RowItem`'s own).
          data-row-index={item.key}
        >
          <div className={styles.markLaneLeft} />
          <button
            type="button"
            className={styles.gapButton}
            onClick={() =>
              setExpandedRows((prev) => {
                const next = new Set(prev);
                for (let j = 0; j < item.rows.length; j++) next.add(item.key + j);
                return next;
              })
            }
          >
            {/* Same box/`Chevron` as the folded-section row's own ▸
             * (`.declChevronStatic`, `DECL_CHEVRON_TOP_PX`/`declChevronLeft`)
             * — not a text "▸" glyph, so both kinds of collapsed row's
             * triangles land at the same x/y (#37 follow-up: "one vertical
             * line"). Always closed — a run has no summary once expanded
             * (it just renders its own rows, above), so there's no open
             * state to show here. */}
            <span
              className={styles.declChevronStatic}
              style={{ top: DECL_CHEVRON_TOP_PX, left: declChevronLeft(commentsAllowed) }}
              aria-hidden
            >
              <Chevron open={false} size={DECL_CHEVRON_ICON_SIZE_PX} />
            </span>
            <span style={{ marginLeft: declChevronLeft(commentsAllowed) + DECL_CHEVRON_SIZE_PX + DECL_CHEVRON_GAP_PX }}>
              {t('diff.rendered.unchangedBlocks', { n: item.rows.length })}
              {runMatchCount > 0 && <span className={styles.searchMatchBadge}>{t('common.matches', { n: runMatchCount })}</span>}
            </span>
          </button>
          <div className={styles.statusLane}>
            {/* #1134: the section continues past this run, so the line runs
             * through its row unbroken. */}
            {common.rangeLines.get(item.key) && <span aria-hidden className={styles.rangeLine} />}
          </div>
        </div>,
      );
    }
  }

  // M4 review fix E0: `emptySegmentDecls` (this file's own decls that got no
  // rendered row at all — see that field's own doc) as trailing folded rows
  // after the file's last row, same placement/idea as raw's own
  // `SplitDiff.tsx` — `docs/design.md §7`'s "`segments: []` の単位はファイル
  // 末尾に出す" now applies in rendered mode too. Never expandable (there
  // are no rows to reveal, same as raw's own `hiddenLines={undefined}`
  // case) — no chevron at all (never expandable), just the same left
  // indent (`declChevronLeft` + the chevron box/gap) an ordinary folded
  // row's label sits at, so its text still lines up under one.
  for (const decl of emptySegmentDecls) {
    rendered.push(
      <div key={`empty-${decl.key}`} id={declDomId(path, decl.key)} className={rowClass} data-row-kind="folded">
        <div className={styles.markLaneLeft} />
        <div className={styles.fold}>
          <span style={{ marginLeft: declChevronLeft(commentsAllowed) + DECL_CHEVRON_SIZE_PX + DECL_CHEVRON_GAP_PX }}>
            {sectionLabel(decl)}
          </span>
        </div>
        <div className={styles.statusLane}>
          <div className={styles.statusIconsFold}>
            <RenderedDeclControls decl={decl} onToggleViewed={onToggleDeclViewed} />
          </div>
        </div>
      </div>,
    );
  }

  return (
    <div
      className={styles.grid}
      data-rendered-grid=""
      ref={(el) => {
        registerGridEl(el);
        gridElRef.current = el;
        if (el) setGridMounted(true); // M4 review fix B3 — see `gridMounted`'s own doc.
      }}
      style={
        {
          // Issue #972: Split only — `.rowUnified` has no center line and keeps its own columns.
          ...(unified ? null : { '--rendered-row-columns': renderedRowColumns() }),
          ...(extraGridBottomPadding ? { paddingBottom: extraGridBottomPadding } : null),
        } as React.CSSProperties
      }
    >
      {rendered}
    </div>
  );
}
