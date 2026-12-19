import { useMemo } from 'react';

import { useQuestions, useSession } from '../api/queries';
import type { QuestionThread } from '../api/types';
import { placeableQuestions } from './questions';

const NONE: QuestionThread[] = [];

/**
 * The question threads of `path` that belong on its diff (Issue #774,
 * docs/design.md §41 "表示（web）"): the ones asked against the session's
 * current head and merge-base — an older one only lives in the sidebar's
 * list. Valid for a `local_branch` session too. Called per file by
 * `SplitDiff` and `RenderedDiff` (`lib/useSearch.ts` reads the same cache
 * itself, only to reproduce which rows the threads pin): TanStack Query
 * dedupes the underlying reads, same as `useFileSuggestions`. The
 * `hideComments` toggle is the caller's to apply (a row stays pinned while its
 * card is hidden).
 */
export function useFileQuestions(sessionId: number, path: string): QuestionThread[] {
  const questionsQuery = useQuestions(sessionId);
  const sessionQuery = useSession(sessionId);
  const all = questionsQuery.data?.threads;
  const headSha = sessionQuery.data?.head_sha;
  const mergeBaseSha = sessionQuery.data?.merge_base_sha;
  return useMemo(() => {
    if (!all || headSha === undefined || mergeBaseSha === undefined) return NONE;
    const placeable = placeableQuestions(all, { head_sha: headSha, merge_base_sha: mergeBaseSha }, path);
    return placeable.length > 0 ? placeable : NONE;
  }, [all, headSha, mergeBaseSha, path]);
}
