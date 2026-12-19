// Whether an unsent note draft (one with text) can be drawn on the screen now, and where to go if it can't (docs/design.md §103 「メモ」, Issue #1540).
// A draft with text is kept by every "+" elsewhere, so one that no surface on screen draws would leave the "+" dead until the worktree changes.
// Pure: what the screen reads is handed in.

import { noteDraftOutOfRange } from '../store';
import type { LineCommentDraft } from '../store';
import type { DevelopRange } from './developChanges';
import { shownFilePath } from './developFiles';
import { noteRangeLabel } from './worktreeNotes';

/** Where a `Show` goes: a range of the changes, `Files` at the draft's file, or the full-file pane at it. */
export type NoteDraftShow = { kind: 'range'; range: 'branch' | 'unpushed' } | { kind: 'files' } | { kind: 'pane' };

/** `shown`: the draft is drawn on the screen. `pending`: what decides it is not read yet (nothing is said). `hidden`: it is not drawn; `show` is where it would be, `null` when nowhere known. */
export type NoteDraftReach = { status: 'shown' } | { status: 'pending' } | { status: 'hidden'; show: NoteDraftShow | null };

/** A full file's text as a draft's line needs it: still being read (`null`), unreadable (binary, too large, gone), or this many lines (an empty file has 0). */
export type NoteTextRead = null | 'unreadable' | { lines: number };

/** What the screen shows now. A read that is not there (still reading, or of another range) is `null`. */
export interface NoteDraftScreen {
  shown: DevelopRange;
  /** `Unpushed` can be chosen (the branch has a pull request). */
  hasPrTarget: boolean;
  /** The files of the shown range's diff, once that range's snapshot is read (never the one of the range before). */
  diffPaths: ReadonlySet<string> | null;
  /** `Files`' list of the snapshot's tree. */
  tree: { paths: readonly string[]; submodules: readonly string[]; truncated: boolean } | null;
  /** The file `Files` has open. */
  filesOpen: string | null;
  /** The text of the open `Files` file (read when it is the draft's). */
  filesText: NoteTextRead;
  /** The full-file pane: the file it shows (`null`: closed) and that file's text. */
  pane: { path: string | null; text: NoteTextRead };
}

/** The range a diff draft was written in, as far as it can still be chosen. */
export function noteDraftRange(draft: Pick<LineCommentDraft, 'noteRange'>, hasPrTarget: boolean): 'branch' | 'unpushed' {
  return draft.noteRange === 'unpushed' && hasPrTarget ? 'unpushed' : 'branch';
}

/** A full-file text draws the editor only on a line it has: not past its end (the file shrank), not in an empty or unreadable one. */
function textReach(line: number, text: NoteTextRead): NoteDraftReach {
  if (text === null) return { status: 'pending' };
  return text !== 'unreadable' && line <= text.lines ? { status: 'shown' } : { status: 'hidden', show: null };
}

/** Whether `draft` (a note's draft with text) is drawn on `screen`, and where it would be if it is not. */
export function noteDraftReach(draft: LineCommentDraft, screen: NoteDraftScreen): NoteDraftReach {
  const { shown, hasPrTarget } = screen;
  switch (draft.noteSurface) {
    case 'diff': {
      const want = noteDraftRange(draft, hasPrTarget);
      if (shown === 'files') return { status: 'hidden', show: { kind: 'range', range: want } };
      // A left side of another range is another base's line: no editor (the range it was written in is where it is).
      if (draft.side === 'left' && noteDraftOutOfRange(draft, shown, !hasPrTarget)) return { status: 'hidden', show: { kind: 'range', range: want } };
      if (screen.diffPaths === null) return { status: 'pending' };
      // A file with no diff in the range shown has no section to draw in; only a draft written in another range may have one there. A line gone from a file that is still there is drawn at the section's end.
      if (screen.diffPaths.has(draft.path)) return { status: 'shown' };
      return { status: 'hidden', show: want !== shown && draft.side === 'right' ? { kind: 'range', range: want } : null };
    }
    case 'files': {
      if (shown !== 'files') return { status: 'hidden', show: { kind: 'files' } };
      if (screen.tree === null) return { status: 'pending' };
      if (shownFilePath(draft.path, screen.tree) === null || screen.tree.submodules.includes(draft.path)) return { status: 'hidden', show: null };
      if (screen.filesOpen !== draft.path) return { status: 'hidden', show: { kind: 'files' } };
      return textReach(draft.line, screen.filesText);
    }
    case 'pane': {
      if (screen.pane.path !== draft.path) return { status: 'hidden', show: { kind: 'pane' } };
      return textReach(draft.line, screen.pane.text);
    }
    default:
      return { status: 'shown' };
  }
}

/** `path:R12` / `path:L7` / `path:12-14`: the draft's place as the notes' list says it. */
export function noteDraftPlace(draft: Pick<LineCommentDraft, 'path' | 'side' | 'line' | 'startLine' | 'noteSurface'>): string {
  return `${draft.path}:${noteRangeLabel({ side: draft.noteSurface === 'diff' ? draft.side : 'file', line: draft.line, startLine: draft.startLine })}`;
}
