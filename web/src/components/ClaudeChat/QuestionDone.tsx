import { useChatT } from './ChatKind';
import type { ChatItem } from '../../lib/claudeChat';
import styles from './ClaudeChat.module.css';

type QuestionItem = Extract<ChatItem, { kind: 'question' }>;

/**
 * What stays of an AskUserQuestion once it is over (docs/design.md §87): a small line with each
 * header and what was answered, `Didn't answer` when declined, the permission card's cancelled line when cancelled.
 */
export function QuestionDone({ item }: { item: QuestionItem }) {
  const t = useChatT();
  const { answers } = item;
  const text =
    item.status === 'denied'
      ? t('claudeChat.question.declined')
      : item.status === 'cancelled'
        ? t('claudeChat.question.cancelled')
        : answers === null
          ? t('claudeChat.question.answeredPlain')
          : t('claudeChat.question.answered', {
              answers: item.questions
                .filter((q) => Object.hasOwn(answers, q.question))
                .map((q) => t('claudeChat.question.pair', { header: q.header === '' ? q.question : q.header, answer: answers[q.question] }))
                .join(' / '),
            });
  return (
    <div className={styles.questionDone} data-question-status={item.status}>
      {text}
    </div>
  );
}
