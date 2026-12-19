// Issue #137 (docs/design.md §7 "ファイルの宣言の一括開閉" 開く): drops a
// pending "expand changed declarations" that the file's diff can never spend.
// Called by whichever component actually reads the file's diff query:
// `FileDiffBody` (raw) and `RenderedDiff` (rendered Markdown mounts instead of
// `FileDiffBody`, and observes the same raw diff query).

import { useEffect } from 'react';

import type { FileDiff } from '../api/types';
import { useAppStore } from '../store';

/** The slice of a `useFileDiff` result this needs. */
interface DiffQueryState {
  isFetching: boolean;
  isError: boolean;
  data: FileDiff | undefined;
}

/**
 * Cancels `path`'s pending expand once `query` is `enabled`, settled (not
 * fetching) and can't give declarations to open: it failed, or its diff is
 * binary / too large / has no `decls`. Never judged while fetching or while
 * disabled: `data` / `isError` may then be the previous attempt's (a stale
 * cache about to be replaced, a failure about to be retried on mount), and
 * judging them would drop an expand the new diff could spend.
 */
export function useCancelUnservableDeclExpand(path: string, query: DiffQueryState, enabled: boolean): void {
  const cancelDeclExpand = useAppStore((s) => s.cancelDeclExpand);
  const unservable =
    enabled &&
    !query.isFetching &&
    (query.isError || (query.data !== undefined && (query.data.binary || query.data.too_large || !query.data.decls)));
  useEffect(() => {
    if (unservable) cancelDeclExpand(path);
  }, [unservable, cancelDeclExpand, path]);
}
