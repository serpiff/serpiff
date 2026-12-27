// M3 stage 3, 2026-09-19 revision: a peek panel — a definition's
// declaration, expanded inline right after the row that Ctrl/Cmd+clicked it
// into view. See docs/design.md §10 "ピーク" (入れ子は「連鎖」、上限は
// 「窓」) and SplitDiff.tsx's own `{ type: 'peek' }` display item /
// `PeekChain` (lib/peekChain.ts), which this renders. `PeekPanel` holds
// no nesting state of its own any more — it's a pure function of the
// chain plus its own absolute `depth`, reporting opens/closes back up to
// `SplitDiff` via `onOpenNested`/`onCloseAt`. `PeekStack` (below) is the
// entry point `SplitDiff` actually mounts: it renders either a lone
// `PeekPanel` (chain fits within the window) or bands + a framing
// `.stack` around the first visible card (chain longer than the window —
// see `lib/peekChain.ts`'s `firstVisible`/`PEEK_WINDOW`).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import { pickerTitle } from '../../lib/definitionCandidates';
import { beginIdentifierClick, endIdentifierClick, showClickReason } from '../../lib/identifierClick';
import { useIsMounted } from '../../lib/useIsMounted';
import type { IdentifierClickArgs } from '../../lib/identifierClick';
import type { PeekAlignSide } from '../../lib/peekAlign';
import { isLatestDefinitionClick, pendingPreparingExpired } from '../../lib/lspStartingText';
import type { Preparing } from '../../lib/lspStartingText';
import { currentT, useT } from '../../i18n';
import { hoverReason, statusReason } from '../../lib/lspUnavailableText';
import { implementationProbeStep, onImplementationsMark, shouldProbeImplementation } from '../../lib/interfaceClick';
import { definitionStep, isClickedWord, outsideRepoToast } from '../../lib/peekOutcome';
import type { LspTargetKind } from '../../lib/peekOutcome';
import { useFlashPhase } from '../../lib/useFlash';
import { useCardCallMarksData, useCardCallMarksReader, useDefinition, useHover, useLspScope, useSetFileState, useTokenKind, isSettledIdentifier } from '../../api/queries';
import type { CallMark, CharRange, DeclRef, DiffRow, DiffSide } from '../../api/types';
import { callDotsForLine, callMarksByLine as callMarksByLineOf } from '../../lib/callMarks';
import { liveDeclState, peekLabel } from '../../lib/decls';
import { fullFileOpenOf, resolveJumpClick } from '../../lib/fullFile';
import { indexTokensByLineNumber, reconstructSide } from '../../lib/diffText';
import { getPeekTokenLines, putPeekTokenLines } from '../../lib/peekTokenCache';
import type { PeekTokenLines } from '../../lib/peekTokenCache';
import type { ShikiLine } from '../../lib/diffText';
import type { Theme } from '../../lib/highlighter';
import { tokenizeLines } from '../../lib/highlighter';
import { rowColumns, unifiedRowColumns } from '../../lib/diffColumns';
import { splitSign } from '../../lib/diffSigns';
import type { UnifiedSide } from '../../lib/hunks';
import { indentDiff } from '../../lib/indentSpan';
import { langByExtension } from '../../lib/langByExtension';
import { isImplementationModifier, isPeekModifier, isUsagesModifier } from '../../lib/platform';
import { clickSlopPx, isTapPeek } from '../../lib/tapPeek';
import type { PeekChain, PeekLink } from '../../lib/peekChain';
import { firstVisible, hueOf, linkIdentity, peekCardId, peekHeaderLine } from '../../lib/peekChain';
import { rawRowsSignature } from '../../lib/rowsSignature';
import { PEEK_EXPAND_STEP, peekBodyLineDrawn, peekBodyWindowOf } from '../../lib/peekBody';
import { cardHeadMatches, placeCardComments } from '../../lib/peekComments';
import type { CommentModes } from '../../lib/questions';
import { useBodyRows, useCardCommentRules, openCardLineComment } from './cardData';
import { lineRowIndex, lineThreadsOf } from '../../lib/comments';
import type { CommentableSides } from '../../lib/comments';
import type { CardLineComments, PeekCommentsContext } from '../../lib/peekComments';
import { useFileQuestions } from '../../lib/useFileQuestions';
import { refLineHit, refMatchesForLine, withRefMatches } from '../../lib/refMarks';
import { currentInPeekLine, parseCurrentInRow, type LineSearchMatches, type PeekSearchMatch } from '../../lib/search';
import { unifiedMatchShown, unifiedRangeCell, unifyRowLines } from '../../lib/unified';
import { dragLineFor, dragOutcome, dragRowIndices, peekRowIndexAtPoint, selectionEndRow, selectionRowIndices } from '../../lib/rangeDrag';
import type { DragLine } from '../../lib/rangeDrag';
import { useRangeGestures } from '../../lib/useRangeGestures';
import { identifierUnderPoint, useHoverIdentifier } from '../../lib/useHoverIdentifier';
import { useJumpTo } from '../../lib/useJumpTo';
import { useLspGate } from '../../lib/useLspGate';
import { useCan } from '../../lib/useCan';
import { useAppStore, selectIsNarrow, selectIsNarrowTouch, selectShownDiffLayout, cardDraftOf, lineDraftOf, sameCardRef } from '../../store';
import type { PeekCardRef } from '../../store';
import { useSearchContext } from '../Search/searchContextValue';
import { FilesIcon } from '../Icons/FilesIcon';
import { PlusIcon } from '../Icons/PlusIcon';
import { JumpIcon } from '../Icons/JumpIcon';
import { DeclControls } from './DeclControls';
import { DefinitionPicker } from '../DefinitionPicker/DefinitionPicker';
import { HoverReasonTooltip, HoverTooltip } from './HoverTooltip';
import { SignCell } from './SignCell';
import { CardLineCommentsView } from './CardLineComments';
import { dragLineClass, lineNumberProps } from './rangeCells';
import { TokenizedText, UnifiedLineCells } from './SplitDiff';
import { usePendingMarkMatches } from '../../lib/usePendingMark';
import { rowClassName, unifiedRowClassName } from './rowStyle';
import { rowInlineDiff } from '../../lib/rowInlineDiff';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import styles from './PeekPanel.module.css';
import splitStyles from './SplitDiff.module.css';

/** Shared by every `PeekLine` with nothing to highlight — the overwhelming
 * majority whenever the search bar is closed — same "reuse one empty
 * constant" trick `SplitDiff.tsx`'s own `EMPTY_SEARCH_MATCHES` uses. */
const EMPTY_PEEK_SEARCH_MATCHES: PeekSearchMatch[] = [];

/** The class for a line's landing film (see `PeekLine`'s `flash`). */
function flashClass(flash: 'on' | 'out' | undefined): string {
  return flash === 'on' ? ` ${splitStyles.rowFlash}` : flash === 'out' ? ` ${splitStyles.rowFlashOut}` : '';
}

interface PeekPanelProps {
  sessionId: number;
  /** The whole chain this panel belongs to — this panel renders
   * `chain[depth]` and, if `chain[depth + 1]` names one of its own body
   * rows as `fromLocalIndex`, mounts that as a nested `PeekPanel` right
   * after it. */
  chain: PeekChain;
  /** This panel's ABSOLUTE depth (its index into `chain`) — not a
   * 0-based "how deep am I nested" the way the pre-2026-09-19 design used;
   * a panel mounted directly by `PeekStack` inside a `.stack` (i.e. NOT at
   * the DOM root) can have `depth > 0` with no `PeekPanel` parent of its
   * own in the tree at all — see `PeekStack`'s own doc. */
  depth: number;
  theme: Theme;
  /** A Ctrl/Cmd+click inside this panel's body resolved to a new nested
   * declaration — bubbled up to `SplitDiff`'s own chain state rather than
   * kept locally (`lib/peekChain.ts`'s `openAt`, applied at `depth`, this
   * panel's own absolute depth). */
  onOpenNested: (depth: number, localIndex: number, decl: DeclRef) => void;
  /** This panel's own × (called with THIS panel's `depth`), or a
   * Ctrl+click toggling its nested child closed (called with
   * `depth + 1`) — either way `lib/peekChain.ts`'s `closeAt`, applied by
   * `SplitDiff`. Both are genuine, direct clicks, so `SplitDiff` also
   * keeps the line that opened the closed level in place, or aligns it
   * under the header when it is off screen (docs/design.md §10 「閉じたら、画面外の行をヘッダの直下に合わせる」; `onCloseAt`'s own
   * doc, SplitDiff.tsx) — unlike `applyCloseAt` below. */
  onCloseAt: (depth: number, side?: PeekAlignSide) => void;
  /** Issue #152: a window band of the card at `depth` was clicked — widen that card's window by
   * `amount` lines (`Infinity`: the rest of that side). `SplitDiff` applies `expandBodyWindowAt`. */
  onExpandWindow: (depth: number, side: 'above' | 'below', amount: number) => void;
  /** Issue #152: the body of the card at `depth` was re-read (refetch-reset) — drop its widened
   * window and include range, which index the old body. */
  onBodyChanged: (depth: number) => void;
  /** #101: the SAME `closeAt` application as `onCloseAt`, but WITHOUT
   * aligning a row under the header (`SplitDiff.tsx`'s own `applyCloseAt`)
   * — for the refetch-reset effect below, which calls this on a childless
   * card whenever this panel's own file re-reads, whether or not that
   * actually closes anything (most of the time it doesn't: `onCloseAt`'s
   * own `closed.length === chain.length` bail-out just no-ops). That's not
   * a reader-initiated close at all, so there's no row worth aligning,
   * and aligning anyway would just start a watch for nothing. */
  applyCloseAt: (depth: number) => void;
  /** M3 段階 4 (docs/design.md §11, "戻り先は行"): the HOST file's own path
   * — `SplitDiff`'s own `path`, NOT `chain[depth].decl.path` (the PEEKED
   * declaration, which may be an entirely different file) — and the row
   * this whole chain was opened from in that host diff, plus whichever
   * declaration owns that row there (`null` if none, or the file isn't
   * Go). Used to build the `origin` for a jump made from the "Go" button
   * or an in-body Ctrl+Shift+click, at ANY depth: the `{ type: 'peek' }`
   * display item these three describe exists only once, at the chain's
   * root, never per nested depth — so every `PeekPanel` in a chain
   * receives the exact same three values, unchanged as `depth` increases
   * (see `PeekStack`'s own doc for where they come from). */
  hostPath: string;
  originRow: number;
  originDeclKey: string | null;
  /** #101 (docs/design.md §10, "Viewed のチェックで閉じないときは起点行の位置を保つ"): called at
   * the START of ANY depth's own Viewed checkbox toggle (either direction —
   * tick or untick), BEFORE the `setFileState` mutation it triggers.
   * Starts `SplitDiff`'s own self-contained anchor watch (`beginTickAnchorWatch`)
   * right then, while the DOM still reflects the OLD layout, so it can put
   * the chain's own root row back exactly where it was once the toggle's
   * side effects (folding/re-expanding the peeked declaration in ITS OWN
   * file, and — via `PeekChainWatcher`, for a tick that cascades — closing
   * this card's chain) have all landed. Same three-values-unchanged-at-
   * every-depth threading as `hostPath`/`originRow`/`originDeclKey`:
   * whichever depth's own checkbox the reader actually clicks, it's always
   * THIS chain's root row that needs protecting. */
  onBeforeViewedToggle: () => void;
  /** What a card needs to draw the comments of its lines (docs/design.md §10 "カードの行へのコメント"); `null` /
   * omitted in Commits and Develop's Changes, where a card shows none. Passed unchanged to every card of the chain. */
  comments?: PeekCommentsContext | null;
  /** M3 段階 4 (docs/design.md §11, "着地点を光らせる"): an
   * anchor of kind `'peek'` landed on THIS chain (`SplitDiff.tsx`'s own
   * `flashPeekTarget`, matched by root row) — briefly tints `.header` with
   * the same film `SplitDiff.module.css`'s `.rowFlash` uses for a row
   * landing. `undefined` otherwise, including for every NESTED `PeekPanel`
   * this component renders itself below (only the chain's first-visible
   * card — what `PeekStack` mounts directly — is the thing a `'peek'`
   * anchor actually points at). `'on'`/`'out'` mirror `Row`'s own prop —
   * see `.headerFlash`/`.headerFlashOut` (PeekPanel.module.css) for why two
   * classes. */
  flash?: 'on' | 'out';
}

/** Shared by every `usePeekBodyTokens` call that has no tokens (yet). */
const EMPTY_PEEK_TOKENS: { left: Map<number, ShikiLine>; right: Map<number, ShikiLine> } = {
  left: new Map(),
  right: new Map(),
};

/** Tokenizes a peek's body rows — the same `reconstructSide` + `indexTokensByLineNumber` pipeline as
 * `SplitDiff.tsx`'s own `useDiffTokens`. Never returns another body's tokens (an instance is reused for
 * another declaration when the card window shifts, and other text wraps differently, so lines would move,
 * #1686): a body in `lib/peekTokenCache.ts` is colored at once, any other is plain until its own result
 * arrives. Works uniformly for a real diff slice (both sides populated) and a synthetic source slice
 * (`left` always `null`). */
function usePeekBodyTokens(
  rows: DiffRow[] | null,
  path: string,
  theme: Theme,
): { left: Map<number, ShikiLine>; right: Map<number, ShikiLine> } {
  const body = useMemo(() => {
    if (!rows || rows.length === 0) return null;
    const base = reconstructSide(rows, 'left');
    const head = reconstructSide(rows, 'right');
    return { base, head, key: JSON.stringify([path, theme, base.text, head.text]) };
  }, [rows, path, theme]);
  const key = body?.key;
  // Held per key, so an eviction cannot take the colors from a card on screen.
  const cached = useMemo(() => (key === undefined ? undefined : getPeekTokenLines(key)), [key]);
  const [result, setResult] = useState<{ key: string; lines: PeekTokenLines } | null>(null);

  useEffect(() => {
    if (!body || cached) return;
    let cancelled = false;
    const abort = new AbortController();
    const lang = langByExtension(path);
    // An empty side (a source slice's `left`) is done, not a failure.
    const tokenize = (text: string) => (text === '' ? Promise.resolve([]) : tokenizeLines(text, lang, theme, abort.signal));
    // Asks the cache again: another card may have filled it since this one first rendered, and these
    // rows may have been rebuilt before this card's own request finished.
    const load = async (): Promise<PeekTokenLines> => {
      const hit = getPeekTokenLines(body.key);
      if (hit) return hit;
      const [left, right] = await Promise.all([tokenize(body.base.text), tokenize(body.head.text)]);
      const lines = { left: left ?? [], right: right ?? [] };
      if (!cancelled && left && right) putPeekTokenLines(body.key, lines);
      return lines;
    };
    void load().then((lines) => {
      if (!cancelled) setResult({ key: body.key, lines });
    });
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [body, cached, path, theme]);

  const lines = cached ?? (result && result.key === key ? result.lines : undefined);
  return useMemo(
    () =>
      body && lines
        ? { left: indexTokensByLineNumber(body.base.lineNumbers, lines.left), right: indexTokensByLineNumber(body.head.lineNumbers, lines.right) }
        : EMPTY_PEEK_TOKENS,
    [body, lines],
  );
}

/** The comment "+" of a card line: the diff's own button (`SplitDiff.module.css`'s `.plus`, shown on hover by the line's CSS). */
function CardPlus({
  side,
  line,
  rowIndex,
  onOpen,
  onPlusPointerDown,
  kept = false,
}: {
  side: DiffSide;
  line: number;
  rowIndex: number;
  onOpen: (side: DiffSide, line: number) => void;
  /** A press starts the range drag (`useRangeGestures`, the diff's own). */
  onPlusPointerDown?: (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => void;
  /** Shown without a hover (the pressed line of a drag, the end of a selection): the diff's `.plusDragEnd`. */
  kept?: boolean;
}) {
  const t = useT();
  const text = t('diff.addComment');
  return (
    <button
      type="button"
      className={`${splitStyles.plus}${kept ? ` ${splitStyles.plusDragEnd}` : ''}`}
      onPointerDown={(e) => onPlusPointerDown?.(e, side, rowIndex)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(side, line);
      }}
      title={text}
      aria-label={text}
    >
      <PlusIcon />
    </button>
  );
}

/** What a card line needs of the range gestures (`useRangeGestures`), the same wiring the diff's rows have
 * (docs/design.md §10 "範囲と Suggest change"). */
interface CardRangeProps {
  /** The side whose number cells are tinted (`.numRange`) and whether this line is in the range. */
  rangeSide?: DiffSide;
  inRange?: boolean;
  /** The side whose "+" stays shown on this line without a hover. */
  keptPlusSide?: DiffSide;
  dragLine?: DragLine;
  onPlusPointerDown?: (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => void;
  onNumPointerDown?: (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => void;
}

/**
 * A single line of a peek's body — deliberately NOT the full `Row`
 * component from SplitDiff.tsx (no fold toggle, no anchor controls, and
 * none of `decls.ts`'s unit bookkeeping): the diff coloring, the line
 * numbers, the "+" and range selection of the line numbers (shared with
 * the diff through `useRangeGestures`), and hover/Ctrl+click identifier
 * support so nesting works.
 */
function PeekLine({
  row,
  localIndex,
  leftTokens,
  rightTokens,
  columns,
  signs,
  showWhitespace,
  onIdentifierHover,
  onIdentifierLeave,
  onIdentifierClick,
  searchMatches = EMPTY_PEEK_SEARCH_MATCHES,
  flash,
  refMarks,
  callMarks,
  markPath,
  markCardKey,
  commentSides,
  onOpenComment,
  rangeSide,
  inRange = false,
  keptPlusSide,
  dragLine,
  onPlusPointerDown,
  onNumPointerDown,
}: CardRangeProps & {
  row: DiffRow;
  /** The sides of this line that take a comment (the file-wide `commentableRows`) and what the "+" does; omitted: no "+"
   * (docs/design.md §10 "カードの行へのコメント"). */
  commentSides?: CommentableSides;
  onOpenComment?: (side: DiffSide, line: number) => void;
  /** The card's file and key: where a click's pending mark sits (`lib/usePendingMark.ts`). */
  markPath: string;
  markCardKey: string;
  /** The call marks of this line's head side (docs/design.md §10 「カードの中の呼び出しの印」, §72). */
  callMarks?: readonly CallMark[];
  /** The call / use sites the card was opened for (`PeekLink.marks`): their line gets the
   * `.rowRef` film and their identifier ranges the `.refMark` (docs/design.md §10). */
  refMarks?: CharRange[];
  /** This line's own index into the card's body rows (`fromLocalIndex`
   * space) — 段階 2b: the DOM hook (`data-peek-line-row`) a search landing
   * (`SplitDiff.tsx`'s own `'peekLine'` anchor) finds this exact line by. */
  localIndex: number;
  leftTokens: ShikiLine | undefined;
  rightTokens: ShikiLine | undefined;
  columns: string;
  /** Issue #489: draw the sign cells (the `showDiffSigns` setting). */
  signs: boolean;
  /** Issue #201: the `showWhitespace` setting (whitespace glyphs). */
  showWhitespace: boolean;
  onIdentifierHover?: (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => void;
  /** The pointer left the right-hand text cell — same reasoning and same
   * attachment point as `SplitDiff.tsx`'s own `Row.onIdentifierLeave`:
   * catches the pointer moving straight from this line into a NESTED peek
   * card rendered right after it, which sits inside this very `.body` and
   * so never reaches the body's own `onMouseLeave` below. */
  onIdentifierLeave?: () => void;
  onIdentifierClick?: (side: 'left' | 'right', cellEl: HTMLElement, clientX: number, clientY: number, intent: 'peek' | 'jump' | 'usages', kind: LspTargetKind) => void;
  /** docs/design.md §20 "検索" 段階 2b "見せ方": every search match on THIS
   * line (both sides — split below), the SAME "stable reference, only while
   * the bar is open" contract `SplitDiff.tsx`'s own `Row.searchMatches`
   * follows (`PeekPanel`'s own `search.open ? search.peekLineMatches(...) :
   * EMPTY_PEEK_SEARCH_MATCHES`) — `undefined`/omitted behaves the same as
   * the empty default. */
  searchMatches?: PeekSearchMatch[];
  /** The landing film on this line (`.rowFlash` / `.rowFlashOut`, the same as a jump's): a
   * Ctrl/Cmd+click that resolved to this line, already on screen (docs/design.md §8 「出ない理由を見せる」). */
  flash?: 'on' | 'out';
}) {
  // docs/design.md §20 "検索" 段階 2b: which of THIS line's own
  // `searchMatches` (if any) is "current" — read directly off the store
  // (r7), the exact same "primitive selector, not a prop" rule `Row`'s own
  // `currentInRow` read follows (`lib/search.ts`'s `currentInPeekLine`
  // packs the identical `${side}\0${start}` shape, so `parseCurrentInRow`
  // — 段階 1's own unpacker — is reused as-is rather than duplicated).
  const currentKey = useAppStore((s) => currentInPeekLine(searchMatches, s.searchCurrent));
  const { side: currentSearchSide, start: currentSearchStart } = parseCurrentInRow(currentKey);
  const leftSearch: LineSearchMatches | undefined =
    searchMatches.length > 0
      ? searchMatches
          .filter((m) => m.side === 'left' || m.side === 'both')
          .map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }))
      : undefined;
  const rightSearchHits: LineSearchMatches | undefined =
    searchMatches.length > 0
      ? searchMatches
          .filter((m) => m.side === 'right' || m.side === 'both')
          .map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }))
      : undefined;
  // The call / use site (head text only): the line's film and the identifier's range.
  const refLine = !!row.right && refLineHit(refMarks, row.right.number);
  const rightRefSearch = refLine && row.right ? withRefMatches(rightSearchHits, refMatchesForLine(refMarks, row.right.number, row.right.text)) : rightSearchHits;
  const rightSearch = usePendingMarkMatches(rightRefSearch, { surface: 'peek', path: markPath, line: row.right?.number, side: 'right', cardKey: markCardKey });
  // docs/design.md §20 "検索": 「いま」の行は余白列に同じ色の縦線 — same rule
  // and class (`SplitDiff.module.css`'s `gutterSearchCurrent`), as `Row`'s own.
  const hasCurrentSearchMatch = currentSearchSide !== null;
  // docs/design.md §2 "インデントだけの変更" (Issue #162) — same
  // computation as `SplitDiff.tsx`'s own `Row.whitespaceIndent`, so a
  // `whitespace` row peeked into a chain looks exactly like it does in the
  // top-level split view.
  const whitespaceIndent =
    row.kind === 'whitespace' && row.left && row.right ? indentDiff(row.left.text, row.right.text) : undefined;
  // Issue #228: a `modified` row's inline diff, as in `Row`.
  const inlineDiff = rowInlineDiff(row);
  // Same "click" definition as `SplitDiff.tsx`'s own `Row` (mousedown +
  // mouseup within a few px, no active text selection) — without this, a
  // Ctrl+drag to SELECT text inside a peek's body (to copy it) registered
  // as a click at the drag's end point and opened a nested peek there.
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    // M3 段階 4: Ctrl/Cmd+Shift+mousedown, left alone, is also the
    // browser's own "extend the text selection from the existing caret"
    // gesture, which leaves `window.getSelection()` non-collapsed at
    // mouseup and makes the jump below never fire — see
    // `SplitDiff.tsx`'s own `Row.onRowMouseDown` for the full reasoning.
    // Only this exact modifier combination suppresses the default; a
    // plain click, Shift+click, or bare Ctrl/Cmd+click (peek) keep native
    // behavior.
    if (isPeekModifier(e) && e.shiftKey) e.preventDefault();
    downAt.current = { x: e.clientX, y: e.clientY };
  };
  const onMouseUp = (e: React.MouseEvent) => {
    const down = downAt.current;
    downAt.current = null;
    if (!down) return;
    if (Math.abs(e.clientX - down.x) > clickSlopPx() || Math.abs(e.clientY - down.y) > clickSlopPx()) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    // The "+" is not code: pressing it never opens a peek.
    if ((e.target as HTMLElement).closest('button')) return;
    // Option+click: the identifier's usages become the Usages root (docs/design.md §12).
    // A tap on code is the peek on the narrow screen (docs/design.md §92: a chain goes on the same way).
    const tap = isTapPeek(e);
    if (!tap && !isPeekModifier(e) && !isUsagesModifier(e)) return;
    const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
    // M3 段階 4: Shift held too means "jump" — see `SplitDiff.tsx`'s own
    // `Row.onRowMouseUp` for the same convention at the top level.
    if (cell) onIdentifierClick?.(cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, tap ? 'peek' : isPeekModifier(e) ? (e.shiftKey ? 'jump' : 'peek') : 'usages', !tap && isImplementationModifier(e) ? 'implementation' : 'definition');
  };
  return (
    <div
      // 段階 2b: `data-peek-line-row` is this line's own hook for a search
      // landing (`SplitDiff.tsx`'s own `'peekLine'` anchor) — scoped under
      // the enclosing `PeekPanel`'s `data-depth` and `data-peek-body` so it
      // can never be confused with a same-numbered line in a NESTED card
      // (see `.body`'s own `data-peek-body` below).
      data-peek-line-row={localIndex}
      className={`${splitStyles.row} ${rowClassName(row.kind, inlineDiff !== null)}${refLine ? ` ${splitStyles.rowRef}` : ''}${flashClass(flash)}`}
      style={{ gridTemplateColumns: columns }}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
    >
      <div className={`${splitStyles.gutter}${hasCurrentSearchMatch ? ` ${splitStyles.gutterSearchCurrent}` : ''}`} />
      <div
        className={`${splitStyles.num} ${splitStyles.numLeft}${rangeSide === 'left' && inRange ? ` ${splitStyles.numRange}` : ''}${dragLineClass(dragLine, 'left')}`}
        {...lineNumberProps(onNumPointerDown, 'left', localIndex, row.left !== null)}
      >
        {row.left?.number ?? ''}
        {commentSides?.left && onOpenComment && row.left && (
          <CardPlus side="left" line={row.left.number} rowIndex={localIndex} onOpen={onOpenComment} onPlusPointerDown={onPlusPointerDown} kept={keptPlusSide === 'left'} />
        )}
      </div>
      {signs && <SignCell sign={splitSign(row.kind, 'left', row.left !== null)} side="left" />}
      {/* No `data-side`/hover wiring on the LEFT cell — same reasoning as
          `SplitDiff.tsx`'s own `Row`: this is base/old content (or, for a
          synthetic `source`-backed peek, simply always empty — see
          `useBodyRows`), and a language server only ever answers for the
          head worktree. */}
      <div
        className={row.left ? `${splitStyles.text} ${splitStyles.textLeft}` : `${splitStyles.text} ${splitStyles.textLeft} ${splitStyles.emptyHalf}`}
      >
        {row.left && (
          <TokenizedText
            showWhitespace={showWhitespace}
            text={row.left.text}
            tokens={leftTokens}
            matches={leftSearch}
            inline={inlineDiff ? { ranges: inlineDiff.left, className: splitStyles.inlineRemoved, lineClassName: splitStyles.inlineRemovedLine } : undefined}
            indent={
              whitespaceIndent
                ? { commonPrefixLen: whitespaceIndent.commonPrefixLen, extra: whitespaceIndent.leftExtra, extraClassName: splitStyles.indentRemoved }
                : undefined
            }
          />
        )}
      </div>
      <div
        className={`${splitStyles.num} ${splitStyles.numRight}${rangeSide === 'right' && inRange ? ` ${splitStyles.numRange}` : ''}${dragLineClass(dragLine, 'right')}`}
        {...lineNumberProps(onNumPointerDown, 'right', localIndex, row.right !== null)}
      >
        {row.right?.number ?? ''}
        {commentSides?.right && onOpenComment && row.right && (
          <CardPlus side="right" line={row.right.number} rowIndex={localIndex} onOpen={onOpenComment} onPlusPointerDown={onPlusPointerDown} kept={keptPlusSide === 'right'} />
        )}
      </div>
      {signs && <SignCell sign={splitSign(row.kind, 'right', row.right !== null)} side="right" />}
      <div
        data-side="right"
        className={row.right ? `${splitStyles.text} ${splitStyles.textRight}` : `${splitStyles.text} ${splitStyles.textRight} ${splitStyles.emptyHalf}`}
        onMouseMove={
          row.right && onIdentifierHover
            ? (e) => onIdentifierHover('right', row.right!.number, row.right!.text, e.currentTarget, e.clientX, e.clientY)
            : undefined
        }
        onMouseLeave={row.right && onIdentifierHover ? onIdentifierLeave : undefined}
      >
        {row.right && (
          <TokenizedText
            showWhitespace={showWhitespace}
            text={row.right.text}
            tokens={rightTokens}
            matches={rightSearch}
            dots={callDotsForLine(callMarks, row.right.text)}
            inline={inlineDiff ? { ranges: inlineDiff.right, className: splitStyles.inlineAdded, lineClassName: splitStyles.inlineAddedLine } : undefined}
            indent={
              whitespaceIndent
                ? { commonPrefixLen: whitespaceIndent.commonPrefixLen, extra: whitespaceIndent.rightExtra, extraClassName: splitStyles.indentAdded }
                : undefined
            }
          />
        )}
      </div>
    </div>
  );
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "同じ規則で 1 列にするもの"):
 * one line of a peek's body in the one-column layout — `PeekLine`'s
 * counterpart, drawn by `SplitDiff.tsx`'s shared `UnifiedLineCells` (the
 * same cells as a Unified diff line) for one `side` of `row`
 * (`lib/unified.ts`'s `unifyRowLines` orders them). `primary` is the line
 * that stands for the row — its head line, or its only line — and alone
 * carries `data-peek-line-row` (a search landing's hook, `lib/peekBody.ts`'s
 * `peekLineSelector`), so a modified row's index is in the DOM once. Hover
 * and Ctrl/Cmd+click only on a head line, as in `PeekLine`.
 */
function UnifiedPeekLine({
  row,
  side,
  primary,
  localIndex,
  leftTokens,
  rightTokens,
  columns,
  signs,
  showWhitespace,
  onIdentifierHover,
  onIdentifierLeave,
  onIdentifierClick,
  searchMatches = EMPTY_PEEK_SEARCH_MATCHES,
  flash,
  refMarks,
  callMarks,
  markPath,
  markCardKey,
  commentSides,
  onOpenComment,
  oneNumber = false,
  rangeSide,
  inRange = false,
  keptPlusSide,
  dragLine,
  onPlusPointerDown,
  onNumPointerDown,
}: CardRangeProps & {
  /** The narrow screen's single number cell (`UnifiedLineCells`; the card holds the flag). */
  oneNumber?: boolean;
  row: DiffRow;
  /** The card's file and key: where a click's pending mark sits (`lib/usePendingMark.ts`). */
  markPath: string;
  markCardKey: string;
  /** See `PeekLine`'s `callMarks`. */
  callMarks?: readonly CallMark[];
  /** See `PeekLine`'s `refMarks`. */
  refMarks?: CharRange[];
  /** See `PeekLine`'s `commentSides`; the "+" sits on the line's own side (`-` left, otherwise right — the diff's rule). */
  commentSides?: CommentableSides;
  onOpenComment?: (side: DiffSide, line: number) => void;
  side: UnifiedSide;
  primary: boolean;
  localIndex: number;
  leftTokens: ShikiLine | undefined;
  rightTokens: ShikiLine | undefined;
  columns: string;
  /** Issue #489: draw the sign cells (the `showDiffSigns` setting). */
  signs: boolean;
  /** Issue #201: the `showWhitespace` setting (whitespace glyphs). */
  showWhitespace: boolean;
  onIdentifierHover?: (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => void;
  onIdentifierLeave?: () => void;
  onIdentifierClick?: (side: 'left' | 'right', cellEl: HTMLElement, clientX: number, clientY: number, intent: 'peek' | 'jump' | 'usages', kind: LspTargetKind) => void;
  searchMatches?: PeekSearchMatch[];
  /** The landing film on this line (`.rowFlash` / `.rowFlashOut`, the same as a jump's): a
   * Ctrl/Cmd+click that resolved to this line, already on screen (docs/design.md §8 「出ない理由を見せる」). */
  flash?: 'on' | 'out';
}) {
  const currentKey = useAppStore((s) => currentInPeekLine(searchMatches, s.searchCurrent));
  const { side: currentSearchSide, start: currentSearchStart } = parseCurrentInRow(currentKey);
  const shown = searchMatches.filter((m) => unifiedMatchShown(m.side, side));
  const searchHits: LineSearchMatches | undefined =
    shown.length > 0
      ? shown.map((m) => ({ start: m.start, end: m.end, current: m.side === currentSearchSide && m.start === currentSearchStart }))
      : undefined;
  const hasCurrentSearchMatch = currentSearchSide !== null && unifiedMatchShown(currentSearchSide, side);
  const headLine = side !== 'left' ? row.right : null;
  // The "+" opens LEFT on a `-` line and RIGHT otherwise, as in the diff's `UnifiedRow`.
  const plusSide: DiffSide = side === 'left' ? 'left' : 'right';
  const plusLine = plusSide === 'left' ? row.left : row.right;
  // A LEFT range tints the base number of a `-` or context line, a RIGHT one the head number of a `+` or context line; a `-` / `+` pair
  // shares one row index, so the drag line of the other side just passes through (`UnifiedRow`'s rule).
  const rangeCell = unifiedRangeCell(side, rangeSide, inRange);
  const lineHere: DragLine | undefined = dragLine && side !== 'both' && side !== dragLine.side ? { ...dragLine, part: 'mid' } : dragLine;
  const refLine = !!headLine && refLineHit(refMarks, headLine.number);
  const lineSearch = refLine && headLine ? withRefMatches(searchHits, refMatchesForLine(refMarks, headLine.number, headLine.text)) : searchHits;
  // Same "click" definition as `PeekLine` (its own doc).
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (isPeekModifier(e) && e.shiftKey) e.preventDefault();
    downAt.current = { x: e.clientX, y: e.clientY };
  };
  const onMouseUp = (e: React.MouseEvent) => {
    const down = downAt.current;
    downAt.current = null;
    if (!down) return;
    if (Math.abs(e.clientX - down.x) > clickSlopPx() || Math.abs(e.clientY - down.y) > clickSlopPx()) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if ((e.target as HTMLElement).closest('button')) return;
    // A tap on code is the peek on the narrow screen (docs/design.md §92: a chain goes on the same way).
    const tap = isTapPeek(e);
    if (!tap && !isPeekModifier(e) && !isUsagesModifier(e)) return;
    const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-side]');
    if (cell) onIdentifierClick?.(cell.dataset.side as 'left' | 'right', cell, e.clientX, e.clientY, tap ? 'peek' : isPeekModifier(e) ? (e.shiftKey ? 'jump' : 'peek') : 'usages', !tap && isImplementationModifier(e) ? 'implementation' : 'definition');
  };
  return (
    <div
      data-peek-line-row={primary ? localIndex : undefined}
      // A split row's `-` line — a LEFT search match's own line
      // (`lib/peekBody.ts`'s `peekLineBaseSelector`, re-review y1).
      data-peek-line-base={!primary && side === 'left' ? localIndex : undefined}
      // Which end of a drag may land on this line (`rowIndexFromPeekLine`, as the diff's `data-uline-side`).
      data-uline-side={side}
      className={`${splitStyles.row} ${splitStyles.unifiedRow} ${unifiedRowClassName(row.kind, side, side !== 'both' && rowInlineDiff(row) !== null)}${refLine ? ` ${splitStyles.rowRef}` : ''}${flashClass(flash)}`}
      style={{ gridTemplateColumns: columns }}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
    >
      <div className={`${splitStyles.gutter}${hasCurrentSearchMatch ? ` ${splitStyles.gutterSearchCurrent}` : ''}`} />
      <UnifiedLineCells
        plus={
          plusSide && onOpenComment && plusLine && commentSides?.[plusSide] ? (
            <CardPlus side={plusSide} line={plusLine.number} rowIndex={localIndex} onOpen={onOpenComment} onPlusPointerDown={onPlusPointerDown} kept={keptPlusSide === plusSide} />
          ) : null
        }
        baseNumClassName={`${rangeCell === 'base' ? splitStyles.numRange : ''}${dragLineClass(lineHere, 'left')}`}
        headNumClassName={`${rangeCell === 'head' ? splitStyles.numRange : ''}${dragLineClass(lineHere, 'right')}`}
        baseNumProps={lineNumberProps(onNumPointerDown, 'left', localIndex, side !== 'right' && row.left !== null)}
        headNumProps={lineNumberProps(onNumPointerDown, 'right', localIndex, side !== 'left' && row.right !== null, side === 'both')}
        baseDragMark={keptPlusSide === 'left'}
        oneNumber={oneNumber}
        row={row}
        signs={signs}
        showWhitespace={showWhitespace}
        side={side}
        leftTokens={leftTokens}
        rightTokens={rightTokens}
        matches={lineSearch}
        dots={headLine ? callDotsForLine(callMarks, headLine.text) : undefined}
        markPath={markPath}
        markSurface="peek"
        markCardKey={markCardKey}
        textDataSide={headLine !== null}
        onTextMouseMove={
          headLine && onIdentifierHover
            ? (e) => onIdentifierHover('right', headLine.number, headLine.text, e.currentTarget, e.clientX, e.clientY)
            : undefined
        }
        onTextMouseLeave={headLine && onIdentifierHover ? onIdentifierLeave : undefined}
      />
    </div>
  );
}

const NO_THREADS: never[] = [];
const NO_COMMENTABLE: ReadonlyMap<number, CommentableSides> = new Map();
const NO_ROWS: readonly DiffRow[] = [];
const EMPTY_CARD_COMMENTS: CardLineComments = { left: [], right: [], leftQuestions: [], rightQuestions: [] };

/** What a card draws under its lines and offers on them (docs/design.md §10 "カードの行へのコメント"). */
interface CardCommentsView {
  /** By card row index. Only rows that have something are in it. */
  byRow: Map<number, CardLineComments>;
  headMatches: boolean;
  fileRows: DiffRow[];
  /** `fileIndexes[i]` is the file-wide row index of the card's `i`-th row (`sliceDeclBodyIndexes`), `localOfFile` its inverse. */
  localOfFile: Map<number, number>;
  /** The sides that take a comment, by card row: the file-wide `commentableRows` mapped to the card's rows. */
  commentable: Map<number, CommentableSides>;
  /** What a new draft may be (the diff's `commentModes`), and whether the Comments tab exists. */
  modes: CommentModes;
  commentTab: boolean;
  /** `QuestionCard`'s "Post as comment" (the diff's own rule), or `undefined` where there is no Comments tab. */
  post: { enabled: boolean; held: boolean } | undefined;
  /** The "+" is offered (the diff's `plusAllowed`: a comment may be written, or a question asked about this file). */
  plusAllowed: boolean;
  /** The line numbers can be chosen (the diff's `numSelectAllowed`: with the "+", or on the narrow screen in a pull request,
   * where the bar says why a comment cannot be written yet). */
  selectAllowed: boolean;
  /** The file-wide commentable rows, by the whole file's row index: what a selection's range is shrunk against (the
   * rows a card does not draw, a removed line inside a left range, count as in the diff). */
  fileCommentable: ReadonlyMap<number, CommentableSides>;
  /** The threads were read (an open reply / edit draft can be looked for in `byRow`). */
  threadsRead: boolean;
}

/**
 * The comments of a card's lines: threads and current question threads of the card's file, placed against the whole
 * file's rows (`placeCardComments`) and mapped to the card's rows, and what its "+" and editor need. `null` for a card
 * that draws none of it — no context (Commits, Develop's Changes) or a body not cut from the diff (a file outside it,
 * `too_large` / `binary`). `hide` (`c`) empties the cards but for the thread `keep` names (the one a reply / edit draft of
 * this card is in).
 */
function useCardComments(
  sessionId: number,
  path: string,
  ctx: PeekCommentsContext | null,
  decl: DeclRef,
  fileRows: DiffRow[] | null,
  diffHeadSha: string | null | undefined,
  narrow: boolean,
  /** Line numbers are chosen by tap (`selectIsNarrowTouch`): then they can be chosen in a pull request even where no comment can be written yet. */
  narrowTouch: boolean,
  hide: boolean,
  keep: { threadId: string | null; commentId: string | null },
): CardCommentsView | null {
  const active = ctx !== null && fileRows !== null;
  const fileQuestions = useFileQuestions(sessionId, path);
  const rules = useCardCommentRules(sessionId, path, ctx, decl, fileRows, diffHeadSha, narrowTouch);
  const { fileIndexes, localOfFile, commentable, fileCommentable, modes, diffHeadOk } = rules;
  const threadsData = ctx?.threads;
  const isPullRequest = ctx?.isPullRequest === true;
  const fileThreads = useMemo(() => (active && isPullRequest && threadsData ? lineThreadsOf(threadsData.threads).filter((t) => t.path === path) : NO_THREADS), [active, isPullRequest, threadsData, path]);
  const headMatches = cardHeadMatches(threadsData?.head_sha, ctx?.sessionHeadSha, diffHeadSha);
  // The same rule the diff uses (the narrow screen draws no questions).
  const questions = active && !narrow && diffHeadOk ? fileQuestions : NO_THREADS;
  // The thread a reply / edit draft of this card is in.
  const keptThreads = useMemo(() => {
    if (keep.threadId === null && keep.commentId === null) return NO_THREADS;
    return fileThreads.filter((t) => t.id === keep.threadId || (keep.commentId !== null && t.comments.some((c) => c.id === keep.commentId)));
  }, [fileThreads, keep.threadId, keep.commentId]);
  const shownThreads = hide ? keptThreads : fileThreads;
  const byRow = useMemo(() => {
    if (!fileRows || !fileIndexes) return null;
    // While the heads disagree no thread is placed (its line may be another line now) — but the thread an open reply / edit
    // is written in keeps its row, or the editor (and the text and focus in it) would be torn down by a push that did not
    // touch this file; the draft's own `rowsSig` check lets it go if the file did change.
    if (!headMatches && keptThreads.length > 0) return placeCardComments(fileRows, fileIndexes, keptThreads, hide ? NO_THREADS : questions, true);
    return placeCardComments(fileRows, fileIndexes, shownThreads, hide ? NO_THREADS : questions, headMatches);
  }, [fileRows, fileIndexes, shownThreads, keptThreads, hide, questions, headMatches]);
  const commentTab = ctx !== null && ctx.isPullRequest && threadsData !== undefined;
  const post = useMemo(() => (commentTab ? { enabled: rules.commentsAllowed, held: modes.held } : undefined), [commentTab, rules.commentsAllowed, modes.held]);
  const { plusAllowed, selectAllowed } = rules;
  return useMemo(
    () =>
      active && byRow
        ? { byRow, headMatches, fileRows, localOfFile, commentable, fileCommentable, modes, commentTab, post, plusAllowed, selectAllowed, threadsRead: threadsData !== undefined }
        : null,
    [active, byRow, headMatches, fileRows, localOfFile, commentable, fileCommentable, modes, commentTab, post, plusAllowed, selectAllowed, threadsData],
  );
}

/** Asks for the call marks of a card's file. A component of its own, keyed by the file, so that every reader
 * joins the query by MOUNTING (the only way `useCardCallMarksReader`'s options take effect, even when a
 * `PeekPanel` is reused for another declaration or its diff arrives late). Draws nothing. */
function CardCallMarksReader({ sessionId, path }: { sessionId: number; path: string }) {
  useCardCallMarksReader(sessionId, path);
  return null;
}

/**
 * One open peek: header (path, declaration, status/Viewed, close) plus
 * its body rows — with its own hover tooltip and, if `chain` names one, a
 * single nested child (Ctrl+click inside the body), entirely
 * self-contained and recursive: a nested peek is just another `PeekPanel`
 * rendered inline after the body line it was opened from
 * (`chain[depth + 1].fromLocalIndex`), not routed back through
 * `SplitDiff`'s virtualizer at all (a peek's body is bounded — one
 * declaration's worth of lines — so it doesn't need virtualizing). Holds
 * no nesting state itself (see this file's module doc comment) — opening
 * or closing a child is reported to `SplitDiff` via `onOpenNested`/
 * `onCloseAt` and comes back down as a new `chain`.
 */
export function PeekPanel({
  sessionId,
  chain,
  depth,
  theme,
  onOpenNested,
  onCloseAt,
  onExpandWindow,
  onBodyChanged,
  applyCloseAt,
  hostPath,
  originRow,
  originDeclKey,
  onBeforeViewedToggle,
  comments,
  flash,
}: PeekPanelProps) {
  const decl = chain[depth].decl;
  // Tells this card from another of the same `decl.path` (a different chain or depth): the pending
  // mark of a click made here is matched to it (`lib/usePendingMark.ts`).
  const cardKey = `${hostPath}\0${originRow}\0${depth}`;
  // M3 段階 4 (docs/design.md §11, "戻り先は行"): the `origin` a jump made
  // from anywhere in this chain (the "Go" button, or an in-body
  // Ctrl+Shift+click) records — always the chain's own root row in the
  // HOST file, never `decl`/`depth` themselves (see `hostPath`'s own doc).
  // Memoized (not a fresh literal every render) so it's a stable dependency
  // for the definition-resolution effect below, keyed on the three
  // primitives it's actually built from.
  const peekOrigin = useMemo(
    () => ({ path: hostPath, decl: originDeclKey, anchor: { kind: 'peek' as const, rowIndex: originRow } }),
    [hostPath, originDeclKey, originRow],
  );
  // The child this panel currently renders, if any — `undefined` when
  // nothing is open below this depth at all. Only ONE child can ever
  // exist per panel (`lib/peekChain.ts`'s own "at most one descendant per
  // card" — opening a different row's peek replaces it), so there's
  // nothing to key by beyond this single link's `fromLocalIndex`.
  const childLink: PeekLink | undefined = chain[depth + 1];
  const openFullFile = useAppStore((s) => s.openFullFile);
  const pinUsagesAt = useAppStore((s) => s.pinUsagesAt);
  const awaitUsagesRoot = useAppStore((s) => s.awaitUsagesRoot);
  const lspScope = useLspScope();
  const { rows, status, errorMessage, sourceUnavailable, declEntry, content, fromDiff, fileRows, headSha } = useBodyRows(sessionId, decl);
  // The same query as the diff body's marks (docs/design.md §10 「カードの中の呼び出しの印」): this only reads the
  // cache (`CardCallMarksReader`, drawn below, asks), and only for a body cut from the diff's rows (never `source`,
  // nor a commit / Develop Changes). A card that is not drawn (a band) never gets here.
  const callMarksData = useCardCallMarksData(sessionId, decl.path, fromDiff);
  const callMarksByLine = useMemo(() => callMarksByLineOf(callMarksData, headSha), [callMarksData, headSha]);
  // Only a head line that is added or modified takes dots (the same condition as the diff body's rows).
  const headCallMarks = (row: DiffRow) => (row.right && (row.kind === 'added' || row.kind === 'modified') ? callMarksByLine?.get(row.right.number) : undefined);
  const live = liveDeclState(decl, declEntry);
  const tokens = usePeekBodyTokens(rows, decl.path, theme);
  // Issue #229 (docs/design.md §2 "Unified 表示" "同じ規則で 1 列にするもの"):
  // the body follows the diff's own layout — one column, its lines in
  // `unifyRowLines` order (`null` in Split, where `rows` is drawn as is).
  const unified = useAppStore(selectShownDiffLayout) === 'unified';
  const showSigns = useAppStore((s) => s.showDiffSigns);
  const showWhitespace = useAppStore((s) => s.showWhitespace);
  const narrow = useAppStore(selectIsNarrow);
  // Line numbers by tap (and the bar) on a touch screen only, as in the diff (`SplitDiff`'s `narrowTouch`).
  const narrowTouch = useAppStore(selectIsNarrowTouch);
  const hideComments = useAppStore((s) => s.hideComments);
  // This card, as a draft names it (docs/design.md §10 "入力欄は、開いたカードの中だけに出す"): the chain's own identity down to
  // here, so a card of the same declaration under another parent is another card.
  const cardId = peekCardId(chain, depth);
  // The text of the file's rows this card draws its lines from: a draft records it when it starts here, and goes back to
  // the diff when the card reads another text (below). Hashed once per rows array (`rawRowsSignature` caches it).
  const rowsSig = useMemo(() => (fileRows ? rawRowsSignature(fileRows) : null), [fileRows]);
  const card = useMemo<PeekCardRef>(() => ({ hostPath, originRow, depth, cardId, rowsSig }), [hostPath, originRow, depth, cardId, rowsSig]);
  // The draft this card owns, as primitives (never the draft: its text changes with every keystroke, and only the
  // editor reads that).
  const ownKey = useAppStore((s) => {
    const d = cardDraftOf(s.commentDraft, card);
    if (!d) return null;
    return d.replyToThreadId !== null ? `r\0${d.replyToThreadId}` : d.commentId !== null ? `e\0${d.commentId}` : `n\0${d.side}\0${d.line}\0${d.startLine ?? ''}`;
  });
  const own = useMemo(() => {
    if (ownKey === null) return null;
    const [kind, a, b, c] = ownKey.split('\0');
    if (kind === 'r') return { kind, threadId: a, commentId: null, draft: null } as const;
    if (kind === 'e') return { kind, threadId: null, commentId: a, draft: null } as const;
    return { kind: 'n', threadId: null, commentId: null, draft: { side: a as DiffSide, line: Number(b), startLine: c === '' ? null : Number(c) } } as const;
  }, [ownKey]);
  const cardComments = useCardComments(sessionId, decl.path, comments ?? null, decl, fileRows, headSha, narrow, narrowTouch, hideComments, {
    threadId: own?.threadId ?? null,
    commentId: own?.commentId ?? null,
  });
  const canFullFile = useCan('fullFile');
  const columns = unified ? unifiedRowColumns(showSigns, narrow) : rowColumns(showSigns);
  // Issue #152 (docs/design.md §10 "巨大な宣言の窓"): only `win`'s rows are drawn; indexes stay
  // those of the whole slice. Tokenizing (`usePeekBodyTokens`) still sees every row.
  const link = chain[depth];
  // The sites to mark in THIS card: its own (Usages: the use sites inside the opened caller) and the
  // ones its open child was called from (Calls: `chain[depth + 1].siteMarks`).
  const cardMarks = useMemo(() => {
    const child = chain[depth + 1]?.siteMarks;
    return link.marks && child ? [...link.marks, ...child] : (child ?? link.marks);
  }, [chain, depth, link.marks]);
  const win = useMemo(() => (rows ? peekBodyWindowOf(rows, link, childLink) : null), [rows, link, childLink]);
  const allUnifiedLines = useMemo(() => (unified && rows ? unifyRowLines(rows) : null), [unified, rows]);
  const winStart = win?.start;
  const winEnd = win?.end;
  const unifiedLines = useMemo(
    () =>
      allUnifiedLines && winStart !== undefined && winEnd !== undefined
        ? allUnifiedLines.filter((l) => l.index >= winStart && l.index < winEnd)
        : allUnifiedLines,
    [allUnifiedLines, winStart, winEnd],
  );
  // Where this card's own draft is drawn: its new draft's row (it needs a line that takes a comment, inside the window),
  // or the thread of its reply / edit. `null` when it cannot be drawn here.
  const ownRow = useMemo(() => {
    if (!own || !cardComments || !win) return null;
    const inWindow = (i: number) => i >= win.start && i < win.end;
    if (own.kind === 'n') {
      const fileIndex = lineRowIndex(cardComments.fileRows, own.draft.side, own.draft.line);
      const i = fileIndex === null ? undefined : cardComments.localOfFile.get(fileIndex);
      return i !== undefined && inWindow(i) && cardComments.commentable.get(i)?.[own.draft.side] ? i : null;
    }
    for (const [i, c] of cardComments.byRow) {
      const threads = [...c.left, ...c.right];
      const hit = own.kind === 'r' ? threads.some((t) => t.id === own.threadId) : threads.some((t) => t.comments.some((m) => m.id === own.commentId));
      if (hit && inWindow(i)) return i;
    }
    return null;
  }, [own, cardComments, win]);
  // The rows this card's draft was started on, read as a primitive for the same reason as `ownKey`.
  const ownRowsSig = useAppStore((s) => cardDraftOf(s.commentDraft, card)?.card?.rowsSig ?? null);
  const ownStale = own !== null && ownRowsSig !== null && rowsSig !== null && ownRowsSig !== rowsSig;
  // A draft of this card with no place to be drawn in it (the line left the window or the diff, the body is read from
  // source, the thread is gone) goes to the diff's own copy of the line instead of staying out of sight. Not while the body
  // is still loading, nor while the threads are not read (a reply / edit is found among them).
  // A card that reads another text than its draft was started on gives it back as well (a push, or a read while the card was
  // unmounted by the virtual scroll).
  const ownLost = ownStale || (own !== null && status !== 'loading' && ownRow === null && (own.kind === 'n' || cardComments === null || cardComments.threadsRead));
  useEffect(() => {
    if (ownLost) useAppStore.getState().releaseCardDraft(card);
  }, [ownLost, card]);
  // docs/design.md §20 "検索" 段階 2b: this card's own search matches, per
  // line — `lib/useSearch.ts`'s `SearchResults.peekLineMatches` already
  // filters to `(hostPath, originRow, depth, localIndex)`, so this only ever
  // reads what's OWN to this exact card, not the whole chain. `search.open`
  // gates it the same way `SplitDiff.tsx`'s own `Row.searchMatches` does
  // (highlighting/counts only while the bar is open).
  const search = useSearchContext();

  // Whether the language server may be asked about this card's file at all (`useLspGate`).
  // Read HERE too (not just assumed from the fact that a peek only opens while the parent grid's
  // own hover/peek is allowed): `lsp/status` can transition to `failed` (or `enabled` flip false)
  // WHILE a peek is already open, and without this a peek would keep offering its own
  // hover/nested-peek even after the parent grid had already hidden the feature.
  const { allowed: hoverAllowed, language: lspLanguage, status: lspStatus } = useLspGate(sessionId, decl.path);
  // Some language serves this file: the handlers are attached even when the gate stops the request,
  // to say why (docs/design.md §8 「出ない理由を見せる」).
  const lspServed = lspLanguage !== null;

  const hoverPointer = useHoverIdentifier();

  // -- hover, same pattern as SplitDiff.tsx's own (kept local: a peek's
  // hover state has nothing to do with the main grid's) -----------------
  const t = useT();
  const hoverIsIdentifier = isSettledIdentifier(
    useTokenKind(sessionId, decl.path, hoverPointer.target?.line, hoverPointer.target?.ident.charStart, hoverPointer.target !== null),
  );
  const hoverEnabled = hoverAllowed && hoverPointer.target !== null && hoverIsIdentifier;
  const hoverQuery = useHover(sessionId, decl.path, hoverPointer.target?.line, hoverPointer.target?.ident.charStart, hoverEnabled);
  const hoverReasonShown =
    hoverPointer.target !== null && hoverIsIdentifier && (!hoverAllowed || !hoverQuery.data)
      ? hoverReason(lspStatus, lspLanguage, hoverAllowed ? hoverQuery.error : null, t)
      : null;
  // A Ctrl/Cmd+click that resolves to a line already in this card flashes that line (no toast).
  const [lineFlash, setLineFlash] = useState<{ nonce: number; line: number } | null>(null);
  const lineFlashNonce = useRef(0);
  const lineFlashPhase = useFlashPhase(lineFlash !== null, lineFlash?.nonce ?? null);

  const [pendingDefinition, setPendingDefinition] = useState<{
    localIndex: number;
    line: number;
    character: number;
    /** The clicked word's end (Unicode scalars, like `character`), for "the target is the clicked word". */
    end: number;
    /** M3 段階 4: `'jump'` for a Ctrl/Cmd+Shift+click inside this card's
     * body, `'peek'` for a plain Ctrl/Cmd+click. */
    intent: 'peek' | 'jump';
    /** Which question the click asked: `lsp/definition` or (with Option) `lsp/implementation`. */
    kind: LspTargetKind;
    /** Which query is asked now: `kind`, except that a Cmd+click on an interface call goes on to
     * `implementation` (docs/design.md §10 「interface 越しの呼び出しでは Cmd+クリックで実装を開く」). */
    ask: LspTargetKind;
    /** Set while the implementation probe of a Cmd+click is the query asked: the `definition` step's
     * own target (`null` at a position with a call mark, where `definition` is not asked first; the card
     * draws marks like the diff body, `headCallMarks`). Same as `SplitDiff`'s. */
    probe: { definition: DeclRef | null } | null;
    /** Whether the probe has been (or is being) done: the definition asked after a probe that
     * found nothing does not probe again. */
    probed: boolean;
    /** When the click happened and its sequence number (`lspStartingText`): a click
     * waiting for the server (503 `starting`) or a commit's worktree is dropped after a timeout or once a newer click happened. */
    at: number;
    seq: number;
    /** The click's position in the viewport: where a candidates list opens. */
    x: number;
    y: number;
    /** The clicked cell: the list closes only when a scroller holding it scrolls. */
    anchor: HTMLElement;
  } | null>(null);
  // The list of several definitions (docs/design.md §10 「定義が複数あるとき」); kept here beside
  // `pendingDefinition`, like `SplitDiff.tsx`'s. `seq`: see there.
  const [picker, setPicker] = useState<{
    candidates: DeclRef[];
    intent: 'peek' | 'jump';
    kind: LspTargetKind;
    localIndex: number;
    point: { x: number; y: number };
    anchor: HTMLElement;
    seq: number;
  } | null>(null);
  const sawNotReady = useRef<Preparing>(false);
  // This instance is reused for another declaration or depth (a band returned to, another call opened
  // from the same row): what waits for an answer, and the lines it would flash, belong to the old one
  // (docs/design.md §10 「カードが別の宣言になったら、待っているクリックを捨てる」). Adjusted while rendering, not
  // in an effect, so not one query is asked at the old position. DeclRef objects are not compared:
  // rebuilding the same declaration keeps the click.
  const { path: identPath, id: identId } = linkIdentity(chain[depth]);
  const cardIdentity = JSON.stringify([depth, identPath, identId]);
  const [prevCardIdentity, setPrevCardIdentity] = useState(cardIdentity);
  if (prevCardIdentity !== cardIdentity) {
    setPrevCardIdentity(cardIdentity);
    setPendingDefinition(null);
    setPicker(null);
    setLineFlash(null);
  }
  // M3 段階 4: called directly rather than threaded through props
  // (docs/design.md §11: `jumpTo` は store のアクション。`PeekPanel` /
  // `CallsTree` / `FileTree` から直接呼ぶ) — `useJumpTo`, not the store's
  // raw `jumpTo`, so the target is revealed (unhidden/expanded) first.
  const { jumpTo } = useJumpTo(sessionId);

  // A re-read of this panel's OWN file (`useFileDiff`/`useSource`
  // refetching, e.g. after a push moved the session's head) invalidates
  // the child's local-index math and any in-flight click — same
  // "don't replay stale local overrides against new data" reset
  // `SplitDiff.tsx` does for its own top-level `peeks`/`pendingDefinition`
  // on ITS `rows` changing identity. THIS is an effect, not the render-time
  // "adjust state when a prop changes" pattern the pre-2026-09-19 version
  // used (`SplitDiff.tsx`'s own `prevRows` still uses that pattern) —
  // because the state being reset (the child link) no longer lives in
  // THIS component: it lives in `SplitDiff`, so clearing it means calling
  // `applyCloseAt` (a prop, i.e. a side effect on the parent), which render
  // itself must never do. `applyCloseAt`, NOT `onCloseAt` — #101: this
  // reset isn't the reader closing anything, it's this panel's own file
  // having refetched out from under it, so there's no row to align under the
  // header (`applyCloseAt`'s own doc).
  //
  // `decl` is compared alongside the content because a panel is REUSED across
  // depths: once the chain outgrows the window, `PeekStack` keeps
  // rendering one card in the same slot and merely moves its `depth`
  // forward, so React updates this instance in place and `useBodyRows`
  // hands back a different declaration's body. Reading that as "my file
  // refetched" would close the very link the reader just opened — the
  // window could then never slide past one band, silently capping a chain
  // at four (2026-09-19, caught in review against a model of this
  // component). An `undefined` on either side is the query settling for
  // the first time (a remount at the window's edge), not a refetch
  // either. And what's compared is `content` — the file the body was cut
  // from — rather than the `rows` slice itself: ticking Viewed rewrites
  // the diff's `decls` and so re-derives `rows`, which used to read here
  // as a refetch and close every nested peek under the card whose
  // checkbox was ticked (2026-09-19, from the real app).
  const prevRef = useRef<{ decl: DeclRef; content: unknown }>({ decl, content });
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { decl, content };
    if (prev.decl !== decl || prev.content === undefined || content === undefined || prev.content === content) return;
    applyCloseAt(depth + 1);
    onBodyChanged(depth);
    setPendingDefinition(null);
    useAppStore.getState().clearPendingMarkIn({ surface: 'peek', cardKey });
    // The list's `localIndex` counts the old body's rows.
    setPicker(null);
  }, [decl, content, depth, applyCloseAt, onBodyChanged, cardKey]);
  // This card going away (closed, or its slot moved to another depth or declaration) takes its pending mark
  // and its "opens when it's ready" note with it. A layout effect, so a `token-kind` answer arriving between
  // the commit and a passive effect finds the mark gone and drops the click. Another card's mark, or a newer
  // click's, is left alone.
  useLayoutEffect(
    () => () => {
      const mark = useAppStore.getState().pendingMark;
      if (mark && mark.surface === 'peek' && mark.cardKey === cardKey) endIdentifierClick(mark.seq);
    },
    [cardKey, cardIdentity],
  );

  // Whether head-side line `line` of this card's declaration is drawn (inside the window). Without
  // the body rows yet (nothing was clickable), fall back to the declaration's range as before.
  const targetInWindow = useCallback(
    (line: number): boolean => {
      if (line < decl.start_line || line > decl.end_line) return false;
      if (!rows || !win) return true;
      return peekBodyLineDrawn(rows, win, line);
    },
    [decl.start_line, decl.end_line, rows, win],
  );
  const definitionQuery = useDefinition(
    sessionId,
    decl.path,
    pendingDefinition?.line,
    pendingDefinition?.character,
    pendingDefinition !== null,
    pendingDefinition?.ask ?? 'definition',
  );
  // What a Ctrl/Cmd+click inside this card does with ONE chosen definition: the single remaining
  // candidate or the one picked from the list. `intent` is the click's own.
  const openCandidate = useCallback(
    (target: DeclRef, from: { intent: 'peek' | 'jump'; kind: LspTargetKind; localIndex: number; seq: number }, point: { x: number; y: number }) => {
      if (from.intent === 'jump') {
        // Same three outcomes as `SplitDiff.tsx`'s own equivalent branch (`resolveJumpClick`).
        switch (resolveJumpClick(target)) {
          case 'jump':
            // M3 段階 4. `{ origin: peekOrigin }` — docs/design.md §11, "戻り
            // 先は行": `[` returns to this chain's own root row, not wherever
            // `decl`/`depth` happen to be.
            jumpTo(target.path, target.key!, { origin: peekOrigin });
            break;
          case 'outside':
            // When every target is outside the repository, `definitionStep`'s outside arrives here
            // (docs/design.md §10: "in_repo: false は開かない").
            showClickReason(from.seq, point, outsideRepoToast(from.kind, currentT()));
            break;
          case 'full-file':
            openFullFile(fullFileOpenOf(target, lspScope.commit));
            break;
        }
      } else if (!target.in_repo) {
        // Same: all targets outside the repository (`definitionStep`'s outside).
        showClickReason(from.seq, point, outsideRepoToast(from.kind, currentT()));
      } else {
        // Reported straight up to `SplitDiff`'s own chain state (`lib/peekChain.ts`'s `openAt`,
        // applied there) since this panel holds none of it itself; see this file's module doc comment.
        // `SplitDiff` keeps the clicked line in place across the open (docs/design.md §10).
        onOpenNested(depth, from.localIndex, target);
      }
    },
    [jumpTo, peekOrigin, openFullFile, lspScope.commit, onOpenNested, depth],
  );
  useEffect(() => {
    if (!pendingDefinition || definitionQuery.isPending) return;
    if (lspLanguage === null) {
      // The file lost its language (`lsp/status` changed under the click): nothing to ask about.
      endIdentifierClick(pendingDefinition.seq);
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition(null);
      return;
    }
    // `lib/peekOutcome.ts`'s `definitionStep`, shared with `SplitDiff` and the full-file pane
    // (docs/design.md §8 「出ない理由を見せる」): wait while the server is not ready (the query asks
    // again by itself), a toast for each reason, a flash when the target is already in this card,
    // or a target to act on.
    const click = { x: pendingDefinition.x, y: pendingDefinition.y };
    const isVisible = (target: DeclRef) => target.path === decl.path && targetInWindow(target.resolved_line);
    const isClickSite = (target: DeclRef) => isClickedWord(target, { path: decl.path, line: pendingDefinition.line, start: pendingDefinition.character, end: pendingDefinition.end });
    // The implementation probe of a Cmd+click (`lib/interfaceClick.ts`): switch to the implementation
    // or open the definition, silently. Both queries are the one click (same `seq` and `at`).
    if (pendingDefinition.probe) {
      const probe = implementationProbeStep({
        language: lspLanguage,
        error: definitionQuery.isError ? definitionQuery.error : null,
        data: definitionQuery.data,
        fetching: definitionQuery.isFetching,
        latest: isLatestDefinitionClick(pendingDefinition.seq),
        definition: pendingDefinition.probe.definition,
        visible: isVisible,
        isClickSite,
        t: currentT(),
      });
      if (probe.kind === 'idle') return;
      const probedDefinition = pendingDefinition.probe.definition;
      if (probe.kind === 'fallback' && probedDefinition === null) {
        // A position with a call mark: only now is `definition` asked (a normal Cmd+click from here).
        sawNotReady.current = false;
        // eslint-disable-next-line react/set-state-in-effect
        setPendingDefinition({ ...pendingDefinition, ask: 'definition', probe: null });
        return;
      }
      endIdentifierClick(pendingDefinition.seq);
      if (probe.kind === 'switch') {
        const from = { ...pendingDefinition, kind: 'implementation' as const };
        if (probe.step.kind === 'target') {
          openCandidate(probe.step.target, from, click);
        } else {
          // eslint-disable-next-line react/set-state-in-effect
          setPicker({ candidates: probe.step.candidates, intent: from.intent, kind: from.kind, localIndex: from.localIndex, point: click, anchor: from.anchor, seq: from.seq });
        }
      } else if (probe.kind === 'fallback' && probedDefinition) {
        openCandidate(probedDefinition, pendingDefinition, click);
      }
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition(null);
      return;
    }
    const step = definitionStep({
      kind: pendingDefinition.ask,
      language: lspLanguage,
      error: definitionQuery.isError ? definitionQuery.error : null,
      data: definitionQuery.data,
      latest: isLatestDefinitionClick(pendingDefinition.seq),
      expired: pendingPreparingExpired(pendingDefinition.at),
      sawNotReady: sawNotReady.current,
      // Issue #152: "already visible" now means inside this card's WINDOW, not merely its
      // declaration range — a target in a band (a huge declaration's hidden lines) falls through
      // to the branches below and opens as a nested peek of its own (header line = that line).
      //
      // The click resolved back to a position already visible in THIS card (its own name, a
      // parameter, a `:=` local, a recursive call, ...) — a peek would show only the code already
      // on screen, so that line flashes instead (2026-09-19, from the real app; the flash is #281).
      //
      // review fix r1, 2026-09-27: NOT `declContains(target, decl.path, pendingDefinition.line)`
      // (whether the CLICK's own line falls inside the RESOLVED TARGET's range) — that's the right
      // check only when ranges are never narrowed (docs/design.md §12, Issue #40 stage 3): for a
      // NARROWED card (`decl.narrowed`), `decl`'s own displayed range is the callee's own few
      // lines, not the whole enclosing unit's, so a click landing elsewhere in that huge enclosing
      // unit would resolve to a target whose OWN range never contains the click line — silently
      // opening nothing even for a target that's genuinely a NEW place to peek into. Checking the
      // other direction — whether the RESOLVED TARGET's own position (`target.resolved_line`)
      // falls inside THIS card's own displayed range — asks the right question either way.
      visible: isVisible,
      isClickSite,
      t: currentT(),
    });
    if (step.kind === 'idle') return;
    if (step.kind === 'wait') {
      if (step.toast) showClickReason(pendingDefinition.seq, { x: pendingDefinition.x, y: pendingDefinition.y }, step.toast.text, step.toast.tone, true);
      sawNotReady.current = step.preparing === 'setup' ? 'setup' : true;
      return;
    }
    // A Cmd+click whose definition is one member of a type (an interface's method): ask
    // `implementation` at the same position before opening it. The pending mark stays.
    if (!pendingDefinition.probed && pendingDefinition.kind === 'definition' && shouldProbeImplementation(step)) {
      sawNotReady.current = false;
      // eslint-disable-next-line react/set-state-in-effect
      setPendingDefinition({ ...pendingDefinition, ask: 'implementation', probe: { definition: step.target }, probed: true });
      return;
    }
    // The click is answered: its pending mark goes (docs/design.md §10 "待っている間の印").
    endIdentifierClick(pendingDefinition.seq);
    if (step.kind === 'drop' && step.toast) showClickReason(pendingDefinition.seq, { x: pendingDefinition.x, y: pendingDefinition.y }, step.toast.text, step.toast.tone);
    if (step.kind === 'flash') {
      lineFlashNonce.current += 1;
      // eslint-disable-next-line react/set-state-in-effect
      setLineFlash({ nonce: lineFlashNonce.current, line: step.line });
    }
    if (step.kind === 'target') openCandidate(step.target, pendingDefinition, { x: pendingDefinition.x, y: pendingDefinition.y });
    if (step.kind === 'many') {
      // eslint-disable-next-line react/set-state-in-effect
      setPicker({
        candidates: step.candidates,
        intent: pendingDefinition.intent,
        kind: pendingDefinition.kind,
        localIndex: pendingDefinition.localIndex,
        point: { x: pendingDefinition.x, y: pendingDefinition.y },
        anchor: pendingDefinition.anchor,
        seq: pendingDefinition.seq,
      });
    }
    // Clearing the slot is itself reacting to the fetch settling, same
    // category as the (now lifted) open above — this is where the
    // suppression sits since the `setState` that used to carry it moved
    // out to `SplitDiff` as `onOpenNested`.
    // eslint-disable-next-line react/set-state-in-effect
    setPendingDefinition(null);
  }, [
    pendingDefinition,
    definitionQuery.data,
    definitionQuery.isError,
    definitionQuery.isPending,
    definitionQuery.isFetching,
    definitionQuery.error,
    decl.path,
    targetInWindow,
    lspLanguage,
    openCandidate,
  ]);

  // Destructured for the same reason as `SplitDiff.tsx`'s own
  // `onIdentifierHover`/`onIdentifierLeave`/`onIdentifierClick` — stable
  // local bindings for `useCallback`'s own dependency array, rather than
  // the whole `hoverPointer` object.
  const { onMove: hoverOnMove, onLeave: hoverOnLeave, dismiss: hoverDismiss } = hoverPointer;
  const onIdentifierHover = useCallback(
    (side: 'left' | 'right', line: number, lineText: string, cellEl: HTMLElement, clientX: number, clientY: number) => {
      if (!lspServed) return;
      hoverOnMove(side, line, lineText, cellEl, clientX, clientY);
    },
    [lspServed, hoverOnMove],
  );
  // Attached to the SAME line cell as `onIdentifierHover` above — catches
  // the pointer moving from this line straight into a NESTED peek card
  // rendered right after it (inside this very `.body`), which never
  // reaches `.body`'s own `onMouseLeave` below; see
  // `lib/useHoverIdentifier.ts`'s own doc on `onLeave`.
  const onIdentifierLeave = useCallback(() => {
    if (!lspServed) return;
    hoverOnLeave();
  }, [lspServed, hoverOnLeave]);

  // `hoverDismiss()` fires first, unconditionally — same reasoning as
  // `SplitDiff.tsx`'s own `onIdentifierClick`: the reader has acted on
  // whatever identifier the pointer is over, so the hover tooltip's job
  // is done regardless of what the click resolves to. A second
  // `hoverDismiss` call further down, once `ident` is known, pins down
  // the exact identifier (matching what `onIdentifierHover` passes
  // `onMove` for this same cell) so a coalesced trailing `mousemove`
  // can't re-arm it.
  const isMounted = useIsMounted();
  // What a click does once `token-kind` says identifier: it runs after the wait, so it reads the
  // newest `rows` / `childLink` / gate (set on every render) and drops the click if its line is gone.
  const afterTokenKindRef = useRef<(click: IdentifierClickArgs, seq: number) => void>(() => undefined);
  useEffect(() => {
    afterTokenKindRef.current = ({ rowIndex: localIndex, side, line, ident, intent, kind, clientX, clientY, cellEl, commit }, seq) => {
      const lineObj = rows?.[localIndex]?.[side];
      if (!lineObj || lineObj.number !== line) {
        endIdentifierClick(seq);
        return;
      }
      // The gate stopped the request (LSP off, untrusted, failed): say why instead of doing nothing
      // (docs/design.md §8 「出ない理由を見せる」).
      if (!hoverAllowed) {
        const reason = lspStatus && lspLanguage ? statusReason(lspStatus, lspLanguage, currentT()) : null;
        endIdentifierClick(seq);
        if (reason) showClickReason(seq, { x: clientX, y: clientY }, reason.text);
        return;
      }
      // Option+click: the clicked identifier's position is the Usages root (docs/design.md §12). Its
      // answer is the Callers panel's, which ends the pending mark (`CallsTree`).
      if (intent === 'usages') {
        pinUsagesAt({ path: decl.path, line, character: ident.charStart, text: ident.text, commit });
        awaitUsagesRoot(seq);
        return;
      }
      // A plain Ctrl/Cmd+click again on the row that already opened the
      // current child toggles it closed — same affordance as
      // `SplitDiff.tsx`'s own top-level toggle. A Ctrl/Cmd+Shift+click (a
      // JUMP) on that same row must still resolve and jump, not close the
      // nested peek out from under the reader. A Ctrl/Cmd+Option+click (an
      // implementation) does not close it either: it replaces the child with
      // the implementation's. No depth cap any more
      // (2026-09-19: "上限なし。「深すぎます」のトーストは廃止" — a chain
      // can grow arbitrarily long; see `lib/peekChain.ts`'s `PEEK_WINDOW`
      // for how it's kept on screen instead).
      if (intent === 'peek' && kind === 'definition' && childLink?.fromLocalIndex === localIndex) {
        onCloseAt(depth + 1, side);
        endIdentifierClick(seq);
        return;
      }
      sawNotReady.current = false;
      setPicker(null);
      // A Cmd+click on a call with an implementations mark asks `implementation` first (the marks are only
      // drawn on the head side of an added / modified row of a card cut from the diff: `headCallMarks`);
      // elsewhere `definition` goes first and may go on to `implementation`.
      const row = rows?.[localIndex];
      const marked = kind === 'definition' && side === 'right' && !!row && onImplementationsMark(headCallMarks(row), ident.charStart);
      setPendingDefinition({
        localIndex, line, character: ident.charStart, end: ident.charEnd, intent, kind,
        ask: marked ? 'implementation' : kind,
        probe: marked ? { definition: null } : null,
        probed: marked || kind === 'implementation',
        at: Date.now(), seq, x: clientX, y: clientY, anchor: cellEl });
    };
  });
  const onIdentifierClick = useCallback(
    (localIndex: number, side: 'left' | 'right', cellEl: HTMLElement, clientX: number, clientY: number, intent: 'peek' | 'jump' | 'usages', kind: LspTargetKind) => {
      hoverDismiss();
      if (!rows) return;
      const row = rows[localIndex];
      const lineObj = side === 'left' ? row.left : row.right;
      if (!lineObj) return;
      const ident = identifierUnderPoint(cellEl, lineObj.text, clientX, clientY);
      if (!ident) return;
      hoverDismiss({ side, line: lineObj.number, ident });
      // Only an identifier goes on (docs/design.md §10 "クリックの対象と待っている間の印").
      const click: IdentifierClickArgs = { rowIndex: localIndex, side, line: lineObj.number, ident, intent, kind, clientX, clientY, cellEl, commit: lspScope.commit };
      beginIdentifierClick(
        { surface: 'peek', sessionId, path: decl.path, line: lineObj.number, side, ident, commit: lspScope.commit, cardKey, point: { x: clientX, y: clientY }, cellEl },
        isMounted,
        (seq) => afterTokenKindRef.current(click, seq),
      );
    },
    [hoverDismiss, rows, sessionId, decl.path, lspScope.commit, isMounted, cardKey],
  );

  const { mutate: setFileState } = useSetFileState(sessionId);

  const label = peekLabel(decl);
  // The "+" of a line (the diff's rule, on the whole file's rows) and what it does here: a draft started in this card.
  const modeComment = cardComments?.modes.comment ?? false;
  // The range gestures (the "+" drag, a line-number press) are the diff's own (`useRangeGestures`); here only how a line of THIS card
  // is found, and what a finished "+" drag does to this card's draft, differ (docs/design.md §10 "範囲と Suggest change").
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<readonly DiffRow[]>(NO_ROWS);
  const commentableRef = useRef<ReadonlyMap<number, CommentableSides>>(NO_COMMENTABLE);
  useLayoutEffect(() => {
    rowsRef.current = rows ?? NO_ROWS;
    commentableRef.current = cardComments?.commentable ?? NO_COMMENTABLE;
  }, [rows, cardComments]);
  const applyPlusRange = useCallback(
    (side: DiffSide, range: { start: number; end: number }) => {
      const store = useAppStore.getState();
      const outcome = dragOutcome(lineDraftOf(cardDraftOf(store.commentDraft, card)), decl.path, side, range);
      if (outcome.type === 'setRange') store.setCommentDraftRange(outcome.range);
      else store.openCommentDraft(decl.path, side, outcome.line, { mode: modeComment ? 'comment' : 'question', card, ...(outcome.startLine === undefined ? {} : { startLine: outcome.startLine }) });
    },
    [decl.path, modeComment, card],
  );
  const commentsCtx = comments ?? null;
  const { drag, onPlusPointerDown, onNumPointerDown, clickSuppressed } = useRangeGestures({
    path: decl.path,
    card,
    narrow: narrowTouch,
    oneNumber: narrow,
    rowsRef,
    commentableRef,
    scrollEl: () => commentsCtx?.scrollElRef?.current ?? null,
    gridEl: () => bodyRef.current,
    // What sticks over the pane's top: the file header, and this card's own header.
    topInset: () => (commentsCtx?.headerHeight ?? 0) + (panelRef.current?.querySelector<HTMLElement>(':scope > [data-peek-header]')?.getBoundingClientRect().height ?? 0),
    rowAt: (x, y, side) => peekRowIndexAtPoint(x, y, bodyRef.current, side),
    onPlusRange: applyPlusRange,
  });
  // The "+" of a line: the last-chosen line of a selection makes its range, any other is one line (`openCardLineComment`, which the
  // host's selection bar uses too).
  const openCardComment = useCallback(
    (side: DiffSide, line: number) => {
      if (clickSuppressed()) return;
      openCardLineComment({ card, path: decl.path, side, line, fileRows: cardComments?.fileRows, fileCommentable: cardComments?.fileCommentable, commentMode: modeComment });
    },
    [decl.path, modeComment, card, cardComments?.fileRows, cardComments?.fileCommentable, clickSuppressed],
  );
  const plusOn = cardComments?.plusAllowed ? openCardComment : undefined;
  const numOn = cardComments?.selectAllowed ? onNumPointerDown : undefined;
  const plusDownOn = plusOn ? onPlusPointerDown : undefined;
  const sidesAt = (i: number) => (plusOn ? cardComments?.commentable.get(i) : undefined);
  // The line-number selection made in THIS card (`store.lineSelection` is one app-wide; the diff's lines of the same file and
  // another card's are other places) — `null` for any other, so a press elsewhere re-renders no unrelated card.
  const cardSel = useAppStore((s) => (s.lineSelection?.card && sameCardRef(s.lineSelection.card, card) ? s.lineSelection : null));
  const selectionEnd = useMemo(() => (cardSel && rows ? selectionEndRow(rows, cardSel) : null), [rows, cardSel]);
  // The text of the file's rows this selection was made on: another one drops it (a push, a re-read), as it does a draft.
  const selStale = cardSel !== null && cardSel.card?.rowsSig != null && rowsSig !== null && cardSel.card.rowsSig !== rowsSig;
  useEffect(() => {
    if (selStale && useAppStore.getState().lineSelection === cardSel) useAppStore.getState().clearLineSelection();
  }, [selStale, cardSel]);
  // Which number cells to tint: the range being dragged, else the selection, else this card's new draft's range (the diff's order).
  const tintSide: DiffSide | undefined = drag ? drag.side : cardSel ? cardSel.side : own?.kind === 'n' ? own.draft.side : undefined;
  const tintIndices = useMemo(() => {
    if (!rows) return null;
    if (drag) return dragRowIndices(rows, drag.side, drag.anchorRow, drag.endRow);
    if (cardSel) return selectionRowIndices(rows, cardSel);
    if (own?.kind !== 'n' || own.draft.startLine === null || own.draft.startLine === own.draft.line) return null;
    // A line of the range this card does not draw has no row: no tint there.
    const set = new Set<number>();
    for (let n = own.draft.startLine; n <= own.draft.line; n++) {
      const idx = lineRowIndex(rows, own.draft.side, n);
      if (idx !== null) set.add(idx);
    }
    return set;
  }, [drag, cardSel, own, rows]);
  const rangeProps = (i: number) => ({
    rangeSide: tintSide,
    inRange: tintIndices?.has(i) ?? false,
    keptPlusSide: drag ? (drag.plus && drag.anchorRow === i ? drag.side : undefined) : cardSel && selectionEnd === i && cardComments?.commentable.get(i)?.[cardSel.side] ? cardSel.side : undefined,
    dragLine: drag ? (dragLineFor(i, drag.anchorRow, drag.endRow, drag.side) ?? undefined) : undefined,
    onPlusPointerDown: plusDownOn,
    onNumPointerDown: numOn,
  });
  // A selection whose last line this card no longer draws (the window narrowed) cannot take its "+": it goes. Not for a card the virtual
  // scroll merely unmounted (this effect does not run then, and the window is the card's state, which is kept with the chain).
  const endOutOfWindow = cardSel !== null && status === 'ready' && win !== null && selectionEnd !== null && (selectionEnd < win.start || selectionEnd >= win.end);
  useEffect(() => {
    if (endOutOfWindow && useAppStore.getState().lineSelection === cardSel) useAppStore.getState().clearLineSelection();
  }, [endOutOfWindow, cardSel]);
  // While a drag runs in this card the hover "+" of the whole grid is hidden (the grid's own rules look at `data-card-range-drag`).
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const grid = bodyRef.current?.closest('[data-diff-grid]');
    grid?.setAttribute('data-card-range-drag', '');
    return () => grid?.removeAttribute('data-card-range-drag');
  }, [dragging]);
  // The comments under a line of this card (docs/design.md §10 "カードの行へのコメント"); `layout` is Split's, or the
  // Unified line the bundle sits under.
  const bundleAt = (i: number, layout: 'split' | 'left' | 'right' | 'both') => {
    const c = cardComments?.byRow.get(i);
    const draft = own?.kind === 'n' && ownRow === i ? own.draft : null;
    if (!cardComments || (!c && !draft) || !rows) return null;
    return (
      <CardLineCommentsView
        sessionId={sessionId}
        path={decl.path}
        card={card}
        row={rows[i]}
        comments={c ?? EMPTY_CARD_COMMENTS}
        layout={layout}
        columns={columns}
        signs={showSigns}
        headMatches={cardComments.headMatches}
        fileRows={cardComments.fileRows}
        post={cardComments.post}
        modes={cardComments.modes}
        commentTab={cardComments.commentTab}
        hidden={hideComments}
        draft={draft}
      />
    );
  };

  return (
    <div ref={panelRef} className={styles.panel} data-depth={depth} data-hue={hueOf(depth)}>
      {fromDiff && <CardCallMarksReader key={`${sessionId}\0${decl.path}`} sessionId={sessionId} path={decl.path} />}
      <div
        data-peek-header
        className={`${styles.header}${
          flash === 'on' ? ` ${styles.headerFlash}` : flash === 'out' ? ` ${styles.headerFlashOut}` : ''
        }`}
      >
        <span className={styles.headerPath}>{`${decl.path}:${peekHeaderLine(chain[depth])}`}</span>
        <span className={styles.headerLabel}>{label}</span>
        {/* M3 段階 4: jumps to this declaration in the main diff, WITHOUT
            closing the chain (docs/design.md §11: "ピークの連鎖は閉じない"— `[`
            still returns here afterward, unchanged, and lands back on this
            chain's own root row — `{ origin: peekOrigin }`, per
            docs/design.md §11's "戻り先は行"). Shown only when there's
            somewhere in the diff to actually jump to. */}
        {decl.in_diff && decl.key !== null && (
          <IconButton size={20} onClick={() => jumpTo(decl.path, decl.key!, { origin: peekOrigin })} label={t('diff.peek.goToDecl')}>
            <JumpIcon size={12} />
          </IconButton>
        )}
        {/* §36: the whole file in the full-file pane, for a card in the diff or outside it. Not on the narrow screen, which has no such pane
            (docs/design.md §92): it would do nothing, and the pane would appear when the window widens. */}
        {canFullFile && (
          <IconButton size={20} onClick={() => openFullFile(fullFileOpenOf(decl, lspScope.commit))} label={t('diff.peek.openFullFile')}>
            <FilesIcon size={12} />
          </IconButton>
        )}
        <span className={styles.headerSpacer} />
        {/* `status`/`viewed` are only ever non-null TOGETHER, and only
            when both `in_diff` AND `key` are (`DeclRef`'s own doc) — so
            reaching this branch already guarantees `decl.key` is safe to
            use below, and that toggling is meaningful only when the
            declaration is in the diff. Read LIVE (`liveDeclState`,
            off this file's own current `DeclEntry`) rather than off
            `decl` itself: `decl` is a `DeclRef` snapshot frozen at the
            moment `/lsp/definition` resolved it, so rendering its fields
            directly meant this checkbox never visibly moved — neither for
            its OWN toggle nor one made in the main diff or another peek of
            the same declaration (2026-09-19, from the real app). */}
        {live.status !== null && live.viewed !== null && (
          <span className={styles.viewedHost}>
          <DeclControls
            status={live.status}
            changed={live.changed}
            viewed={live.viewed}
            onToggleViewed={(viewed) => {
              // #101: starts the self-contained anchor watch BEFORE this
              // mutation folds/re-expands `decl` in its own file — see
              // `onBeforeViewedToggle`'s own doc. Both directions, not just
              // a tick: an untick re-expands `decl` and shifts layout the
              // exact same way a tick's fold does, and — unlike the old
              // pending-ref design this replaced — `beginTickAnchorWatch`
              // never depends on `peeks` changing afterward (an untick
              // never cascades a close, `wasTicked`/`lib/peekChain.ts`), so
              // there's no "stale pending capture" risk to avoid here
              // anymore; it simply watches, finds nothing else moves, and
              // times out on its own.
              onBeforeViewedToggle();
              setFileState({ path: decl.path, patch: { decl: decl.key!, viewed, collapsed: viewed } });
            }}
          />
          </span>
        )}
        <CloseButton size={20} onClick={() => onCloseAt(depth)} label={t('diff.peek.close')} title={t('common.close')} />
      </div>
      {/* A catch-all for the pointer leaving the WHOLE body without
          crossing any line's own cell edge (e.g. straight out the
          bottom). The actual per-move work is each `PeekLine`'s own
          `onIdentifierLeave` below, which also covers the pointer moving
          from a line into a NESTED peek card rendered right after it
          (inside this very `.body`, so it never reaches this handler);
          see `lib/useHoverIdentifier.ts`'s own doc on `onLeave`. */}
      {/* `data-peek-body` (段階 2b): scopes a search landing's
          `data-peek-line-row` lookup (`lib/peekBody.ts`'s
          `peekLineSelector`) to THIS card's own lines — each one a
          grandchild through its per-line wrapper `<div>` below — never a
          nested card's. Keep that wrapper depth in sync with the selector. */}
      <div ref={bodyRef} className={styles.body} data-peek-body onMouseLeave={() => hoverPointer.onLeave()}>
        {status === 'loading' && <div className={styles.status}>{t('common.loading')}</div>}
        {status === 'error' && <div className={styles.status}>{sourceUnavailable !== undefined ? t('diff.peek.sourceUnavailable', { reason: sourceUnavailable }) : (errorMessage ?? t('diff.peek.loadFailed'))}</div>}
        {status === 'ready' && rows && rows.length === 0 && <div className={styles.status}>{t('diff.peek.noLines')}</div>}
        {status === 'ready' && win && win.above > 0 && (
          <PeekWindowBand side="above" hidden={win.above} onExpand={(amount) => onExpandWindow(depth, 'above', amount)} />
        )}
        {status === 'ready' &&
          rows &&
          unifiedLines &&
          unifiedLines.map(({ index: i, side }) => {
            const row = rows[i];
            // The row's head line (or its only line) — where a nested peek
            // opened from it hangs, as in Split (it only ever opens from
            // head text), and the one line carrying its search hook.
            const primary = side !== 'left' || row.right === null;
            return (
              <div key={`${i}:${side}`}>
                <UnifiedPeekLine
                  oneNumber={narrow}
                  row={row}
                  side={side}
                  primary={primary}
                  localIndex={i}
                  leftTokens={row.left ? tokens.left.get(row.left.number) : undefined}
                  rightTokens={row.right ? tokens.right.get(row.right.number) : undefined}
                  columns={columns}
                  signs={showSigns}
                  showWhitespace={showWhitespace}
                  onIdentifierHover={lspServed && !narrow && !drag ? onIdentifierHover : undefined}
                  onIdentifierLeave={lspServed ? onIdentifierLeave : undefined}
                  onIdentifierClick={
                    lspServed ? (cellSide, cellEl, x, y, intent, kind) => onIdentifierClick(i, cellSide, cellEl, x, y, intent, kind) : undefined
                  }
                  searchMatches={search.open ? search.peekLineMatches(hostPath, originRow, depth, i) : EMPTY_PEEK_SEARCH_MATCHES}
                  refMarks={cardMarks}
                  callMarks={headCallMarks(row)}
                  markPath={decl.path}
                  markCardKey={cardKey}
                  commentSides={sidesAt(i)}
                  onOpenComment={plusOn}
                  {...rangeProps(i)}
                  flash={primary && lineFlash !== null && lineFlashPhase !== null && row.right?.number === lineFlash.line ? lineFlashPhase : undefined}
                />
                {bundleAt(i, side)}
                {primary && childLink?.fromLocalIndex === i && (
                  <PeekPanel
                    sessionId={sessionId}
                    chain={chain}
                    depth={depth + 1}
                    theme={theme}
                    onOpenNested={onOpenNested}
                    onCloseAt={onCloseAt}
                    onExpandWindow={onExpandWindow}
                    onBodyChanged={onBodyChanged}
                    applyCloseAt={applyCloseAt}
                    hostPath={hostPath}
                    originRow={originRow}
                    originDeclKey={originDeclKey}
                    onBeforeViewedToggle={onBeforeViewedToggle}
                    comments={comments}
                  />
                )}
              </div>
            );
          })}
        {status === 'ready' &&
          rows &&
          !unifiedLines &&
          rows.slice(win?.start ?? 0, win?.end ?? rows.length).map((row, k) => {
            const i = (win?.start ?? 0) + k;
            return (
            <div key={i}>
              <PeekLine
                row={row}
                localIndex={i}
                leftTokens={row.left ? tokens.left.get(row.left.number) : undefined}
                rightTokens={row.right ? tokens.right.get(row.right.number) : undefined}
                columns={columns}
                signs={showSigns}
                showWhitespace={showWhitespace}
                onIdentifierHover={lspServed && !narrow && !drag ? onIdentifierHover : undefined}
                onIdentifierLeave={lspServed ? onIdentifierLeave : undefined}
                onIdentifierClick={
                  lspServed ? (side, cellEl, x, y, intent, kind) => onIdentifierClick(i, side, cellEl, x, y, intent, kind) : undefined
                }
                searchMatches={search.open ? search.peekLineMatches(hostPath, originRow, depth, i) : EMPTY_PEEK_SEARCH_MATCHES}
                refMarks={cardMarks}
                callMarks={headCallMarks(row)}
                markPath={decl.path}
                markCardKey={cardKey}
                commentSides={sidesAt(i)}
                onOpenComment={plusOn}
                {...rangeProps(i)}
                flash={lineFlash !== null && lineFlashPhase !== null && row.right?.number === lineFlash.line ? lineFlashPhase : undefined}
              />
              {bundleAt(i, 'split')}
              {childLink?.fromLocalIndex === i && (
                <PeekPanel
                  sessionId={sessionId}
                  chain={chain}
                  depth={depth + 1}
                  theme={theme}
                  onOpenNested={onOpenNested}
                  onCloseAt={onCloseAt}
                  onExpandWindow={onExpandWindow}
                  onBodyChanged={onBodyChanged}
                  applyCloseAt={applyCloseAt}
                  hostPath={hostPath}
                  originRow={originRow}
                  originDeclKey={originDeclKey}
                  onBeforeViewedToggle={onBeforeViewedToggle}
                  comments={comments}
                />
              )}
            </div>
            );
          })}
        {status === 'ready' && win && win.below > 0 && (
          <PeekWindowBand side="below" hidden={win.below} onExpand={(amount) => onExpandWindow(depth, 'below', amount)} />
        )}
      </div>
      {/* `suppressed` suppresses the tooltip entirely — see SplitDiff.tsx's
          own hover tooltip for why. */}
      {lspServed && hoverPointer.target && hoverPointer.point && (
        hoverIsIdentifier && hoverAllowed && hoverQuery.data ? (
          hoverQuery.data.suppressed === null && (
            <HoverTooltip
              signature={hoverQuery.data.signature}
              doc={hoverQuery.data.doc}
              target={hoverQuery.data.target}
              targets={hoverQuery.data.targets}
              language={hoverQuery.data.language}
              thisDecl={hoverQuery.data.this_decl ?? null}
              point={hoverPointer.point}
              theme={theme}
            />
          )
        ) : (
          hoverReasonShown && <HoverReasonTooltip reason={hoverReasonShown} point={hoverPointer.point} />
        )
      )}
      {picker && (
        <DefinitionPicker
          title={pickerTitle(picker.kind, picker.candidates.length, t)}
          candidates={picker.candidates}
          point={picker.point}
          anchor={picker.anchor}
          onSelect={(target) => {
            setPicker(null);
            // A newer Ctrl/Cmd+click (here or elsewhere) has replaced the one this list answered.
            if (isLatestDefinitionClick(picker.seq)) openCandidate(target, picker, picker.point);
          }}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}

/**
 * Issue #152 (docs/design.md §10 "巨大な宣言の窓"): the band standing in for the lines of a huge
 * declaration that are outside the card's window — styled like a hunk gap (`SplitDiff.tsx`'s
 * `GapRow`, whose classes it reuses). A click on the label widens the window by `PEEK_EXPAND_STEP`
 * lines on this side, "all" opens the rest of the side. A sibling of the per-line wrappers inside
 * `data-peek-body`, never a wrapper of a `data-peek-line-row`, so `peekLineSelector` can't match
 * anything in it.
 */
function PeekWindowBand({ side, hidden, onExpand }: { side: 'above' | 'below'; hidden: number; onExpand: (amount: number) => void }) {
  const t = useT();
  const step = Math.min(PEEK_EXPAND_STEP, hidden);
  const above = side === 'above';
  return (
    <div className={styles.windowBand} data-peek-window-band={side}>
      <div className={splitStyles.gapCell}>
        <button type="button" className={splitStyles.gapButton} onClick={() => onExpand(PEEK_EXPAND_STEP)} title={t(above ? 'diff.peek.expandAbove' : 'diff.peek.expandBelow', { n: step })}>
          {above ? '▲' : '▼'} {t(above ? 'diff.peek.linesAbove' : 'diff.peek.linesBelow', { n: hidden })}
        </button>
        <button
          type="button"
          className={splitStyles.gapExpandAll}
          onClick={() => onExpand(Infinity)}
          aria-label={t(above ? 'diff.peek.expandAllAbove' : 'diff.peek.expandAllBelow', { n: hidden })}
          title={t(above ? 'diff.peek.expandAllAbove' : 'diff.peek.expandAllBelow', { n: hidden })}
        >
          {t('diff.peek.all')}
        </button>
      </div>
    </div>
  );
}

/**
 * A collapsed peek outside the visible window (`lib/peekChain.ts`'s
 * `firstVisible`/`PEEK_WINDOW`) — one line, `▸` + `path` + declaration
 * label, plus a × of its own (added 2026-09-19, from the real app: a band
 * has no other way to close, so a reader who'd banded the OUTERMOST link
 * had no one-click way to close the whole chain — only the three visible
 * cards had a ×, and closing those just slides the window back one card at
 * a time). Two separate `<button>`s, not the whole row as one button the
 * pre-2026-09-19 version used: a `<button>` can't nest another `<button>`
 * reliably, so the return action (`onReturnTo`: truncates the chain to end
 * at this depth, so it becomes the innermost card again and the window
 * slides to show it) and the close action (`onCloseAt`: same meaning as a
 * card's own × — closes this link and everything inside it, so the
 * OUTERMOST band's × closes the whole chain) sit side by side inside a
 * plain `.band` row instead, mirroring `.header`'s own path/label/spacer/
 * close layout. Earlier explorations of the band style showed no × on
 * its bands — this deliberately goes beyond that.
 */
function PeekBand({
  link,
  depth,
  onReturnTo,
  onCloseAt,
}: {
  link: PeekLink;
  /** This band's own absolute depth (its index into the chain) — sets its
   * hue; the ENCLOSING `.stack`'s frame colour is set separately, from the
   * first VISIBLE depth, not from any individual band (see `PeekStack`). */
  depth: number;
  onReturnTo: (depth: number) => void;
  onCloseAt: (depth: number) => void;
}) {
  const t = useT();
  const label = peekLabel(link.decl);
  return (
    <div className={styles.band} data-hue={hueOf(depth)}>
      <button
        type="button"
        className={styles.bandReturn}
        title={t('diff.peek.returnTitle')}
        aria-label={t('diff.peek.returnTo', { label })}
        onClick={() => onReturnTo(depth)}
      >
        <span className={styles.bandMark} aria-hidden="true">
          ▸
        </span>
        <span className={styles.headerPath}>{`${link.decl.path}:${peekHeaderLine(link)}`}</span>
        <span className={styles.headerLabel}>{label}</span>
      </button>
      <CloseButton size={20} focusRing="inside" onClick={() => onCloseAt(depth)} label={t('diff.peek.closeWith', { label })} title={t('common.close')} />
    </div>
  );
}

/**
 * The entry point `SplitDiff.tsx` actually mounts for a `{ type: 'peek' }`
 * display item — decides, from the chain's own length, whether it fits
 * entirely within the visible window (renders a lone `PeekPanel`, exactly
 * as before the 2026-09-19 chain/window revision) or needs bands above a
 * framing `.stack` (docs/design.md §10, "窓": 帯があるときは帯 + 最初に
 * 見えるカードを 1 つの枠 `.stack` に入れる). The `.stack`'s own frame colour
 * comes from `firstVisible(chain)`'s hue specifically — NOT from the
 * deepest/innermost card's — since the stack is visually "the first visible
 * card's card, with some collapsed history stacked on top of it", and each
 * band inside carries its OWN hue independently (`PeekBand` above) so the
 * bands and the card below them can still be told apart by colour even
 * while they share one outer frame.
 */
export function PeekStack({
  sessionId,
  chain,
  theme,
  onOpenNested,
  onCloseAt,
  onExpandWindow,
  onBodyChanged,
  applyCloseAt,
  onReturnTo,
  hostPath,
  originRow,
  originDeclKey,
  onBeforeViewedToggle,
  comments,
  flash,
}: {
  sessionId: number;
  chain: PeekChain;
  theme: Theme;
  onOpenNested: (depth: number, localIndex: number, decl: DeclRef) => void;
  onCloseAt: (depth: number, side?: PeekAlignSide) => void;
  /** See `PeekPanelProps.onExpandWindow`'s own doc — passed straight through. */
  onExpandWindow: (depth: number, side: 'above' | 'below', amount: number) => void;
  /** See `PeekPanelProps.onBodyChanged`'s own doc — passed straight through. */
  onBodyChanged: (depth: number) => void;
  /** See `PeekPanelProps.applyCloseAt`'s own doc — passed straight through,
   * same as `onCloseAt` itself. */
  applyCloseAt: (depth: number) => void;
  onReturnTo: (depth: number) => void;
  /** See `PeekPanelProps`'s own doc — passed straight through to every
   * `PeekPanel` this mounts, root or nested alike. */
  hostPath: string;
  originRow: number;
  originDeclKey: string | null;
  /** See `PeekPanelProps.onBeforeViewedToggle`'s own doc — passed straight
   * through, same as `hostPath`/`originRow`/`originDeclKey`. */
  onBeforeViewedToggle: () => void;
  /** See `PeekPanelProps.comments`'s own doc — passed straight through. */
  comments?: PeekCommentsContext | null;
  /** See `PeekPanelProps.flash`'s own doc — this is what a `'peek'` anchor
   * actually points at, so it's passed only to the ONE `PeekPanel` this
   * mounts directly (`card`, below), never to the bands nor to whatever
   * that card recurses into on its own for the rest of the chain. */
  flash?: 'on' | 'out';
}) {
  const v0 = firstVisible(chain);
  const card = (
    <PeekPanel
      sessionId={sessionId}
      chain={chain}
      depth={v0}
      theme={theme}
      onOpenNested={onOpenNested}
      onCloseAt={onCloseAt}
      onExpandWindow={onExpandWindow}
      onBodyChanged={onBodyChanged}
      applyCloseAt={applyCloseAt}
      hostPath={hostPath}
      originRow={originRow}
      originDeclKey={originDeclKey}
      onBeforeViewedToggle={onBeforeViewedToggle}
      comments={comments}
      flash={flash}
    />
  );
  if (v0 === 0) return card; // Chain fits inside the window — no bands, nothing to frame specially.
  const bandDepths = Array.from({ length: v0 }, (_, d) => d);
  return (
    <div className={styles.stack} data-hue={hueOf(v0)}>
      {bandDepths.map((d) => (
        <PeekBand key={d} link={chain[d]} depth={d} onReturnTo={onReturnTo} onCloseAt={onCloseAt} />
      ))}
      {card}
    </div>
  );
}

