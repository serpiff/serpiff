import { Fragment, memo } from 'react';

import type { DiffRow, DiffSide } from '../../api/types';
import { draftPositionLabel } from '../../lib/comments';
import { commentHalfSpan } from '../../lib/diffColumns';
import type { CardLineComments } from '../../lib/peekComments';
import { cardTabAnchor, cardTabKey, cardTabsShown } from '../../lib/questions';
import type { CommentModes } from '../../lib/questions';
import { unifiedSideMarks } from '../../lib/unified';
import type { UnifiedSideMark } from '../../lib/unified';
import type { PeekCardRef } from '../../store';
import { CommentEditor } from './CommentEditor';
import { SideCards } from './SideCards';
import styles from './Comment.module.css';

/** The card's own open NEW draft that sits on this row (its place, as the editor's heading and `CardTabs` need it). */
export interface CardDraftHere {
  side: DiffSide;
  line: number;
  startLine: number | null;
}

interface Props {
  sessionId: number;
  /** The card's file: the `cardTabs` key's path (the same key the diff's own copy of the line uses). */
  path: string;
  card: PeekCardRef;
  /** The card row the comments sit under. */
  row: DiffRow;
  comments: CardLineComments;
  /** `'split'`: both halves, laid on the line's columns. Otherwise the Unified line this sits under: a `-` line
   * (`'left'`) draws only the base side, a `+` line (`'right'`) the head side, and a context / whitespace line
   * (`'both'`) the base then the head, with side marks. */
  layout: 'split' | 'left' | 'right' | 'both';
  /** The line's `grid-template-columns` (Split only: the halves line up with its number / text columns). */
  columns: string;
  signs: boolean;
  headMatches: boolean;
  /** The card's file's rows (`FileDiff.rows`): what a thread's suggestion block and a question's range read. A stable reference. */
  fileRows: readonly DiffRow[];
  post: { enabled: boolean; held: boolean } | undefined;
  /** What a new draft's editor offers here, and whether the Comments tab exists (the diff's own `commentModes` / `commentTab`). */
  modes: CommentModes;
  commentTab: boolean;
  /** `c` is on: the tabs' 0-count buttons are gone like the diff's (the cards were hidden with it). */
  hidden: boolean;
  draft: CardDraftHere | null;
}

/**
 * The comment bundle under one line of a peek card (docs/design.md §10 "カードの行へのコメント"): the same
 * `SideCards` the diff's `comments` items use, laid out the same way (`.half` on the line's own columns in Split, one
 * stack in Unified), plus the card's own new draft's editor, in the bundle of the draft's side (inside the tabs when
 * they are drawn — the diff's `cardTabsShown`). Memoized on stable props, so typing in a draft (the store's text, read
 * by the editor alone) or hovering elsewhere in the card redraws none of the other lines.
 */
export const CardLineCommentsView = memo(function CardLineCommentsView({
  sessionId,
  path,
  card,
  row,
  comments,
  layout,
  columns,
  signs,
  headMatches,
  fileRows,
  post,
  modes,
  commentTab,
  hidden,
  draft,
}: Props) {
  const position = draft ? draftPositionLabel(draft.side, draft.line, draft.startLine) : '';
  const side = (s: 'left' | 'right', mark?: UnifiedSideMark) => {
    const threads = s === 'left' ? comments.left : comments.right;
    const questions = s === 'left' ? comments.leftQuestions : comments.rightQuestions;
    const editorHere = draft?.side === s;
    if (threads.length === 0 && questions.length === 0 && !editorHere) return null;
    const newDraft = hidden ? undefined : { path, anchor: cardTabAnchor(threads, questions), commentTab, modes, card };
    const editorInTabs = editorHere && newDraft !== undefined && cardTabsShown(threads.length, questions.length, newDraft);
    const cards = (
      <>
        <SideCards
          sessionId={sessionId}
          tabKey={cardTabKey(path, s, row[s]?.number ?? 0)}
          threads={threads}
          questions={questions}
          headMatches={headMatches}
          rows={fileRows}
          cardClass={s === 'left' ? styles.inlineLeft : styles.inlineRight}
          sideMark={mark}
          newDraft={newDraft}
          editor={editorInTabs ? <CommentEditor sessionId={sessionId} position={position} side={s} placement="inline" rows={fileRows} showRangeHint sideMark={mark} modes={modes} bare /> : undefined}
          post={post}
          peekCard={card}
        />
        {editorHere && !editorInTabs && <CommentEditor sessionId={sessionId} position={position} side={s} placement="inline" rows={fileRows} showRangeHint sideMark={mark} modes={modes} />}
      </>
    );
    return layout === 'split' ? (
      <div key={s} className={styles.bundle} style={{ gridColumn: commentHalfSpan(s, signs) }}>
        {cards}
      </div>
    ) : (
      <Fragment key={s}>{cards}</Fragment>
    );
  };
  if (layout === 'split') {
    const left = side('left');
    const right = side('right');
    if (left === null && right === null) return null;
    return (
      <div className={styles.half} style={{ gridTemplateColumns: columns }}>
        {left}
        {right}
      </div>
    );
  }
  const hasLeft = comments.left.length > 0 || comments.leftQuestions.length > 0 || draft?.side === 'left';
  // Under a `-` / `+` line the line tells the side; under the one line of a context / whitespace row the chips do.
  const marks = unifiedSideMarks(layout === 'both', hasLeft);
  const shown = layout === 'both' ? (['left', 'right'] as const) : ([layout] as const);
  const parts = shown.map((s) => side(s, s === 'left' ? marks.left : marks.right));
  if (parts.every((p) => p === null)) return null;
  return <div className={styles.unified}>{parts}</div>;
});
