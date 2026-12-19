import { useQuestions, useSession, useSuggestions } from '../../api/queries';
import { useReadOnly } from '../../lib/diffSource';
import { currentQuestionCount } from '../../lib/questions';
import { effectiveRightPanelTab, type RightPanelTab } from '../../lib/rightPanel';
import { unprocessedCount } from '../../lib/suggestions';
import { useAppStore } from '../../store';

/** The tab the right panel draws: the saved one, or Claude where this session hides it (Questions
 * and Suggestions in Commits). null while the panel is closed. */
export function useShownRightTab(): RightPanelTab | null {
  const saved = useAppStore((s) => s.rightPanelTab);
  return effectiveRightPanelTab(saved, useReadOnly());
}

/**
 * What the right panel's heading and the right rail say about Suggestions and Questions
 * (docs/design.md §13「区画の見出し」「レールの印」): the unprocessed (open and current) suggestions,
 * whether a run is going, the current question threads. A subscription of its own, read even with
 * the panel closed (the rail's dot and tooltip) and deduped against the panels' own by TanStack
 * Query's cache; none of these queries polls, so a second reader fetches nothing more.
 */
export function useRightPanelInfo(sessionId: number) {
  const session = useSession(sessionId).data;
  const suggestions = useSuggestions(sessionId);
  const questions = useQuestions(sessionId);
  return {
    suggestionsLoaded: suggestions.data !== undefined,
    suggestionsRunning: suggestions.data?.running != null,
    suggestionsCount: suggestions.data && session ? unprocessedCount(suggestions.data.suggestions, session) : 0,
    questionsLoaded: questions.data !== undefined,
    questionsCount: questions.data && session ? currentQuestionCount(questions.data.threads, session) : 0,
  };
}
