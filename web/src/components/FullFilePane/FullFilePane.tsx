import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';

import { useSource } from '../../api/queries';
import { useT } from '../../i18n';
import type { FullFileTarget } from '../../lib/fullFile';
import { canStepFullFile, highlightLang, landingTopLine, longestLineColumns, sourceDrawsText, splitLines } from '../../lib/fullFile';
import type { ShikiLine } from '../../lib/diffText';
import { isImplementationModifier, isPeekModifier, isUsagesModifier } from '../../lib/platform';
import type { LspTargetKind } from '../../lib/peekOutcome';
import { useTheme } from '../../lib/theme';
import { useCodeTokens } from '../../lib/useCodeTokens';
import { useFlashPhase } from '../../lib/useFlash';
import { fullFileDraftOf, useAppStore } from '../../store';
import type { NoteSurface } from '../../store';
import { HoverReasonTooltip, HoverTooltip } from '../DiffView/HoverTooltip';
import { TokenizedText } from '../DiffView/SplitDiff';
import { usePendingMarkMatches } from '../../lib/usePendingMark';
import { placeFileNotes } from '../../lib/worktreeNoteLines';
import type { Note } from '../../lib/worktreeNotes';
import { useWorktreeNotes } from '../../lib/worktreeNotesContext';
import { useNotes } from '../../lib/worktreeNotesStore';
import { NoteCard } from '../DiffView/NoteCard';
import { NoteEditor } from '../DiffView/NoteEditor';
import { PlusIcon } from '../Icons/PlusIcon';
import { useFullFileNoteGestures } from './useFullFileNoteGestures';
import type { FullFileNoteGestures } from './useFullFileNoteGestures';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import { HistoryBackIcon } from '../Icons/HistoryBackIcon';
import { HistoryForwardIcon } from '../Icons/HistoryForwardIcon';
import styles from './FullFilePane.module.css';
import { coveredProps } from '../../lib/useCoveredFocusGuard';
import { DefinitionPicker } from '../DefinitionPicker/DefinitionPicker';
import { useFullFileLsp } from './useFullFileLsp';

/** A line's height in px — the diff's (`SplitDiff.module.css`'s `.grid` `line-height`). */
const LINE_HEIGHT = 20;

/** How many lines of context sit above the landed line (docs/design.md §36: 「上端の近く」). */
const LANDING_MARGIN_LINES = 3;

/** Initial height estimate, in px, for one not-yet-measured note card and for the note editor under a line (docs/design.md §103): the rows are measured once drawn. */
const NOTE_CARD_ESTIMATE = 72;
const NOTE_EDITOR_ESTIMATE = 170;

/** The empty map `placeFileNotes` is replaced by where notes are off. */
const NO_NOTES = new Map<number, Note[]>();

/** Horizontal padding of `.num` and `.text` (px, each side summed) in `FullFilePane.module.css`. */
const NUM_PADDING_PX = 16;
const TEXT_PADDING_PX = 16;

/**
 * The full-file pane (docs/design.md §36): the whole current file of `target.path` — in Commits
 * the commit's version, which `useSource` already scopes — with line numbers and Shiki colours,
 * no diff colouring. Lands `target.line` near the top and lights up `target.start..end` with the
 * §11 landing film. A `too_large` / `binary` file shows its reason instead of the text.
 *
 * Esc closes it (`onClose`), but only while focus is inside (the pane is focusable so a click
 * inside gives it focus); the key stops here so the global Esc handlers don't also act. ‹ › in
 * the header walk the pane's own history (the places Ctrl+click moved it through), apart from
 * the global `[` `]`. Hover and Ctrl+click on identifiers: `useFullFileLsp`.
 */
export function FullFilePane({
  sessionId,
  target,
  width,
  covered,
  onClose,
  jumpAsPush = false,
}: {
  sessionId: number;
  target: FullFileTarget;
  width: number;
  covered: boolean;
  onClose: () => void;
  /** No diff to jump in (the `Files` range, §103): Ctrl+Shift+click opens in the pane, onto its history. */
  jumpAsPush?: boolean;
}) {
  const t = useT();
  const canBack = useAppStore((s) => canStepFullFile(s.fullFile, -1));
  const canForward = useAppStore((s) => canStepFullFile(s.fullFile, 1));
  const fullFileBack = useAppStore((s) => s.fullFileBack);
  const fullFileForward = useAppStore((s) => s.fullFileForward);

  return (
    <section
      className={styles.pane}
      style={{ width }}
      tabIndex={-1}
      {...coveredProps(covered)}
      aria-label={t('diff.fullFile.pane')}
      data-full-file-pane
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div className={styles.header}>
        <IconButton size={20} onClick={fullFileBack} disabled={!canBack} label={t('common.back')}>
          <HistoryBackIcon size={12} />
        </IconButton>
        <IconButton size={20} onClick={fullFileForward} disabled={!canForward} label={t('common.forward')}>
          <HistoryForwardIcon size={12} />
        </IconButton>
        <span className={styles.headerPath} title={target.path}>
          {target.path}
        </span>
        <CloseButton size={20} onClick={onClose} label={t('diff.fullFile.close')} title={t('common.close')} />
      </div>
      <FullFileView sessionId={sessionId} target={target} jumpAsPush={jumpAsPush} noteSurface="pane" />
    </section>
  );
}

/** What `FullFileView` leaves to its user (docs/design.md §103, layer b3 puts the note entrances on them). */
export interface FullFileViewOptions {
  /** The text's scroll offset to open at, in place of landing `target.line` near the top (the `Files` range comes back to where it was). */
  initialScrollTop?: number;
  /** The place to open at, as the line at the top and how far into it: preferred to `initialScrollTop`, because a row is taller than a line where notes stand (§103), so the same px is not the same place. */
  initialTop?: { line: number; offset: number };
  /** Told where the text is scrolled to, at every scroll. */
  onScrollTop?: (scrollTop: number) => void;
  /** Told the same as the line at the top and the offset into it (what `initialTop` takes). */
  onTop?: (top: { line: number; offset: number }) => void;
  /** Wraps a line's number (its `<span>`) — where a selection of lines or a `+` goes. Keep the function stable: the lines are memoized on it. */
  renderNum?: (n: number, num: React.ReactNode) => React.ReactNode;
  /** The `Files` range's middle (§103): the text's scroll element is what the diff's is for the screen (`data-diff-scroll`, focusable, so ↑ ↓
   * and PgDn read it and a focus handed back to "the diff" lands on it), and a Ctrl+Shift+click that would jump in the diff opens the
   * pane beside instead (there is no diff to jump in). */
  asDiff?: boolean;
  /** A Ctrl+Shift+click that would jump in the diff opens in the pane instead (implied by `asDiff`). */
  jumpAsPush?: boolean;
  /**
   * Where this text is, for the notes for Claude (docs/design.md §103): `files` (the `Files` range's middle) or `pane` (beside the diff). With it, and
   * inside the Develop changes (`useWorktreeNotes`), the line numbers take a selection and a "+", and the notes of the file stand under their lines.
   */
  noteSurface?: Exclude<NoteSurface, 'diff'>;
}

/**
 * The file's text with what stands in for it (loading, an error, `too_large`, `binary`, empty) and the hover tooltip / definition
 * picker that belong to it: everything of the pane but its header and frame, so the `Files` range (§103) shows the same text in the
 * middle. The parent is a flex column; the text fills the rest.
 */
export function FullFileView({ sessionId, target, initialScrollTop, initialTop, onScrollTop, onTop, renderNum, asDiff = false, jumpAsPush = false, noteSurface }: { sessionId: number; target: FullFileTarget } & FullFileViewOptions) {
  const t = useT();
  // Notes are the Develop changes' (and not the narrow screen's, §98).
  const surface = useWorktreeNotes() !== null ? noteSurface : undefined;
  const query = useSource(sessionId, target.path);
  const theme = useTheme();
  const lsp = useFullFileLsp(sessionId, target, { jumpAsPush: asDiff || jumpAsPush });
  const data = query.data;
  // Which open has already landed. Held here, not in the body: the body remounts when the
  // source flips between states, and that must not scroll the reader back to the landing.
  const landedRef = useRef<number | null>(null);

  const showsText = data !== undefined && sourceDrawsText(data.unavailable);
  const flash = useFlashPhase(showsText, target.nonce);

  // Where focus is handed back to "the diff" while there is no text yet (§103).
  const statusProps = asDiff ? ({ tabIndex: -1, 'data-diff-scroll': '' } as const) : {};
  let body: React.ReactNode;
  if (!data && query.isError) {
    body = <div className={styles.status} {...statusProps}>{query.error.message}</div>;
  } else if (!data) {
    body = <div className={styles.status} {...statusProps}>{t('common.loading')}</div>;
  } else if (data.unavailable === 'too_large') {
    body = <div className={styles.status} {...statusProps}>{t('diff.file.tooLarge')}</div>;
  } else if (data.unavailable === 'binary') {
    body = <div className={styles.status} {...statusProps}>{t('diff.file.binary')}</div>;
  } else if (data.text === '') {
    body = <div className={styles.status} {...statusProps}>{t('diff.fullFile.empty')}</div>;
  } else {
    body = (
      <FullFileBody
        text={data.text}
        target={target}
        flash={flash}
        landedRef={landedRef}
        lsp={lsp}
        initialScrollTop={initialScrollTop}
        initialTop={initialTop}
        onScrollTop={onScrollTop}
        onTop={onTop}
        renderNum={renderNum}
        asDiff={asDiff}
        sessionId={sessionId}
        noteSurface={surface}
      />
    );
  }

  return (
    <>
      {body}
      {/* `suppressed` suppresses the tooltip entirely, as in the diff. */}
      {lsp.served && lsp.hoverPointer.target && lsp.hoverPointer.point && (
        lsp.hoverIsIdentifier && lsp.allowed && lsp.hoverQuery.data ? (
          lsp.hoverQuery.data.suppressed === null && (
            <HoverTooltip
              signature={lsp.hoverQuery.data.signature}
              doc={lsp.hoverQuery.data.doc}
              target={lsp.hoverQuery.data.target}
              targets={lsp.hoverQuery.data.targets}
              language={lsp.hoverQuery.data.language}
              thisDecl={lsp.hoverQuery.data.this_decl ?? null}
              point={lsp.hoverPointer.point}
              theme={theme}
            />
          )
        ) : (
          lsp.hoverReasonShown && <HoverReasonTooltip reason={lsp.hoverReasonShown} point={lsp.hoverPointer.point} />
        )
      )}
      {lsp.definitionPicker && <DefinitionPicker {...lsp.definitionPicker} />}
    </>
  );
}

function FullFileBody({
  text,
  target,
  flash,
  landedRef,
  lsp,
  initialScrollTop,
  initialTop,
  onScrollTop,
  onTop,
  renderNum,
  asDiff,
  sessionId,
  noteSurface,
}: {
  text: string;
  target: FullFileTarget;
  flash: 'on' | 'out' | null;
  landedRef: React.RefObject<number | null>;
  lsp: ReturnType<typeof useFullFileLsp>;
  sessionId: number;
} & FullFileViewOptions) {
  const theme = useTheme();
  const lines = useMemo(() => splitLines(text), [text]);
  const columns = useMemo(() => longestLineColumns(lines), [lines]);
  const tokens = useCodeTokens(text, highlightLang(target.path), theme);
  const showWhitespace = useAppStore((s) => s.showWhitespace);
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  // The notes for Claude (docs/design.md §103): the file's notes stand under their lines, and the open draft's editor under its line, so a row is
  // taller than a line. Without notes every row is a line, as before.
  const allNotes = useNotes(sessionId);
  const placed = useMemo(() => (noteSurface === undefined ? NO_NOTES : placeFileNotes(allNotes, target.path, lines)), [noteSurface, allNotes, target.path, lines]);
  const draft = useAppStore((s) => (noteSurface === undefined ? null : fullFileDraftOf(s.commentDraft, noteSurface)));
  const draftLine = draft !== null && draft.path === target.path ? draft.line : null;
  const gestures = useFullFileNoteGestures({ surface: noteSurface, path: target.path, lineCount: lines.length, scrollRef, gridRef });

  // The cards and the editor are as wide as the scroller, not as the longest line: its width is written to a property they read (no `container-type`,
  // whose containment would also make this element the containing block of a fixed popup inside it).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (noteSurface === undefined || el === null) return;
    const write = () => el.style.setProperty('--note-view-width', `${el.clientWidth}px`);
    write();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(write);
    observer.observe(el);
    return () => observer.disconnect();
  }, [noteSurface]);

  // Stable between renders that change none of what they read: the virtualizer measures again when its options' functions change.
  const estimateSize = useCallback(
    (i: number) => LINE_HEIGHT + (placed.get(i + 1)?.length ?? 0) * NOTE_CARD_ESTIMATE + (draftLine === i + 1 ? NOTE_EDITOR_ESTIMATE : 0),
    [placed, draftLine],
  );
  // What stands under a line is in its key: a line that gets or loses a card is measured again, not taken for what it was. Without notes (Review's pane) the key is the index.
  const getItemKey = useCallback((i: number) => `${i}:${placed.get(i + 1)?.length ?? 0}:${draftLine === i + 1 ? 'e' : ''}`, [placed, draftLine]);
  // eslint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    getItemKey: noteSurface === undefined ? undefined : getItemKey,
    overscan: 20,
  });

  // Land once per open (`nonce`): the target near the top, scrolled back to the left.
  useEffect(() => {
    if (landedRef.current === target.nonce) return;
    landedRef.current = target.nonce;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollLeft = 0;
    // Coming back to a file (§103) is not a landing: the text goes to where it was.
    if (initialTop !== undefined) {
      // By the line at the top and the offset into it: the same place whatever the rows above were measured as.
      const at = virtualizer.getOffsetForIndex(Math.min(initialTop.line, lines.length) - 1, 'start');
      virtualizer.scrollToOffset((at?.[0] ?? 0) + initialTop.offset);
    } else if (initialScrollTop !== undefined) virtualizer.scrollToOffset(initialScrollTop);
    // By the line's index, not its offset: the rows above it may be taller than a line (notes, §103).
    else virtualizer.scrollToIndex(landingTopLine(target, LANDING_MARGIN_LINES) - 1, { align: 'start' });
  }, [target, landedRef, virtualizer, initialScrollTop, initialTop, lines.length]);

  const numChars = String(lines.length).length;
  return (
    <div
      className={styles.scroll}
      ref={scrollRef}
      data-full-file-body
      {...(asDiff ? { tabIndex: -1, 'data-diff-scroll': '' } : {})}
      onMouseLeave={lsp.onLineLeave}
      onScroll={
        onScrollTop || onTop
          ? (e) => {
              const top = e.currentTarget.scrollTop;
              onScrollTop?.(top);
              if (onTop) {
                const first = virtualizer.getVirtualItems().find((item) => item.end > top);
                if (first) onTop({ line: first.index + 1, offset: top - first.start });
              }
            }
          : undefined
      }
    >
      <div
        className={styles.lines}
        ref={gridRef}
        style={{
          height: virtualizer.getTotalSize(),
          // The longest line's width, so the horizontal scroll range doesn't depend on which rows
          // happen to be mounted.
          minWidth: `max(100%, calc(${numChars}ch + ${NUM_PADDING_PX + TEXT_PADDING_PX}px + ${columns}ch))`,
        }}
      >
        {virtualizer.getVirtualItems().map((item) => {
          const n = item.index + 1;
          const flashed = flash !== null && n >= target.start && n <= target.end;
          // A Ctrl/Cmd+click that resolved to this line, already on screen (docs/design.md §8 「出ない理由を見せる」).
          const clickFlash = lsp.flashLine !== null && lsp.flashLine.line === n ? lsp.flashLine.phase : null;
          const cards = placed.get(n);
          return (
            <div
              key={item.key}
              ref={noteSurface === undefined ? undefined : virtualizer.measureElement}
              data-index={item.index}
              className={styles.slot}
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <FullFileLine
                n={n}
                path={target.path}
                text={lines[item.index]}
                tokens={tokens?.[item.index]}
                numChars={numChars}
                showWhitespace={showWhitespace}
                flash={flashed ? flash : clickFlash}
                onHover={lsp.served ? lsp.onLineHover : undefined}
                onLeave={lsp.served ? lsp.onLineLeave : undefined}
                onClick={lsp.served ? lsp.onLineClick : undefined}
                renderNum={renderNum}
                noteSurface={noteSurface}
                gestures={noteSurface === undefined ? undefined : gestures}
              />
              {(cards !== undefined || draftLine === n) && (
                <div className={styles.below}>
                  {cards?.map((note) => <NoteCard key={note.id} sessionId={sessionId} note={note} />)}
                  {draftLine === n && <NoteEditor sessionId={sessionId} lines={lines} />}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const FullFileLine = memo(function FullFileLine({
  n,
  path,
  text,
  tokens,
  numChars,
  showWhitespace,
  flash,
  onHover,
  onLeave,
  onClick,
  renderNum,
  noteSurface,
  gestures,
}: {
  n: number;
  /** The pane's file: where a click's pending mark sits (`lib/usePendingMark.ts`). */
  path: string;
  text: string;
  tokens: ShikiLine | undefined;
  numChars: number;
  /** Issue #201: the `showWhitespace` setting (read once by `FullFileBody`). */
  showWhitespace: boolean;
  flash: 'on' | 'out' | null;
  onHover?: (line: number, text: string, cell: HTMLElement, x: number, y: number) => void;
  onLeave?: () => void;
  onClick?: (line: number, text: string, cell: HTMLElement, x: number, y: number, intent: 'peek' | 'jump' | 'usages', kind: LspTargetKind) => void;
  renderNum?: (n: number, num: React.ReactNode) => React.ReactNode;
  /** The notes' surface (docs/design.md §103), with the gestures of its line numbers: where it is on, the number has a "+" and takes a selection. */
  noteSurface?: Exclude<NoteSurface, 'diff'>;
  gestures?: FullFileNoteGestures;
}) {
  const matches = usePendingMarkMatches(undefined, { surface: 'fullFile', path, line: n, side: 'right' });
  // This line's share of the selection and of the open draft's range, read here (not handed down): the lines are memoized, so a
  // selection moving repaints only the lines it touches.
  const lit = useAppStore((s) => noteSurface !== undefined && lineLit(s, noteSurface, path, n));
  const keptPlus = useAppStore((s) => noteSurface !== undefined && s.noteFileSelection?.surface === noteSurface && s.noteFileSelection.path === path && s.noteFileSelection.endLine === n);
  const t = useT();
  const cls = flash === 'on' ? ` ${styles.rowFlash}` : flash === 'out' ? ` ${styles.rowFlashOut}` : '';
  // A "click" is mousedown + mouseup within a few px with no text selection, as in `PeekLine`
  // (a Ctrl+drag to select text must not count as a click at its end).
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const num = (
    <span
      className={`${styles.num}${lit ? ` ${styles.numLit}` : ''}`}
      style={{ minWidth: `${numChars}ch` }}
      onPointerDown={gestures ? (e) => gestures.onNumPointerDown(e, n) : undefined}
    >
      {n}
      {gestures && (
        <button
          type="button"
          className={`${styles.plus}${keptPlus ? ` ${styles.plusKept}` : ''}`}
          onPointerDown={(e) => gestures.onPlusPointerDown(e, n)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            gestures.onPlus(n);
          }}
          title={t('develop.notes.addNote')}
          aria-label={t('develop.notes.addNote')}
        >
          <PlusIcon />
        </button>
      )}
    </span>
  );
  return (
    <div className={`${styles.row}${cls}`} style={{ height: LINE_HEIGHT }} data-line={n}>
      {renderNum ? renderNum(n, num) : num}
      <span
        className={styles.text}
        onMouseMove={onHover ? (e) => onHover(n, text, e.currentTarget, e.clientX, e.clientY) : undefined}
        onMouseLeave={onLeave}
        onMouseDown={
          onClick
            ? (e) => {
                if (e.button !== 0) return;
                // Ctrl/Cmd+Shift+mousedown is also the browser's "extend the selection" gesture,
                // which would keep the jump below from firing — see `PeekLine`.
                // preventDefault also keeps focus from moving, so move it to the pane by hand
                // (Esc closes the pane only while focus is inside).
                if (isPeekModifier(e) && e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.closest<HTMLElement>('[data-full-file-pane]')?.focus({ preventScroll: true });
                }
                downAt.current = { x: e.clientX, y: e.clientY };
              }
            : undefined
        }
        onMouseUp={
          onClick
            ? (e) => {
                const down = downAt.current;
                downAt.current = null;
                if (!down) return;
                if (Math.abs(e.clientX - down.x) > 3 || Math.abs(e.clientY - down.y) > 3) return;
                const sel = window.getSelection();
                if (sel && !sel.isCollapsed) return;
                // Option+click: the identifier's usages become the Usages root (docs/design.md §12).
                if (!isPeekModifier(e) && !isUsagesModifier(e)) return;
                onClick(n, text, e.currentTarget, e.clientX, e.clientY, isPeekModifier(e) ? (e.shiftKey ? 'jump' : 'peek') : 'usages', isImplementationModifier(e) ? 'implementation' : 'definition');
              }
            : undefined
        }
      >
        <TokenizedText text={text} tokens={tokens} matches={matches} showWhitespace={showWhitespace} />
      </span>
    </div>
  );
});

/**
 * Whether line `n` of `path` is lit as part of a note's range on `surface` (docs/design.md §103): the lines chosen on the line numbers, else the
 * range of the open draft (a draft of one line lights nothing, like the diff's).
 */
function lineLit(state: ReturnType<typeof useAppStore.getState>, surface: Exclude<NoteSurface, 'diff'>, path: string, n: number): boolean {
  const sel = state.noteFileSelection;
  if (sel !== null && sel.surface === surface && sel.path === path) return n >= Math.min(sel.anchorLine, sel.endLine) && n <= Math.max(sel.anchorLine, sel.endLine);
  const draft = fullFileDraftOf(state.commentDraft, surface);
  if (draft === null || draft.path !== path || draft.startLine === null) return false;
  return n >= draft.startLine && n <= draft.line;
}
