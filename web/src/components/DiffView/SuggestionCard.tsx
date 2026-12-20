import { memo, useEffect, useRef, useState } from 'react';

import { useUnsentWork } from '../../lib/unsentWork';
import { useAcceptSuggestion, usePutSuggestionState, useSettings, useSuggestionBusy } from '../../api/queries';
import type { Suggestion } from '../../api/types';
import { useT } from '../../i18n';
import { draftPositionLabel } from '../../lib/comments';
import { isMac } from '../../lib/platform';
import { suggestionErrorMessage, type SuggestionAction } from '../../lib/suggestions';
import type { UnifiedSideMark } from '../../lib/unified';
import { useEmojiCompletion } from '../EmojiCompletion/useEmojiCompletion';
import { SuggestionHtml } from '../Markdown/SuggestionHtml';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextArea } from '../Field/TextArea';
import { Badge } from '../Badge/Badge';
import styles from './Comment.module.css';

interface Props {
  sessionId: number;
  suggestion: Suggestion;
  /** Whether the session can post to GitHub: a `pull_request` session.
   * `local_branch` has no Accept (and so no Edit — Edit only leads to an
   * Accept); only Deny is left (docs/design.md §24 "Accept / Deny"). */
  canAccept: boolean;
  /** The `base` / `head` chip of a Unified card whose column alone doesn't
   * tell its side — same prop `ThreadCard` has. */
  sideMark?: UnifiedSideMark;
}

/**
 * One of Claude's suggestions on the diff (Issue #347, docs/design.md §24
 * "画面"): a `.card` with a dashed `--ai` border and the `✦ Claude` label,
 * so it can't be taken for a Pending thread. Accept posts it as a Pending
 * comment (the card then disappears: the suggestion is `accepted`, and the
 * new thread shows in its place); Edit swaps the body for a textarea and
 * Accepts the edited text; Deny keeps the row (`denied`) and removes the
 * card.
 *
 * The body is `body_html`, the server's suggestion-only rendering — never
 * Shiki, nothing clickable. Edit's text lives in this component's own state,
 * not the store's `commentDraft` (that is the one line-comment editor, a
 * different thing).
 */
export const SuggestionCard = memo(function SuggestionCard({ sessionId, suggestion, canAccept, sideMark }: Props) {
  const t = useT();
  const accept = useAcceptSuggestion(sessionId, suggestion.id);
  const setState = usePutSuggestionState(sessionId, suggestion.id);
  // Also true while the sidebar row's Accept / Deny, or Accept all, is going.
  const busy = useSuggestionBusy(sessionId, suggestion.id);
  // Whether Accept will put the AI heading on the body (docs/design.md §24).
  const aiHeading = useSettings().data?.suggestion_ai_heading === true;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(suggestion.body);
  // What failed, worded when drawn (`suggestionErrorMessage` is `null` for "not an error").
  const [failure, setFailure] = useState<{ action: SuggestionAction; err: unknown } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const emoji = useEmojiCompletion(textareaRef, text);
  // An edit that was changed and is not empty is lost with the page (§107).
  useUnsentWork(editing && text !== suggestion.body && text.trim() !== '');

  useEffect(() => {
    if (editing) textareaRef.current?.focus({ preventScroll: true });
  }, [editing]);

  const canSubmitEdit = !busy && text.trim().length > 0;
  const error = failure === null ? null : suggestionErrorMessage(failure.action, failure.err, t);

  function onError(err: unknown, action: 'accept the suggestion' | 'deny the suggestion') {
    setFailure({ action, err });
  }

  function doAccept(body?: string) {
    setFailure(null);
    accept.mutate(
      { body },
      {
        onSuccess: () => setEditing(false),
        onError: (err) => onError(err, 'accept the suggestion'),
      },
    );
  }

  function doDeny() {
    setFailure(null);
    setState.mutate(
      { state: 'denied' },
      { onError: (err) => onError(err, 'deny the suggestion') },
    );
  }

  function closeEditor() {
    setEditing(false);
    setText(suggestion.body);
    setFailure(null);
  }

  return (
    <div className={`${styles.card} ${styles.suggestionCard}`} data-suggestion-id={suggestion.id}>
      <div className={styles.chead}>
        <span className={styles.aiLabel}>{t('diff.suggestion.label')}</span>
        {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
        <span className={styles.pos}>{draftPositionLabel(suggestion.side, suggestion.line, suggestion.start_line)}</span>
        {suggestion.contains_link && <Badge look="outline" tone="danger">{t('common.containsLink')}</Badge>}
        {!editing && (
          <ButtonRow className={styles.suggestionActions}>
            <Button size="sm" disabled={busy} onClick={doDeny}>
              {t('common.deny')}
            </Button>
            {canAccept && (
              <Button size="sm" disabled={busy} onClick={() => setEditing(true)}>
                {t('common.edit')}
              </Button>
            )}
            {canAccept && (
              <Button variant="primary" tone="ai" size="sm" disabled={busy} onClick={() => doAccept()}>
                {t('common.accept')}
              </Button>
            )}
          </ButtonRow>
        )}
      </div>
      {editing ? (
        <>
          <TextArea
            ref={textareaRef}
            className={styles.textarea}
            value={text}
            {...emoji.textareaProps}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (emoji.onKeyDown(e)) return;
              if (e.key === 'Escape') {
                e.stopPropagation();
                closeEditor();
              } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                if (canSubmitEdit) doAccept(text);
              }
            }}
          />
          {emoji.popup}
          {aiHeading && <div className={styles.ebarHint}>{t('diff.suggestion.aiHeading')}</div>}
          <ButtonRow
            className={styles.ebar}
            start={<span className={styles.ebarHint}>{t('diff.hint.accept', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}
          >
            <Button size="sm" onClick={closeEditor}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" tone="ai" size="sm" disabled={!canSubmitEdit} onClick={() => doAccept(text)}>
              {t('common.accept')}
            </Button>
          </ButtonRow>
        </>
      ) : (
        <SuggestionHtml html={suggestion.body_html} className={styles.suggestionBody} />
      )}
      {error !== null && <div className={`${styles.eline} ${styles.elineDanger}`}>{error}</div>}
    </div>
  );
});
