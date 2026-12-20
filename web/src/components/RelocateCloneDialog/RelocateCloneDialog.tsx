// Locating a repository's moved clone (Issue #356, docs/design.md §1「clone の
// 付け替え」): `POST /api/repos/{id}/relocate`. Opened from the `Clone missing`
// mark on a session-list repo header and from `SessionUnavailable`'s
// `Locate clone…`.
//
// The shell, Escape / Tab, the focus and the "no close while in flight" guard (`busy`) are `Dialog`'s
// (docs/design.md §48); the path field is the same
// `DirectoryPathInput` with its Browse button.

import { useRef, useState } from 'react';

import { useQueryClient } from '@tanstack/react-query';

import { ApiError, getGitToplevel } from '../../api/client';
import { keys, useRelocateRepo } from '../../api/queries';
import type { RepoRecord } from '../../api/types';
import { useT } from '../../i18n';
import { errorMarkText, errorOrKey } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { Dialog } from '../Dialog/Dialog';
import { DirectoryPathInput } from '../NewSessionForm/DirectoryPathInput';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import styles from '../NewSessionForm/NewRepositoryDialog.module.css';

interface Props {
  /** The repository whose clone is missing (`display_path` is where it was). */
  repo: Pick<RepoRecord, 'id' | 'owner' | 'name' | 'display_path'>;
  /** Closed without relocating (Escape, backdrop, ×, Cancel). */
  onClose: () => void;
}

export function RelocateCloneDialog({ repo, onClose }: Props) {
  const t = useT();
  const pathInputRef = useRef<HTMLInputElement>(null);
  const relocate = useRelocateRepo();
  const queryClient = useQueryClient();

  const [path, setPath] = useState('');
  const [error, setError] = useState<ErrorMark | null>(null);

  /** Every way out without submitting; a no-op while the request is in flight. */
  function requestClose() {
    if (relocate.isPending) return;
    onClose();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (relocate.isPending) return;
    setError(null);
    const trimmed = path.trim();
    if (trimmed.length === 0) {
      setError({ key: 'common.enterRepoPath' });
      return;
    }
    try {
      await relocate.mutateAsync({ repoId: repo.id, path: trimmed });
    } catch (err) {
      // The server's message as is (not a clone, wrong repository, ...),
      // except for a path that is another row: say what to do about it.
      const other =
        err instanceof ApiError && err.existingRepoId !== undefined
          ? queryClient.getQueryData<RepoRecord[]>(keys.repos())?.find((r) => r.id === err.existingRepoId)
          : undefined;
      if (other) {
        setError({
          key: 'relocateClone.alreadyRegistered',
          params: { name: `${other.owner}/${other.name}`, path: other.display_path },
        });
        return;
      }
      setError(errorOrKey(err, 'relocateClone.failed'));
      return;
    }
    onClose();
  }

  const label = `${repo.owner}/${repo.name}`;
  return (
    <Dialog
      title={t('relocateClone.title', { label })}
      size="sm"
      busy={relocate.isPending}
      initialFocus={pathInputRef}
      // Drawn inside the session panel, whose own keydown handler (Arrow / Enter navigation) would
      // otherwise see this input's keys.
      isolateKeys
      onClose={onClose}
    >
      <form className={styles.form} onSubmit={handleSubmit}>
        <div className={styles.field}>
          <div className={styles.note}>{t('relocateClone.wasAt', { path: repo.display_path })}</div>
          <DirectoryPathInput
            id="rcd-path"
            aria-label={t('common.localClonePath')}
            inputRef={pathInputRef}
            placeholder={t('common.repoPathPlaceholder')}
            value={path}
            onChange={setPath}
            onPickError={setError}
            onPicked={async (picked) => {
              // Snap to the top level, as the server does when validating.
              const { toplevel } = await getGitToplevel(picked);
              if (toplevel === null) {
                return { error: { key: 'common.notInGitRepo', params: { path: picked } } };
              }
              return { path: toplevel };
            }}
          />
        </div>

        {error && <div className={styles.error}>{errorMarkText(t, error)}</div>}

        <ButtonRow className={styles.actions}>
          <Button onClick={requestClose} disabled={relocate.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={relocate.isPending}>
            {t('relocateClone.locate')}
          </Button>
        </ButtonRow>
      </form>
    </Dialog>
  );
}
