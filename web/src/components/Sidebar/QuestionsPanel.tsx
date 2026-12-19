// The sidebar's Questions panel body (Issue #774, docs/design.md §41 "サイドバーの
// Questions の区画" and §13 "サイドバー"): the question threads of the session.
// The header (count) lives in `SidebarPanels.tsx`; this is what's underneath it:
// the current threads in the diff's file order then line order (an item jumps to
// its line), then the threads asked at an older commit under an `at <sha7>`
// heading per commit (an item opens the exchange here, with no box to continue
// it). Which threads are current is the diff's own test (`isQuestionCurrent`
// against the session as the web has it), so the list and the cards agree.

import { useMemo, useState } from 'react';

import { useFiles, useQuestions, useSession } from '../../api/queries';
import type { QuestionThread } from '../../api/types';
import { buildFileTree, flattenFiles } from '../../lib/fileTree';
import { cardTabKey, partitionQuestions, questionFailed, questionItemLabel, questionPreview, questionStatusText } from '../../lib/questions';
import { shortSha } from '../../lib/suggestions';
import { useJumpToRow } from '../../lib/useJumpToRow';
import { useT, type T } from '../../i18n';
import { useAppStore } from '../../store';
import { QuestionCard } from '../DiffView/QuestionCard';
import { EmptyMark } from './EmptyMark';
import styles from './QuestionsPanel.module.css';

interface Props {
  sessionId: number;
}

function ItemBody({ thread, t }: { thread: QuestionThread; t: T }) {
  const status = questionStatusText(thread, t);
  return (
    <>
      <span className={styles.label}>✦ {questionItemLabel(thread)}</span>
      <span className={styles.preview}>{questionPreview(thread)}</span>
      <span className={questionFailed(thread) ? `${styles.status} ${styles.statusFailed}` : styles.status}>{status}</span>
    </>
  );
}

export function QuestionsPanel({ sessionId }: Props) {
  const tr = useT();
  const query = useQuestions(sessionId);
  const sessionQuery = useSession(sessionId);
  const filesQuery = useFiles(sessionId);
  const jumpToRow = useJumpToRow(sessionId);
  // Which older threads are open. The panel's own state, not per session
  // (`SidebarPanels` keys the panel by session, so it starts closed there).
  const [openStale, setOpenStale] = useState<ReadonlySet<number>>(new Set());

  const session = sessionQuery.data;
  const data = query.data;
  const paths = useMemo(() => flattenFiles(buildFileTree(filesQuery.data ?? [])).map((f) => f.path), [filesQuery.data]);
  const parts = useMemo(() => (data && session ? partitionQuestions(data.threads, session, paths) : null), [data, session, paths]);

  if (query.isPending || !session) return <div className={styles.status0}>{tr('common.loading')}</div>;
  if (query.isError || !data || !parts) {
    return <div className={styles.status0}>{query.error?.message ?? tr('sidebar.questions.loadFailed')}</div>;
  }

  function toggle(id: number) {
    setOpenStale((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  return (
    <div className={styles.root}>
      {parts.current.length > 0 && (
        <ul className={styles.list}>
          {parts.current.map((t) => (
            <li key={t.id} className={styles.row}>
              <button
                type="button"
                className={styles.item}
                title={tr('common.goTo', { target: `${t.path}:${t.line}` })}
                onClick={() => {
                  // The line may show Comments; the question the reader picked must be the one shown.
                  useAppStore.getState().setCardTab(cardTabKey(t.path, t.side, t.line), 'question');
                  void jumpToRow(t.path, t.side, t.line);
                }}
              >
                <ItemBody thread={t} t={tr} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {parts.stale.map((g) => (
        <section key={`${g.headSha}:${g.mergeBaseSha}`} className={styles.group}>
          <div className={styles.groupHead}>
            {tr(g.baseMoved ? 'sidebar.questions.atBaseMoved' : 'common.atSha', { sha: shortSha(g.headSha) })}
          </div>
          <ul className={styles.list}>
            {g.threads.map((t) => {
              const open = openStale.has(t.id);
              return (
                <li key={t.id} className={`${styles.row} ${styles.rowMuted}`}>
                  <button
                    type="button"
                    className={styles.item}
                    title={`${t.path}:${t.line}`}
                    aria-expanded={open}
                    onClick={() => toggle(t.id)}
                  >
                    <ItemBody thread={t} t={tr} />
                  </button>
                  {open && (
                    <div className={styles.exchange}>
                      <QuestionCard sessionId={sessionId} thread={t} followUp={false} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {data.threads.length === 0 && <EmptyMark text={tr('sidebar.questions.empty')} />}
    </div>
  );
}
