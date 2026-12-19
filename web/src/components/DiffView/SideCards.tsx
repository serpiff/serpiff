import type { ReactNode } from 'react';

import type { DiffRow, LineThread, QuestionThread } from '../../api/types';
import type { NewDraftInfo } from '../../lib/questions';
import type { UnifiedSideMark } from '../../lib/unified';
import { useAppStore } from '../../store';
import type { PeekCardRef } from '../../store';
import { CardTabs } from './CardTabs';
import { QuestionCard } from './QuestionCard';
import { ThreadCard } from './ThreadCard';

interface Props {
  sessionId: number;
  /** The store's `cardTabs` key of this place (`lib/questions.ts`'s `cardTabKey`). */
  tabKey: string;
  threads: readonly LineThread[];
  questions: readonly QuestionThread[];
  /** See `ThreadCard`'s `headMatches`. */
  headMatches: boolean;
  /** The file's rows (`FileDiff.rows`) a thread's ```suggestion block reads. A stable reference. */
  rows: readonly DiffRow[];
  /** `Comment.module.css`'s `.inlineLeft` / `.inlineRight`: the cards' margin, per side. */
  cardClass: string;
  /** Unified's `base` / `head` chip (`lib/unified.ts`'s `unifiedSideMarks`). */
  sideMark?: UnifiedSideMark;
  /** What `CardTabs`' 0-count tab needs, and the open new draft's editor inside it (a card of the main diff or of a peek card, see `peekCard`). */
  newDraft?: NewDraftInfo;
  editor?: ReactNode;
  /** `QuestionCard`'s "Post as comment" (docs/design.md §41 "行コメントにする"). */
  post?: { enabled: boolean; held: boolean };
  /** Drawn inside this peek card (docs/design.md §10 "カードの行へのコメント"): see `ThreadCard`'s `peekCard`. */
  peekCard?: PeekCardRef;
}

/**
 * One side of one line's comment stack: the Comments / Questions tabs with the thread cards and the question cards
 * (docs/design.md §41 "行の下のタブ"). The one drawing shared by the main diff's `comments` items (Split and Unified)
 * and a peek card's lines (§10 "カードの行へのコメント"), so the two can never look or behave differently. What
 * only the main diff has — Suggestions, CI annotations, Develop's notes — is drawn by the caller after this.
 *
 * Folds are the store's `threadFolds` (shared by every copy of a thread, the diff's and a card's); the tab choice is
 * the store's `cardTabs`, written through `tabKey`.
 */
export function SideCards({ sessionId, tabKey, threads, questions, headMatches, rows, cardClass, sideMark, newDraft, editor, post, peekCard }: Props) {
  const threadFolds = useAppStore((s) => s.threadFolds);
  const setThreadFolded = useAppStore((s) => s.setThreadFolded);
  return (
    <CardTabs
      tabKey={tabKey}
      commentCount={threads.length}
      questionCount={questions.length}
      rowClassName={cardClass}
      newDraft={newDraft}
      editor={editor}
      peekCard={peekCard}
      comments={
        <>
          {threads.map((thread) => {
            const threadFolded = threadFolds.get(thread.id) ?? thread.resolved;
            return (
              <div key={thread.id} className={cardClass}>
                <ThreadCard
                  sessionId={sessionId}
                  thread={thread}
                  headMatches={headMatches}
                  folded={threadFolded}
                  onToggleFold={() => setThreadFolded(thread.id, !threadFolded)}
                  sideMark={sideMark}
                  rows={rows}
                  peekCard={peekCard}
                />
              </div>
            );
          })}
        </>
      }
      questions={
        <>
          {questions.map((question) => (
            <div key={`question-${question.id}`} className={cardClass}>
              <QuestionCard sessionId={sessionId} thread={question} sideMark={sideMark} post={post} peekCard={peekCard} />
            </div>
          ))}
        </>
      }
    />
  );
}
