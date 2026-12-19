import { useRef, useState } from 'react';

import { useT } from '../../i18n';
import type { NoteLineState } from '../../lib/worktreeNoteLines';
import { noteRangeLabel } from '../../lib/worktreeNotes';
import type { Note } from '../../lib/worktreeNotes';
import { removeNotes, updateNoteBody } from '../../lib/worktreeNotesStore';
import { Badge } from '../Badge/Badge';
import { Button } from '../Button/Button';
import { NoteBodyEditor } from '../DiffView/NoteBodyEditor';
import { IconButton } from '../IconButton/IconButton';
import { EditIcon } from '../Icons/EditIcon';
import { JumpIcon } from '../Icons/JumpIcon';
import { TrashIcon } from '../Icons/TrashIcon';
import { Popover } from '../Popover/Popover';
import styles from './DevelopNotes.module.css';

interface Props {
  sessionId: number;
  /** The worktree's notes, in the order they were written. */
  notes: readonly Note[];
  /** Whether each note's lines still read as they did (`useNoteStates`). */
  states: ReadonlyMap<string, NoteLineState>;
  onJump: (note: Note) => void;
}

/**
 * `Notes N ▾` on the changes' band and the list it opens (docs/design.md §103 「メモ」): one row per note, in the order written, with its place, the start
 * of its text, and jump / edit / delete. A note whose lines changed is not under a line any more; here it says `Lines changed` and can
 * still be sent, edited or deleted.
 */
export function DevelopNotes({ sessionId, notes, states, onJump }: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  // The last note went (sent or deleted): nothing to list.
  if (notes.length === 0 && open) setOpen(false);
  return (
    <>
      <Button ref={anchorRef} size="sm" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {t('develop.notes.button', { n: notes.length })} ▾
      </Button>
      {open && (
        <Popover anchorRef={anchorRef} role="dialog" aria-label={t('develop.notes.list')} onClose={() => setOpen(false)}>
          <ul className={styles.list}>
            {notes.map((note) => (
              <NoteRow
                key={note.id}
                sessionId={sessionId}
                note={note}
                changed={states.get(note.id) === 'changed'}
                onJump={() => {
                  setOpen(false);
                  onJump(note);
                }}
              />
            ))}
          </ul>
        </Popover>
      )}
    </>
  );
}

function NoteRow({ sessionId, note, changed, onJump }: { sessionId: number; note: Note; changed: boolean; onJump: () => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const place = `${note.path}:${noteRangeLabel(note)}`;
  return (
    <li className={styles.item} data-note-id={note.id}>
      <div className={styles.head}>
        <span className={styles.place} title={place}>
          <bdi>{place}</bdi>
        </span>
        {note.range !== null && (
          <Badge look="soft" title={t('develop.notes.writtenIn')}>
            {t(note.range === 'unpushed' ? 'develop.changes.range.unpushed' : 'develop.changes.range.branch')}
          </Badge>
        )}
        {changed && (
          <Badge look="outline" tone="changed">
            {t('develop.notes.linesChanged')}
          </Badge>
        )}
        <span className={styles.actions}>
          <IconButton size={20} onClick={onJump} label={t('develop.notes.jump')}>
            <JumpIcon />
          </IconButton>
          <IconButton size={20} onClick={() => setEditing(true)} disabled={editing} label={t('develop.notes.editNote')}>
            <EditIcon />
          </IconButton>
          <IconButton size={20} tone="danger" onClick={() => removeNotes(sessionId, [note.id])} label={t('develop.notes.deleteNote')}>
            <TrashIcon />
          </IconButton>
        </span>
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
        <p className={styles.preview} title={note.body}>
          {note.body.split('\n')[0]}
        </p>
      )}
    </li>
  );
}
