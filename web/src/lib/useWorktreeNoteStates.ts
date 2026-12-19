// What the list of a worktree's notes needs to know about their lines (docs/design.md §103 「行が変わったとき」): each note's file read as the
// changes show it now, and the jump to a note.

import { useQueries } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { fileDiffQueryOptions, sourceQueryOptions } from '../api/queries';
import type { DevelopRange } from './developChanges';
import { useDiffSource } from './diffSource';
import { sourceTextLines } from './fullFile';
import { noteLineState } from './worktreeNoteLines';
import type { NoteLineState, ShownRange } from './worktreeNoteLines';
import type { Note } from './worktreeNotes';
import { useAppStore } from '../store';

/**
 * Each note's state (`same` / `changed` / `unknown` while its file is not read yet), by id. A diff note is judged by its file's diff in the snapshot
 * shown (a file that has no diff there, or whose diff cannot be read, is `changed`); a note on a full file by the worktree's file (gone, binary or
 * too large: `changed`; a file that only lacks declarations is read by its text). The reads are the same queries the diff and the full-file text use, so a file that is on screen costs nothing.
 */
export function useNoteStates(sessionId: number, notes: readonly Note[], shown: ShownRange): ReadonlyMap<string, NoteLineState> {
  const { snapshot } = useDiffSource();
  const diffPaths = useMemo(() => [...new Set(notes.filter((n) => n.side !== 'file').map((n) => n.path))], [notes]);
  const filePaths = useMemo(() => [...new Set(notes.filter((n) => n.side === 'file').map((n) => n.path))], [notes]);
  const diffs = useQueries({
    queries: diffPaths.map((path) => ({ ...fileDiffQueryOptions(sessionId, path, snapshot), enabled: snapshot !== null, retry: false })),
    // Only what is used below, so the result is the same object until a read changes it.
    combine: (results) => results.map((r) => ({ data: r.data, isError: r.isError })),
  });
  const sources = useQueries({
    queries: filePaths.map((path) => ({ ...sourceQueryOptions(sessionId, path), retry: false })),
    combine: (results) => results.map((r) => ({ data: r.data, isError: r.isError })),
  });
  return useMemo(() => {
    const out = new Map<string, NoteLineState>();
    const diffByPath = new Map(diffPaths.map((p, i) => [p, diffs[i]] as const));
    // Each file's text split once, not once per note.
    const sourceByPath = new Map(
      filePaths.map((p, i) => {
        const data = sources[i]?.data;
        return [p, { data, lines: data !== undefined ? sourceTextLines(data) : null, isError: sources[i]?.isError ?? false }] as const;
      }),
    );
    for (const note of notes) {
      if (note.side === 'file') {
        const q = sourceByPath.get(note.path);
        out.set(note.id, noteLineState(note, q?.data !== undefined ? (q.lines !== null ? { lines: q.lines } : null) : q?.isError ? null : undefined, shown));
      } else {
        const q = diffByPath.get(note.path);
        const data = q?.data;
        out.set(note.id, noteLineState(note, data !== undefined ? (data.binary || data.too_large ? null : { rows: data.rows }) : q?.isError ? null : undefined, shown));
      }
    }
    return out;
  }, [notes, diffPaths, filePaths, diffs, sources, shown]);
}

/**
 * The jump of the notes' list (docs/design.md §103 「メモ」): a diff note goes to the range it was written in (`Branch` when that was `Unpushed` and the branch has no
 * pull request now; its left side is then another text, so its line is not anchored), and a full-file note opens the file in `Files` lit at its line. The
 * line of a diff note is found once the changes of that range are read and drawn, by the diff itself (`DevelopNoteJump`): the request waits in the store.
 */
export function useJumpToNote({
  sessionId,
  range,
  hasPrTarget,
  onRange,
}: {
  sessionId: number;
  range: DevelopRange;
  hasPrTarget: boolean;
  onRange: (range: DevelopRange) => void;
}): (note: Note) => void {
  const requestJump = useAppStore((s) => s.requestDevelopJump);
  const setFilesPath = useAppStore((s) => s.setDevelopFilesPath);
  return useCallback(
    (note) => {
      if (note.side === 'file') {
        if (range !== 'files') onRange('files');
        setFilesPath(sessionId, note.path, note.line, note.startLine ?? note.line);
        return;
      }
      const wanted = note.range ?? 'branch';
      const target = wanted === 'unpushed' && !hasPrTarget ? 'branch' : wanted;
      // The request first: the range that changes next reads it (`DiffView` puts no remembered position back for a range a jump is waiting in).
      requestJump({ sessionId, path: note.path, side: note.side, line: note.line, range: target, anchored: !(note.side === 'left' && target !== wanted) });
      if (range !== target) onRange(target);
    },
    [sessionId, range, hasPrTarget, onRange, requestJump, setFilesPath],
  );
}
