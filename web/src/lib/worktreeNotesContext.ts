// Whether the notes for Claude are on in a subtree (docs/design.md §103): the Develop screen's changes (the diff, the `Files` text and the
// full-file pane beside it) provide it; Review, Commits and the narrow screen do not, so nothing there writes or draws a note.

import { createContext, useContext } from 'react';

import { useAppStore, selectIsNarrow } from '../store';
import type { LineCommentDraft } from '../store';
import type { ShownRange } from './worktreeNoteLines';

export interface WorktreeNotesContextValue {
  /** The chat the notes are sent to (`Send to Claude`'s title). */
  chatName: string;
  /** The range of the changes shown (`Files` included): what a new diff note is written in, and what the notes' lines are judged in (§103). */
  range: ShownRange;
  /** `Unpushed` cannot be chosen now (no pull request): a left draft started in it is drawn in `Branch`, held (§103). */
  unpushedGone: boolean;
  /** Told when a "+" was kept by a draft with text (§103 「メモ」): if the draft is drawn nowhere on screen, the band's line about it lights. */
  reveal: (draft: LineCommentDraft) => void;
}

export const WorktreeNotesContext = createContext<WorktreeNotesContextValue | null>(null);

/** The notes' context, or `null` where they are not offered (outside the Develop changes, and on the narrow screen, §98). */
export function useWorktreeNotes(): WorktreeNotesContextValue | null {
  const value = useContext(WorktreeNotesContext);
  const narrow = useAppStore(selectIsNarrow);
  return narrow ? null : value;
}

/**
 * A draft with text that was kept when a "+" tried to open another (`openCommentDraft` never discards typed text): if it is a note's, `reveal` is told, so a draft
 * that is drawn nowhere on screen can say so (the band's line lights) and the "+" does not look dead (§103 「メモ」, Issue #1540).
 */
export function revealKeptNote(reveal: (draft: LineCommentDraft) => void): void {
  const kept = useAppStore.getState().commentDraft;
  if (kept?.subject === 'line' && kept.noteSurface !== undefined && kept.text.trim() !== '') reveal(kept);
}
