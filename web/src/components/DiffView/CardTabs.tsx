import { useId } from 'react';
import type { ReactNode } from 'react';

import { useT } from '../../i18n';
import { cardPlaceKey, cardTabKey, cardTabsShown, effectiveDraftMode, resolveCardTab, shownCardTab } from '../../lib/questions';
import type { NewDraftInfo } from '../../lib/questions';
import { sameCardRef, useAppStore } from '../../store';
import type { CardTab, PeekCardRef } from '../../store';
import { Tabs } from '../Tabs/Tabs';
import styles from './Comment.module.css';

interface Props {
  /** The store's `cardTabs` key of this place (`lib/questions.ts`'s `cardTabKey`, or a Rendered popover's). A
   * click writes here. */
  tabKey: string;
  /** Other keys whose latest choice also counts (a Rendered popover follows its threads' line keys). */
  followKeys?: readonly string[];
  /** The comment threads' cards and the question threads' cards, each already in the wrappers they need. */
  comments: ReactNode;
  questions: ReactNode;
  commentCount: number;
  questionCount: number;
  /** Class of the wrapper around the tab row, to line it up with the cards (the cards' own margin). */
  rowClassName?: string;
  /** What a 0-count tab's button needs (docs/design.md §41 "0 件の側のタブ"). Without it, tabs show only where both
   * kinds are there. `anchor` is the position (and range) of the place's threads (`lib/questions.ts`'s
   * `cardTabAnchor`); `commentTab` is whether the place may have a Comments tab at all (a `pull_request` session —
   * not `local_branch`); `modes` is what a new draft may be (a held head makes `comment` false: the tab stays, the
   * button is disabled; `modes.held` words why). */
  newDraft?: NewDraftInfo;
  /** Issue #1007 (docs/design.md §41 "下書きの欄をタブの中に"): the open new line draft's editor for THIS place, a
   * frameless `CommentEditor`. Pass it only when `cardTabsShown` says the tabs are drawn (otherwise draw the editor
   * after the cards yourself). It goes inside the tab of the draft's mode, under that tab's threads (or instead of its
   * button), and the outer tabs switch the draft's mode. */
  editor?: ReactNode;
  /** Drawn inside this peek card: the place of the tab choices made here (docs/design.md §10). Absent: the main diff. */
  peekCard?: PeekCardRef;
}

/**
 * The comment and question threads of one place (a line's side on Split /
 * Unified, one popover on Rendered) — docs/design.md §41 "行の下のタブ". With
 * both, a `Comments <N>` / `✦ Questions <N>` tab row picks which are drawn
 * (Comments until chosen; the choice is the store's `cardTabs`, which the
 * mutations that send a comment or a question also set). With one kind, or
 * none, no tabs: the comments, then the questions, each in its own card.
 * With tabs the whole is ONE card (docs/design.md §41): the tab row at the top and
 * the chosen kind's cards below it, frameless.
 */
export function CardTabs({ tabKey, comments, questions, commentCount, questionCount, rowClassName, followKeys, newDraft, editor, peekCard }: Props) {
  const t = useT();
  const uid = useId();
  const counts = { comment: commentCount, question: questionCount };
  // With the draft's editor in here (docs/design.md §41 "下書きの欄をタブの中に"): the store's `withDraftTab` keeps
  // the chosen tab at the draft's mode when it opens or changes, so the editor is drawn only while that tab is the
  // one shown; on the other tab the text waits in the store.
  const draft = useAppStore((s) => (editor ? s.commentDraft : null));
  // The tab of the draft's mode as the editor itself shows it (`effectiveDraftMode`).
  const draftTab = draft && newDraft ? effectiveDraftMode(newDraft.modes, draft.mode) : null;
  // A reply / edit of a thread of this place, written in this very place (the diff's or this card's): its editor is in
  // the thread's card under Comments. Read as a boolean: the draft's text changes with every keystroke.
  const replyEditHere = useAppStore((s) => {
    const d = s.commentDraft;
    return (
      d !== null &&
      d.subject === 'line' &&
      (d.replyToThreadId !== null || d.commentId !== null) &&
      (d.origin ?? 'diff') === 'diff' &&
      d.noteSurface === undefined &&
      sameCardRef(d.card, peekCard) &&
      (cardTabKey(d.path, d.side, d.line) === tabKey || (followKeys?.includes(cardTabKey(d.path, d.side, d.line)) ?? false))
    );
  });
  // A place that holds an editor follows only the tab chosen in its own place; another place's choice (a click in the card's
  // copy of the line, or the diff's) leaves its editor's tab shown (`lib/questions.ts`'s `resolveCardTab`).
  const place = cardPlaceKey(peekCard);
  const editorTab = draftTab ?? (replyEditHere ? 'comment' : null);
  const stored = useAppStore((s) => resolveCardTab(s.cardTabs, followKeys ? [tabKey, ...followKeys] : [tabKey], counts, { place, editorTab }));
  // A side with no threads is drawn only while its draft is open (`shownCardTab`, shared with the search's reach).
  const chosen = shownCardTab(stored, counts, draftTab);
  const setCardTab = useAppStore((s) => s.setCardTab);
  const openCommentDraft = useAppStore((s) => s.openCommentDraft);
  const setCommentDraftMode = useAppStore((s) => s.setCommentDraftMode);
  const tabbed = cardTabsShown(commentCount, questionCount, newDraft);
  if (!tabbed) {
    return (
      <>
        {comments}
        {questions}
      </>
    );
  }
  // Opens the new draft of a mode at the place's threads' position and range — what the "+" does (so a draft with
  // text elsewhere is kept, and an empty one replaced).
  const start = (mode: CardTab) => {
    const a = newDraft?.anchor;
    if (!newDraft || !a) return;
    openCommentDraft(newDraft.path, a.side, a.line, a.startLine === null ? { mode, card: newDraft.card } : { mode, startLine: a.startLine, card: newDraft.card });
  };
  // A tab's content: its threads, then the draft's editor if the draft is of its mode.
  const content = (id: CardTab) => {
    const count = id === 'comment' ? commentCount : questionCount;
    return (
      <>
        {count > 0 && (id === 'comment' ? comments : questions)}
        {editor !== undefined && draftTab === id && editor}
      </>
    );
  };
  const body = content(chosen);
  // The draft follows a tab it can switch to (the store then chooses the tab too). Choosing a tab with no threads
  // opens a draft of its kind there at once (docs/design.md §41 "0 件の側のタブ"): if a draft with text elsewhere
  // is kept instead, a toast says so and the tab stays as it was. The empty Comments tab of a held head is disabled.
  const pick = (id: CardTab) => {
    if (draft && draftTab !== id && newDraft?.modes[id]) {
      setCommentDraftMode(id);
      return;
    }
    if ((id === 'comment' ? commentCount : questionCount) === 0 && !(draft && draftTab === id)) {
      const a = newDraft?.anchor;
      if (!newDraft || !a || !newDraft.modes[id]) return;
      start(id);
      let d = useAppStore.getState().commentDraft;
      const here =
        d?.subject === 'line' &&
        d.path === newDraft.path &&
        d.side === a.side &&
        d.line === a.line &&
        d.commentId === null &&
        d.replyToThreadId === null;
      // The same target's draft was in the other copy of this place: it has moved here (text kept) and now takes the
      // tab that was pressed, like a tab pressed where the editor already is.
      if (here && d?.mode !== id) {
        setCommentDraftMode(id);
        d = useAppStore.getState().commentDraft;
      }
      // Opened: the store has already chosen its tab (`withDraftTab`).
      if (!(here && d?.mode === id)) useAppStore.getState().pushToast(t('diff.question.postBlocked'));
      return;
    }
    setCardTab(tabKey, id, place);
  };
  // No threads to look at and comments cannot be written (a held head): the tab is there but does nothing.
  const commentOff = commentCount === 0 && !(draft && draftTab === 'comment') && !newDraft?.modes.comment;
  // One card: the tab row on top (like the editor's heading), the chosen kind's
  // threads below without frames of their own (`Comment.module.css`'s `.cardTabsBody`).
  return (
    <div className={rowClassName}>
      <div className={`${styles.card} ${styles.cardTabsCard} ${chosen === 'question' ? styles.questionChosen : ''}`}>
        <Tabs
          size="sm"
          rule
          className={styles.cardTabsRow}
          aria-label={t('diff.cardTabs.label')}
          keepFocus={editor !== undefined}
          items={[
            {
              id: 'comment',
              label: t('diff.cardTabs.comments'),
              suffix: <span className={styles.tabCount}>{commentCount}</span>,
              disabled: commentOff,
              title: commentOff
                ? newDraft?.modes.held
                  ? t('diff.cardTabs.commentHeld')
                  : t('diff.cardTabs.commentBlocked')
                : undefined,
              tabId: `${uid}-tab-comment`,
              controls: `${uid}-panel`,
            },
            {
              id: 'question',
              label: t('diff.cardTabs.questions'),
              mark: true,
              suffix: <span className={styles.tabCount}>{questionCount}</span>,
              tabId: `${uid}-tab-question`,
              controls: `${uid}-panel`,
            },
          ]}
          value={chosen}
          onChange={pick}
        />
        <div className={styles.cardTabsBody} role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${chosen}`}>
          {body}
        </div>
      </div>
    </div>
  );
}
