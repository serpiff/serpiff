import { useMemo } from 'react';

import { useSession, useSuggestions } from '../api/queries';
import type { Suggestion } from '../api/types';
import { placeableSuggestions } from './suggestions';

const NONE: Suggestion[] = [];

/**
 * The suggestions of `path` that belong on its diff (Issue #347, docs/design.md
 * §24 "画面"): open and made against the session's current head and
 * merge-base — a denied or accepted one, or one for an older commit, never
 * goes on the diff (it only lives in the sidebar's list). Valid for a
 * `local_branch` session too. Called per file by `SplitDiff` and `RenderedDiff` (`lib/useSearch.ts`
 * reads the same cache itself, only to reproduce which rows the suggestions
 * pin): TanStack Query dedupes the two underlying reads, same as
 * `useThreads`. The `hideComments` toggle is the caller's to apply (a row
 * stays pinned while its card is hidden, like a thread's).
 */
export function useFileSuggestions(sessionId: number, path: string): Suggestion[] {
  const suggestionsQuery = useSuggestions(sessionId);
  const sessionQuery = useSession(sessionId);
  const all = suggestionsQuery.data?.suggestions;
  const headSha = sessionQuery.data?.head_sha;
  const mergeBaseSha = sessionQuery.data?.merge_base_sha;
  return useMemo(() => {
    if (!all || headSha === undefined || mergeBaseSha === undefined) return NONE;
    const placeable = placeableSuggestions(all, { head_sha: headSha, merge_base_sha: mergeBaseSha }, path);
    return placeable.length > 0 ? placeable : NONE;
  }, [all, headSha, mergeBaseSha, path]);
}
