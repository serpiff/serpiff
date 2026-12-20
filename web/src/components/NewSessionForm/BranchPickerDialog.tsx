// The branch picker (Issue #49, docs/design.md §1 「ブランチピッカー」): a
// dialog opened from `NewSessionForm`'s Branch name field (Target = Local
// branch; a button dressed as an input, Issue #494), listing the newest
// local branches so the name need not be typed. Its input filters the list
// as you type, and Enter / `OK` use whatever was typed — for a branch older
// than the list (docs/design.md §1 「ピッカーの開き方」). Same shell, mounting and focus handling as
// `PullRequestPickerDialog` (see its top-of-file doc): mounted by the form
// only while open, so `useBranchPicker`'s `refetchOnMount: 'always'` means a
// fresh list on every open.

import { useRef, useState } from 'react';

import { useBranchPicker } from '../../api/queries';
import type { BranchPickerEntry } from '../../api/types';
import { useT } from '../../i18n';
import { relativeTime } from '../../lib/relativeTime';
import { Dialog } from '../Dialog/Dialog';
import { Badge } from '../Badge/Badge';
import styles from './BranchPickerDialog.module.css';
import { filterBranches } from './pickerFilter';
import { PickerQueryForm } from './PickerQueryForm';

function BranchRow({ entry, asChoice, onSelect }: { entry: BranchPickerEntry; asChoice: boolean; onSelect: () => void }) {
  const t = useT();
  const existing = entry.session_id !== null;
  return (
    <button
      type="button"
      className={`${styles.row} ${existing ? styles.rowExisting : ''}`}
      onClick={onSelect}
      title={entry.subject}
      aria-label={`${t(existing && !asChoice ? 'newSession.branchPicker.rowOpen' : 'newSession.branchPicker.rowUse', {
        name: entry.name,
        subject: entry.subject,
      })}${entry.worktree ? t('newSession.branchPicker.rowWorktree', { path: entry.worktree.display_path }) : ''}`}
    >
      <span className={styles.line}>
        <span className={styles.name}>{entry.name}</span>
        <span className={styles.time}>{relativeTime(entry.committed_at, t)}</span>
        {existing && (
          <Badge look="outline" tone="muted" aria-hidden="true">
            {t('newSession.picker.created')}
          </Badge>
        )}
      </span>
      <span className={styles.line}>
        <span className={styles.subject}>{entry.subject}</span>
        {entry.worktree && (
          <span className={styles.worktree} title={entry.worktree.path}>
            <span aria-hidden="true">⎇</span> {entry.worktree.display_path}
          </span>
        )}
      </span>
    </button>
  );
}

interface Props {
  /** Always defined in practice: the field that opens this is disabled
   * without a repo. */
  repoId: number;
  /** The input's first value: the form's current name, or the character
   * typed on the field that opened this. */
  initialQuery: string;
  /** Select the initial value on open, instead of leaving the cursor after
   * it (a typed character). */
  selectAll: boolean;
  /** Closed with nothing chosen (Escape, backdrop click, ×). */
  onClose: () => void;
  /** A row with no session was picked, or Enter / `OK` confirmed the typed
   * name (`''`: it was emptied) — the caller fills the form in and closes.
   * `via` tells them apart: the caller treats only a row as a fresh choice. */
  onSubmit: (name: string, via: 'row' | 'input') => void;
  /** A row that already has a session was picked — the caller opens it. */
  onOpenSession: (sessionId: number) => void;
  /** Every row is a plain choice of its branch (`onSubmit`), also one that has a session: the
   * Develop mode's Base field picks a start point, it opens nothing (docs/design.md §59). */
  rowsAreChoices?: boolean;
}

export function BranchPickerDialog({
  repoId,
  initialQuery,
  selectAll,
  onClose,
  onSubmit,
  onOpenSession,
  rowsAreChoices = false,
}: Props) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const picker = useBranchPicker(repoId);
  const [query, setQuery] = useState(initialQuery);

  // The input, not the dialog: the first thing to do here is type. Looked up when the focus is taken.
  const firstFocus = () => {
    const input = inputRef.current;
    if (input) {
      input.focus();
      if (selectAll) input.select();
      else input.setSelectionRange(input.value.length, input.value.length);
    }
    return input;
  };

  function handleSelect(entry: BranchPickerEntry) {
    if (entry.session_id !== null && !rowsAreChoices) {
      onOpenSession(entry.session_id);
    } else {
      onSubmit(entry.name, 'row');
    }
  }

  const data = picker.data;
  const typed = query.trim();
  const shown = data ? filterBranches(data.branches, query) : [];
  return (
    <Dialog title={t('newSession.branchPicker.title')} size="sm" isolateKeys initialFocus={firstFocus} onClose={onClose}>
      <div className={styles.body}>
        <PickerQueryForm
          inputRef={inputRef}
          value={query}
          onChange={setQuery}
          ariaLabel={t('newSession.branchPicker.filterAria')}
          placeholder={t('newSession.branchName')}
          canSubmit
          onSubmit={() => onSubmit(typed, 'input')}
        />
        {picker.isError ? (
          <span className={styles.hint} role="status">
            {t('newSession.branchPicker.loadFailed')}
          </span>
        ) : data ? (
          data.branches.length === 0 && typed === '' ? (
            <span className={styles.hint} role="status">
              {t('newSession.branchPicker.none')}
            </span>
          ) : shown.length === 0 ? (
            <span className={styles.hint} role="status">
              {t('newSession.branchPicker.noMatches', { typed })}
            </span>
          ) : (
            <div className={styles.picker}>
              <div className={styles.label}>
                {typed === '' && data.total > data.branches.length
                  ? t('newSession.picker.sectionCount', {
                      label: t('newSession.branchPicker.recent'),
                      n: data.branches.length,
                      total: data.total,
                    })
                  : t('newSession.branchPicker.recent')}
              </div>
              {shown.map((entry) => (
                <BranchRow key={entry.name} entry={entry} asChoice={rowsAreChoices} onSelect={() => handleSelect(entry)} />
              ))}
            </div>
          )
        ) : (
          <span className={styles.hint} role="status">
            {t('newSession.branchPicker.loading')}
          </span>
        )}
      </div>
    </Dialog>
  );
}
