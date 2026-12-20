import { useRef, useState } from 'react';

import type { DiffRow, DiffSide } from '../../api/types';
import { useT } from '../../i18n';
import { isMac } from '../../lib/platform';
import type { UnifiedSideMark } from '../../lib/unified';
import { diffLineAt, snapshotNoteRange } from '../../lib/worktreeNoteLines';
import { noteBodyBytes, noteBodyOk, noteRangeLabel, NOTE_BODY_MAX_BYTES, quoteOf } from '../../lib/worktreeNotes';
import type { NoteSide } from '../../lib/worktreeNotes';
import { useWorktreeNotes } from '../../lib/worktreeNotesContext';
import { sendDevelopNotes } from '../../lib/worktreeNotesSend';
import { addNote } from '../../lib/worktreeNotesStore';
import { useAppStore } from '../../store';
import { Badge } from '../Badge/Badge';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { useEmojiCompletion } from '../EmojiCompletion/useEmojiCompletion';
import { TextArea } from '../Field/TextArea';
import { useFocusOnOpen } from './useFocusOnOpen';
import styles from './Comment.module.css';

interface Props {
  sessionId: number;
  /** The file's diff rows, where the draft is on a diff: what the quote is read from. */
  rows?: readonly DiffRow[];
  /** The lines of the full-file text, where the draft is on one (`lines[0]` is line 1). */
  lines?: readonly string[];
  /** The draft's line is not on screen (a refresh took it away): `Add` and `Send` wait, and this takes the hint's place. */
  disabledHint?: string;
  /** The line is real but not drawn now (a folded declaration): only the hint changes. */
  infoHint?: string;
  placement?: 'inline' | 'tail';
  side?: DiffSide;
  sideMark?: UnifiedSideMark;
  bare?: boolean;
}

/**
 * The editor of a new note for Claude (docs/design.md §103 「メモ」), drawn where a comment's would be (`CommentEditor` hands a note's draft here): the
 * heading `✦ Note · R12-R14`, no tabs, and `Cancel` / `Add` (⌘↵: it is kept for later) / `Send` (it and the notes kept so far go to the
 * chat now). The draft is the store's one `commentDraft`, so its text and range survive the row scrolling away, like a comment's.
 */
export function NoteEditor({ sessionId, rows, lines, disabledHint, infoHint, placement, side, sideMark, bare = false }: Props) {
  const t = useT();
  const draft = useAppStore((s) => s.commentDraft);
  const setText = useAppStore((s) => s.setCommentDraftText);
  const close = useAppStore((s) => s.closeCommentDraft);
  const notes = useWorktreeNotes();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const emoji = useEmojiCompletion(textareaRef, draft?.text ?? '');
  const [failed, setFailed] = useState(false);
  useFocusOnOpen(textareaRef, draft?.openedNonce);
  if (!draft || draft.subject !== 'line' || draft.noteSurface === undefined) return null;

  const noteSide: NoteSide = draft.noteSurface === 'diff' ? draft.side : 'file';
  const place = noteRangeLabel({ side: noteSide, line: draft.line, startLine: draft.startLine });
  // A left draft started in `Unpushed` while the pull request is gone is drawn in Branch and held: only Cancel works (its lines are of a base that cannot be chosen).
  const held = draft.side === 'left' && draft.noteSurface === 'diff' && draft.noteRange === 'unpushed' && notes?.unpushedGone === true;
  const hint = held ? t('develop.notes.unpushedGone') : disabledHint;
  const ok = noteBodyOk(draft.text) && hint === undefined;
  const tooLong = noteBodyBytes(draft.text) > NOTE_BODY_MAX_BYTES;

  function lineAt(n: number): string | undefined {
    if (noteSide === 'file') return lines?.[n - 1];
    if (rows === undefined || (noteSide !== 'left' && noteSide !== 'right')) return undefined;
    return diffLineAt(rows, noteSide)(n);
  }

  // The draft becomes a note, and the editor goes (a refused one stays: nothing is lost).
  function add(): boolean {
    if (!draft || draft.subject !== 'line' || !ok) return false;
    const start = draft.startLine ?? draft.line;
    const note = addNote(sessionId, {
      path: draft.path,
      side: noteSide,
      line: draft.line,
      startLine: draft.startLine,
      // A diff note keeps the range its draft was opened in (its left side is that range's base), whatever is shown by now; a full file has none.
      range: noteSide === 'file' ? null : (draft.noteRange ?? snapshotNoteRange(notes?.range ?? 'branch')),
      body: draft.text,
      quote: quoteOf(start, draft.line, lineAt),
    });
    if (note === null) {
      setFailed(true);
      return false;
    }
    close();
    return true;
  }
  const sideClass =
    !bare && placement && side
      ? placement === 'inline'
        ? side === 'left'
          ? styles.inlineLeft
          : styles.inlineRight
        : side === 'left'
          ? styles.tailLeft
          : styles.tailRight
      : '';
  const chat = notes?.chatName ?? '';

  return (
    <div className={bare ? styles.bareEditor : `${styles.card} ${sideClass}`} data-note-editor>
      <div className={styles.chead}>
        <span className={styles.aiLabel}>{t('develop.notes.label')}</span>
        <span className={styles.pos}>
          {' · '}
          {place}
        </span>
        {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
      </div>
      <TextArea
        ref={textareaRef}
        className={styles.textarea}
        value={draft.text}
        placeholder={t('develop.notes.placeholder')}
        {...emoji.textareaProps}
        onChange={(e) => {
          setFailed(false);
          setText(e.target.value);
        }}
        onKeyDown={(e) => {
          if (emoji.onKeyDown(e)) return;
          if (e.key === 'Escape') {
            e.stopPropagation();
            close();
          } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            add();
          }
        }}
      />
      {emoji.popup}
      {(tooLong || failed) && <div className={`${styles.eline} ${styles.elineWarn}`}>{t('develop.notes.tooLong')}</div>}
      {!tooLong && !failed && <div className={styles.rangeHint}>{t('diff.editor.rangeHint')}</div>}
      <ButtonRow
        className={styles.ebar}
        start={<span className={styles.ebarHint}>{hint ?? infoHint ?? t('develop.notes.hint', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}
      >
        <Button size="sm" onClick={close}>
          {t('common.cancel')}
        </Button>
        <Button size="sm" variant="primary" disabled={!ok} onClick={() => void add()}>
          {t('develop.notes.add')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          tone="ai"
          disabled={!ok}
          title={t('develop.notes.sendNowTitle', { chat })}
          onClick={() => {
            // Added first, then everything goes: what was kept and this one.
            if (add()) sendDevelopNotes(sessionId);
          }}
        >
          {t('develop.notes.sendNow')}
        </Button>
      </ButtonRow>
    </div>
  );
}
