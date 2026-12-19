// Land on one line of a file's diff from a list outside the diff (a Suggestion's row, a check
// annotation in the detail dialog): the covering declaration selected and the row anchored, the way
// a search landing does (`SearchBar`'s `landOn`), but with an unfold + flash like an explicit jump.
// Also turns `c` (hideComments) off and, in rendered mode, has `RenderedDiff` open the line's popover
// (the anchor's `line`; docs/design.md §24 "ジャンプはカードが見える状態で着地する"). A line in no
// rendered unit lands on the nearest rendered row (`nearestRenderedRow`) and opens nothing.

import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { fileDiffQueryOptions } from '../api/queries';
import { useAppStore } from '../store';
import { lineRowIndex } from './comments';
import { unitAtRow } from './decls';
import { useJumpTo } from './useJumpTo';

/** `jump(path, side, line)`; resolves once the selection is made. If the diff cannot be read, it
 * lands on the file alone. With no session (the Develop screen has no diff to land on, docs/design.md §68) it does nothing and reads nothing. */
export function useJumpToRow(sessionId: number | undefined): (path: string, side: 'left' | 'right', line: number) => Promise<void> {
  const qc = useQueryClient();
  const selectDecl = useAppStore((s) => s.selectDecl);
  const setHideComments = useAppStore((s) => s.setHideComments);
  const { reveal } = useJumpTo(sessionId);
  return useCallback(
    async (path, side, line) => {
      if (sessionId === undefined) return;
      // The card at the destination is hidden by `c` (docs/design.md §24 "ジャンプはカードが見える状態で着地する"): shown, raw and rendered alike, no toast.
      if (useAppStore.getState().hideComments) setHideComments(false);
      try {
        const diff = await qc.fetchQuery(fileDiffQueryOptions(sessionId, path));
        const rowIndex = lineRowIndex(diff.rows, side, line);
        const decl = rowIndex !== null && diff.decls ? (unitAtRow(diff.decls, rowIndex)?.key ?? null) : null;
        reveal(path, decl);
        selectDecl(path, decl, {
          unfold: true,
          anchor: rowIndex !== null ? { kind: 'row', rowIndex, side, line } : null,
          flash: true,
        });
      } catch {
        reveal(path, null);
        selectDecl(path, null, { unfold: true, anchor: null, flash: true });
      }
    },
    [qc, sessionId, reveal, selectDecl, setHideComments],
  );
}
