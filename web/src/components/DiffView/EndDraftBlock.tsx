import { useCallback, useEffect, useRef, type RefObject } from 'react';

import { useT } from '../../i18n';
import { draftLostHint } from '../../lib/draftHints';
import { draftPositionLabel, filePositionLabel } from '../../lib/comments';
import type { LostDraftKind } from '../../lib/lostDraft';
import { alignUnlessVisible } from '../../lib/scrollReveal';
import { useAppStore } from '../../store';
import { CommentEditor } from './CommentEditor';
import commentStyles from './Comment.module.css';
import styles from './DiffView.module.css';

/**
 * The editor of a draft whose file is not in the diff (docs/design.md §16 "送り先が消えた下書き", Issue #1580), at the end of the whole
 * diff after the last file: a new comment, a reply or an edit, on a line or on the file. Submit is off (the note says why, by `kind`),
 * Cancel works. No tabs, range hint or Suggest change. Asked for again (a "+" pressed elsewhere that keeps the draft) it scrolls
 * itself under the header, unless it is in view.
 */
export function EndDraftBlock({
  sessionId,
  kind,
  scrollElRef,
  headerHeight,
}: {
  sessionId: number;
  kind: LostDraftKind | 'file';
  scrollElRef: RefObject<HTMLDivElement | null>;
  headerHeight: number;
}) {
  const t = useT();
  const draft = useAppStore((s) => s.commentDraft);
  const rootRef = useRef<HTMLDivElement>(null);
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopRef.current?.(), []);
  const reveal = useCallback(() => {
    stopRef.current?.();
    stopRef.current = alignUnlessVisible(scrollElRef, () => rootRef.current?.querySelector<HTMLElement>('[data-file-draft]') ?? null, headerHeight);
  }, [scrollElRef, headerHeight]);
  if (!draft) return null;
  const position = draft.subject === 'file' ? filePositionLabel(t) : draftPositionLabel(draft.side, draft.line, draft.startLine);
  return (
    <div className={styles.endDraft} ref={rootRef} data-end-draft="">
      <div className={`${commentStyles.tailHead} ${commentStyles.fileCommentsHead}`}>
        <b className={commentStyles.tailCount}>{draft.path}</b>
      </div>
      <div className={`${commentStyles.tailBody} ${commentStyles.tailBodyUnified}`}>
        <div className={commentStyles.tailLeft} data-file-draft="">
          <CommentEditor sessionId={sessionId} position={position} disabledHint={draftLostHint(kind, t)} onOpen={reveal} spendOnMount bare />
        </div>
      </div>
    </div>
  );
}
