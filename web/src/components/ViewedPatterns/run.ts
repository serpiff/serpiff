// "Mark viewed by pattern" without a confirmation (Issue #773, docs/design.md §40 「画面」). Plain
// functions over the query client, so the editor's `Apply` and the creation-time run
// (`ViewedPatternsAutoRun`) share one path.

import { MutationObserver } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import {
  markViewedByPatternMutationOptions,
  viewedPatternsMatchesQueryOptions,
} from '../../api/queries';
import type { ViewedPatternsMatches } from '../../api/types';
import { currentT } from '../../i18n';
import { markFailureText, markedToastText } from '../../lib/viewedPatterns';
import { useAppStore } from '../../store';

/** Marks the saved patterns' matches viewed, with no confirmation (`matches` as just read, else
 * read here). Resolves to the number marked. The matches' `head` is the mark's `expected_head`, so
 * a push in between is a 409. */
export async function markByPatternNow(
  qc: QueryClient,
  sessionId: number,
  known?: ViewedPatternsMatches,
): Promise<number> {
  const matches = known ?? (await qc.fetchQuery(viewedPatternsMatchesQueryOptions(sessionId)));
  if (matches.to_mark.length === 0) return 0;
  const observer = new MutationObserver(qc, markViewedByPatternMutationOptions(qc, sessionId));
  const { marked } = await observer.mutate({ paths: matches.to_mark.map((f) => f.path), expected_head: matches.head });
  return marked.length;
}

/** `markByPatternNow` with its result as a toast (`No files to mark`, the count, or the failure). */
export async function markByPatternWithToast(qc: QueryClient, sessionId: number): Promise<void> {
  const { pushToast } = useAppStore.getState();
  try {
    const n = await markByPatternNow(qc, sessionId);
    const t = currentT();
    pushToast(n === 0 ? t('viewedPatterns.noFiles') : markedToastText(n, t));
  } catch (err) {
    pushToast(markFailureText(err, 'toast', currentT()), 'danger');
  }
}
