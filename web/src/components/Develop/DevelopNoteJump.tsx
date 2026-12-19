import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { fileDiffQueryOptions, useFiles } from '../../api/queries';
import { lineRowIndex } from '../../lib/comments';
import { unitAtRow } from '../../lib/decls';
import { useDiffSource } from '../../lib/diffSource';
import { useJumpTo } from '../../lib/useJumpTo';
import { DEVELOP_JUMP_GIVE_UP_MS, useAppStore } from '../../store';

/**
 * Lands a note's jump (docs/design.md §103 「メモ」) once the changes of its range are read and the diff is drawn: it renders nothing, and is mounted with the diff
 * only. The list's jump leaves the request in the store (`developJump`, the way `Files`' jump is kept in `developFiles`) because the range it goes to may not be
 * shown yet; here the file's diff in that range's snapshot is read, the row of the line found, and the declaration selected and the row anchored, as a
 * search landing does. If it does not land within `DEVELOP_JUMP_GIVE_UP_MS` of the diff being up it is dropped. The diff puts no remembered position back for a range a jump waits in, so the two do not compete.
 */
export function DevelopNoteJump({ sessionId, range }: { sessionId: number; range: 'branch' | 'unpushed' }) {
  const jump = useAppStore((s) => s.developJump);
  const { snapshot } = useDiffSource();
  const qc = useQueryClient();
  const files = useFiles(sessionId);
  const { reveal } = useJumpTo(sessionId);
  const selectDecl = useAppStore((s) => s.selectDecl);
  const clear = useAppStore((s) => s.clearDevelopJump);
  const ready = jump !== null && jump.sessionId === sessionId && jump.range === range && snapshot !== null && files.isSuccess && !files.isPlaceholderData;
  const nonce = ready ? jump.nonce : null;
  // The wait for the range's diff is counted from here, where the range's snapshot is read and the diff is up, not from the request.
  const waitingNonce = jump !== null && jump.sessionId === sessionId && jump.range === range ? jump.nonce : null;
  useEffect(() => {
    if (waitingNonce === null) return;
    const timer = setTimeout(() => clear(waitingNonce), DEVELOP_JUMP_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [waitingNonce, clear]);
  useEffect(() => {
    if (nonce === null) return;
    const current = useAppStore.getState().developJump;
    if (current === null || current.nonce !== nonce) return;
    let cancelled = false;
    void (async () => {
      let rowIndex: number | null = null;
      let decl: string | null = null;
      try {
        const diff = await qc.fetchQuery(fileDiffQueryOptions(sessionId, current.path, snapshot));
        rowIndex = lineRowIndex(diff.rows, current.side, current.line);
        // A line that is not anchored (a left side of another base) says nothing of the declaration: the file alone.
        decl = current.anchored && rowIndex !== null && diff.decls ? (unitAtRow(diff.decls, rowIndex)?.key ?? null) : null;
      } catch {
        // The file alone.
      }
      if (cancelled) return;
      reveal(current.path, decl);
      selectDecl(current.path, decl, {
        unfold: true,
        anchor: current.anchored && rowIndex !== null ? { kind: 'row', rowIndex, side: current.side, line: current.line } : null,
        flash: true,
      });
      clear(nonce);
    })();
    return () => {
      cancelled = true;
    };
    // The snapshot is the range's own while `ready` (the request names the range the diff shows).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);
  return null;
}
