// The entrances to a note on a full-file text (docs/design.md §103): the same gestures as the diff's (§16): a press on a line number selects it (a drag
// selects what it covers, Shift widens), the "+" of a line opens a note's editor there, the "+" of a selection's last line makes its range, and a
// "+" dragged over lines makes one. Every line takes a note (a file has no rows that are left out).

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';

import { startRangeDrag } from '../../lib/rangeDrag';
import type { RangeDragResult } from '../../lib/rangeDrag';
import { dragPlusOutcome, plusOutcome } from '../../lib/worktreeNoteLines';
import type { FileNoteOutcome } from '../../lib/worktreeNoteLines';
import { revealKeptNote, useWorktreeNotes } from '../../lib/worktreeNotesContext';
import { fullFileDraftOf, useAppStore } from '../../store';
import type { NoteFileSelection, NoteSurface } from '../../store';

export interface FullFileNoteGestures {
  onNumPointerDown: (e: ReactPointerEvent<HTMLElement>, line: number) => void;
  onPlusPointerDown: (e: ReactPointerEvent<HTMLElement>, line: number) => void;
  onPlus: (line: number) => void;
}

/** The selection of this surface and file, or `null`. */
function selectionOf(surface: Exclude<NoteSurface, 'diff'>, path: string): NoteFileSelection | null {
  const sel = useAppStore.getState().noteFileSelection;
  return sel !== null && sel.surface === surface && sel.path === path ? sel : null;
}

export function useFullFileNoteGestures({
  surface,
  path,
  lineCount,
  scrollRef,
  gridRef,
}: {
  /** `undefined`: notes are not on here, and no handler does anything. */
  surface: Exclude<NoteSurface, 'diff'> | undefined;
  path: string;
  lineCount: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** The element that holds the rows (auto-scroll stops at its edges). */
  gridRef: RefObject<HTMLDivElement | null>;
}): FullFileNoteGestures {
  const revealDraft = useWorktreeNotes()?.reveal;
  const dragDispose = useRef<(() => void) | null>(null);
  // A "+" press that turned out to be a drag: the `click` that still follows must not also open a one-line editor.
  const suppressClick = useRef(false);
  useEffect(() => () => dragDispose.current?.(), []);
  // The file changed under a drag: it is over.
  useEffect(() => {
    dragDispose.current?.();
    dragDispose.current = null;
  }, [path]);

  const setDragMark = useCallback(
    (on: boolean) => {
      const el = scrollRef.current;
      if (el === null) return;
      if (on) el.dataset.rangeDrag = '';
      else delete el.dataset.rangeDrag;
    },
    [scrollRef],
  );

  // The row (0-based) under the point: every element stacked there is looked at in order, the first one inside a row decides.
  const rowAt = useCallback(
    (x: number, y: number): number | null => {
      const grid = gridRef.current;
      for (const el of document.elementsFromPoint(x, y)) {
        const row = el.closest<HTMLElement>('[data-line]');
        if (row !== null && grid !== null && grid.contains(row)) {
          const n = Number(row.dataset.line);
          return Number.isInteger(n) ? n - 1 : null;
        }
      }
      return null;
    },
    [gridRef],
  );

  const apply = useCallback(
    (outcome: FileNoteOutcome) => {
      if (surface === undefined) return;
      const store = useAppStore.getState();
      if (outcome.type === 'setRange') {
        store.setCommentDraftRange(outcome.range);
        store.refocusCommentDraft();
        store.setNoteFileSelection(null);
        return;
      }
      store.openCommentDraft(path, 'right', outcome.line, { mode: 'comment', noteSurface: surface, ...(outcome.startLine !== undefined ? { startLine: outcome.startLine } : {}) });
      // A draft with text elsewhere is kept and refocused instead of opening here: then nothing was made, and the selection stays.
      const after = fullFileDraftOf(useAppStore.getState().commentDraft, surface);
      if (after !== null && after.path === path && after.line === outcome.line) store.setNoteFileSelection(null);
      else if (revealDraft !== undefined) revealKeptNote(revealDraft);
    },
    [surface, path, revealDraft],
  );

  const draftHere = useCallback((): boolean => {
    if (surface === undefined) return false;
    const draft = fullFileDraftOf(useAppStore.getState().commentDraft, surface);
    return draft !== null && draft.path === path && draft.commentId === null && draft.replyToThreadId === null;
  }, [surface, path]);

  const onPlus = useCallback(
    (line: number) => {
      if (surface === undefined || suppressClick.current) return;
      apply(plusOutcome(selectionOf(surface, path), draftHere(), line));
    },
    [surface, path, apply, draftHere],
  );

  const onPlusPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>, line: number) => {
      if (surface === undefined || e.button !== 0 || !e.isPrimary || e.ctrlKey || e.metaKey || dragDispose.current) return;
      const store = useAppStore.getState();
      dragDispose.current = startRangeDrag({
        anchorRow: line - 1,
        startX: e.clientX,
        startY: e.clientY,
        canEnd: (i) => i >= 0 && i < lineCount,
        scrollEl: scrollRef.current,
        gridEl: gridRef.current,
        rowAt,
        onEndChange: (endRow) => {
          setDragMark(true);
          store.setNoteFileSelection({ surface, path, anchorLine: line, endLine: endRow + 1 });
        },
        onEscape: () => store.setNoteFileSelection(null),
        onFinish: (result: RangeDragResult) => {
          dragDispose.current = null;
          setDragMark(false);
          if (result.kind === 'click') return; // The button's own `click` opens the one-line editor.
          suppressClick.current = true;
          setTimeout(() => {
            suppressClick.current = false;
          }, 0);
          store.setNoteFileSelection(null);
          if (result.kind === 'cancelled') return;
          apply(dragPlusOutcome(draftHere(), line, result.endRow + 1));
        },
      });
    },
    [surface, path, lineCount, scrollRef, gridRef, rowAt, setDragMark, apply, draftHere],
  );

  const onNumPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>, line: number) => {
      if (surface === undefined || e.button !== 0 || !e.isPrimary || e.ctrlKey || e.metaKey || dragDispose.current) return;
      // The "+" inside the cell is its own thing (`onPlusPointerDown`).
      if ((e.target as HTMLElement).closest('button')) return;
      const store = useAppStore.getState();
      const before = selectionOf(surface, path);
      // Shift+press starts from the kept anchor, like the diff's.
      const anchorLine = e.shiftKey && before !== null ? before.anchorLine : line;
      const restore = () => store.setNoteFileSelection(before);
      dragDispose.current = startRangeDrag({
        anchorRow: line - 1,
        startX: e.clientX,
        startY: e.clientY,
        canEnd: (i) => i >= 0 && i < lineCount,
        cursor: '',
        scrollEl: scrollRef.current,
        gridEl: gridRef.current,
        rowAt,
        onEndChange: (endRow) => {
          setDragMark(true);
          store.setNoteFileSelection({ surface, path, anchorLine, endLine: endRow + 1 });
        },
        onEscape: restore,
        onFinish: (result: RangeDragResult) => {
          dragDispose.current = null;
          setDragMark(false);
          if (result.kind === 'cancelled') restore();
          else if (result.kind === 'click') store.setNoteFileSelection({ surface, path, anchorLine, endLine: line });
          else store.setNoteFileSelection({ surface, path, anchorLine, endLine: result.endRow + 1 });
        },
      });
    },
    [surface, path, lineCount, scrollRef, gridRef, rowAt, setDragMark],
  );

  // One object while nothing it holds changes: the rows are memoized on it.
  return useMemo(() => ({ onNumPointerDown, onPlusPointerDown, onPlus }), [onNumPointerDown, onPlusPointerDown, onPlus]);
}
