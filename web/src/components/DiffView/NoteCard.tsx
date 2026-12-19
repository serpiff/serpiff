import { memo, useState } from 'react';

import { useT } from '../../i18n';
import { removeNotes, updateNoteBody } from '../../lib/worktreeNotesStore';
import { noteRangeLabel } from '../../lib/worktreeNotes';
import type { Note } from '../../lib/worktreeNotes';
import type { UnifiedSideMark } from '../../lib/unified';
import { Badge } from '../Badge/Badge';
import { IconButton } from '../IconButton/IconButton';
import { EditIcon } from '../Icons/EditIcon';
import { TrashIcon } from '../Icons/TrashIcon';
import { NoteBodyEditor } from './NoteBodyEditor';
import styles from './Comment.module.css';

/**
 * A note for Claude under its line (docs/design.md §103 「メモ」): a `.card` with a solid `--ai` rule on the left like a question's (§41), the
 * heading `✦ Note · R12-R14` and edit / delete buttons, and the text as it was written. Editing happens in the card.
 */
export const NoteCard = memo(function NoteCard({ sessionId, note, sideMark }: { sessionId: number; note: Note; sideMark?: UnifiedSideMark }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  return (
    <div className={`${styles.card} ${styles.questionCard}`} data-note-id={note.id}>
      <div className={styles.chead}>
        <span className={styles.aiLabel}>{t('develop.notes.label')}</span>
        <span className={styles.pos}>
          {' · '}
          {noteRangeLabel(note)}
        </span>
        {sideMark && <Badge look="soft" mono>{sideMark}</Badge>}
        {!editing && (
          <span className={styles.cact}>
            <IconButton size={20} onClick={() => setEditing(true)} label={t('develop.notes.editNote')}>
              <EditIcon />
            </IconButton>
            <IconButton size={20} tone="danger" onClick={() => removeNotes(sessionId, [note.id])} label={t('develop.notes.deleteNote')}>
              <TrashIcon />
            </IconButton>
          </span>
        )}
      </div>
      {editing ? (
        <NoteBodyEditor
          initial={note.body}
          onSave={(body) => {
            if (updateNoteBody(sessionId, note.id, body)) setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <div className={styles.qtext}>{note.body}</div>
      )}
    </div>
  );
});
