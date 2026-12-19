// Registering a repository (Issue #159, docs/design.md §1 "リポジトリの登録"):
// split out of `NewSessionForm`'s own Create flow, which used to call
// `POST /api/repos` then `POST /api/sessions` back to back — that forced
// picking a PR number/branch name before a repo could even be registered,
// and blocked the PR picker (Issue #81) on an unregistered repo entirely.
// The server was already two separate routes; only the web flow (and the
// 409 response, `ApiError.existingRepoId` — handled below in this dialog's
// own `handleSubmit`, not `useRegisterRepo` itself) needed to change.
// (The 409's refetch of `repos` — the server may have followed an origin
// rename, Issue #402 — is `registerRepoMutationOptions`' `onError`.)
//
// The shell, Escape / Tab, the focus and the "no close while in flight" guard (`busy`) are `Dialog`'s
// (docs/design.md §48).
//
// `Clone from URL` (Issue #1372, §78) is the other half: the server runs `git clone` as a job
// (`POST /api/repos/clone`), this dialog polls it, and a success is the same `onAdded(repoId)` as a
// registration. Closing the dialog (Escape, ×, the backdrop, unmount) while a job runs cancels it.

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError, getGitToplevel } from '../../api/client';
import { registerRepoMutationOptions, useRegisterRepo, useRepos } from '../../api/queries';
import { useT } from '../../i18n';
import {
  CLONE_POLL_MS,
  cancelClone,
  cloneDestination,
  cloneName,
  commonCloneParent,
  getCloneStatus,
  lastLine,
  loadCloneParent,
  saveCloneParent,
  startClone,
} from '../../lib/cloneRepo';
import type { CloneStatus } from '../../lib/cloneRepo';
import { errorMarkText, errorOrKey } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { Dialog } from '../Dialog/Dialog';
import { DirectoryPathInput } from './DirectoryPathInput';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextInput } from '../Field/TextInput';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import styles from './NewRepositoryDialog.module.css';

interface Props {
  /** Closed with nothing registered (Escape, backdrop click, the ×
   * button, or Cancel) — distinct from `onAdded` below. */
  onClose: () => void;
  /** A repo is now registered and selected: either freshly created, or
   * (docs/design.md §1 409 section) already registered at this path —
   * either way the caller treats it as success and selects `repoId`. */
  onAdded: (repoId: number) => void;
}

type Mode = 'local' | 'url';
/** `starting`: the POST is out and the job is not known yet. `cancelling`: the Cancel button waits for the job's end. */
type ClonePhase = 'idle' | 'starting' | 'running' | 'cancelling';

/**
 * Mounted only while open (no `open` prop, as with `PullRequestPickerDialog`), from three places
 * (docs/design.md §1): `NewSessionForm`'s `+` beside Repository, the Develop mode's New worktree
 * dialog (`NewWorktreeDialog`, over it) and the Develop screen's empty state (`DevelopScreen`).
 *
 * Escape is `Dialog`'s capture-phase listener: this dialog can be opened from `SessionPanelInline`'s or
 * `SessionSwitcher`'s always-rendered `NewSessionForm`, both of which install their own *bubble*-phase
 * Escape listener that backs the whole form out to the list/closes the panel while `creating` is true;
 * `Dialog` stops the Escape first, so only the dialog closes (over the New worktree dialog too: only the
 * front-most modal acts on Escape, §48). While the request is in flight (`busy`)
 * Escape is still swallowed, and the close is skipped: a late 409 / success would otherwise call `onAdded`
 * after the user believed they had cancelled.
 *
 * A running clone is not `busy`: Escape closes the dialog at once and sends the cancel without waiting
 * for it (§78). Only the Cancel button waits, because a cancel that raced a registration answers
 * `succeeded` and the clone is then registered like any other.
 */
export function NewRepositoryDialog({ onClose, onAdded }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const pathInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const registerRepo = useRegisterRepo();
  const repos = useRepos();

  const [mode, setMode] = useState<Mode>('local');
  const [path, setPath] = useState('');
  const [error, setError] = useState<ErrorMark | null>(null);

  const [url, setUrl] = useState('');
  // `null` until the field is edited: the default (last used, else the most common parent) follows `repos` as it loads.
  const [parentEdit, setParentEdit] = useState<string | null>(null);
  const storedParent = useMemo(loadCloneParent, []);
  const parent = parentEdit ?? (storedParent !== '' ? storedParent : commonCloneParent(repos.data ?? []));
  const [phase, setPhase] = useState<ClonePhase>('idle');
  const [job, setJob] = useState<number | null>(null);
  const [progress, setProgress] = useState('');

  const jobRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  /** The dialog was closed (Escape, ×, backdrop) while a clone was running: nothing more is shown or selected. */
  const closingRef = useRef(false);
  const cancelSentRef = useRef(false);
  const settledRef = useRef(false);
  const parentUsedRef = useRef('');
  const latest = useRef({ onAdded, onClose });
  useEffect(() => {
    latest.current = { onAdded, onClose };
  });

  const active = phase !== 'idle';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Unmounted with a clone still running (the caller dropped the dialog): stop it.
      if (jobRef.current !== null && !settledRef.current) sendCancel(jobRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs only; `sendCancel` reads refs too
  }, []);

  // The Clone button goes disabled when a clone starts: the focus moves to Cancel (the next thing to do), and
  // back to the URL field when the clone ended without closing the dialog (a failure).
  const prevPhase = useRef<ClonePhase>('idle');
  useEffect(() => {
    if (phase === 'starting' || phase === 'running') cancelButtonRef.current?.focus();
    if (phase === 'idle' && prevPhase.current !== 'idle') urlInputRef.current?.focus();
    prevPhase.current = phase;
  }, [phase]);

  /** Sends the cancel once, without waiting (closing). A clone that was registered before the cancel took
   * effect answers `succeeded`: `settle` then keeps the parent and refreshes the repos, but selects nothing. */
  function sendCancel(id: number) {
    if (cancelSentRef.current) return;
    cancelSentRef.current = true;
    void cancelClone(id).then(settle, () => {});
  }

  /** The job ended (a poll, or the Cancel button's answer). Once. */
  async function settle(status: CloneStatus) {
    if (settledRef.current || status.state === 'running') return;
    if (status.state === 'succeeded' && status.repo_id !== null) {
      settledRef.current = true;
      saveCloneParent(parentUsedRef.current);
      // The repos list has the new repository before it is selected (see `registerRepoMutationOptions`).
      await registerRepoMutationOptions(qc).onSuccess();
      if (mountedRef.current && !closingRef.current) latest.current.onAdded(status.repo_id);
      return;
    }
    settledRef.current = true;
    if (!mountedRef.current || closingRef.current) return;
    if (status.state === 'cancelled' && cancelSentRef.current) {
      latest.current.onClose();
      return;
    }
    jobRef.current = null;
    setJob(null);
    setPhase('idle');
    setError(
      status.state === 'cancelled'
        ? { key: 'newSession.repoDialog.cloneCancelled' }
        : status.error !== null && status.error.trim() !== ''
          ? { raw: lastLine(status.error) }
          : { key: 'newSession.repoDialog.cloneFailed' },
    );
  }

  useEffect(() => {
    if (job === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const status = await getCloneStatus(job);
        if (stopped) return;
        setProgress(status.progress);
        if (status.state === 'running') timer = setTimeout(() => void tick(), CLONE_POLL_MS);
        else await settle(status);
      } catch (err) {
        if (stopped) return;
        // A network failure (`ApiError` status 0) or a 5xx is retried; a 4xx is final.
        if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
          // The job is gone (404: finished long ago and swept) or refused. If it was registered, the repos list
          // has it, so refresh the list and tell the user to look there.
          settledRef.current = true;
          jobRef.current = null;
          setJob(null);
          setPhase('idle');
          if (err.status === 404) {
            void registerRepoMutationOptions(qc).onSuccess();
            setError({ key: 'newSession.repoDialog.cloneLost' });
          } else setError(errorOrKey(err, 'newSession.repoDialog.cloneFailed'));
        } else timer = setTimeout(() => void tick(), CLONE_POLL_MS);
      }
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `settle` only reads refs and the stable setters
  }, [job]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmed = path.trim();
    if (trimmed.length === 0) {
      setError({ key: 'common.enterRepoPath' });
      return;
    }
    try {
      const repo = await registerRepo.mutateAsync({ path: trimmed });
      onAdded(repo.id);
    } catch (err) {
      // docs/design.md §1 409 section: an already-registered path is NOT
      // an error from this dialog's point of view — the caller selects the
      // existing repo and closes, same as a fresh registration.
      if (err instanceof ApiError && err.status === 409 && err.existingRepoId !== undefined) {
        onAdded(err.existingRepoId);
        return;
      }
      setError(errorOrKey(err, 'newSession.repoDialog.failed'));
    }
  }

  async function handleClone(e: React.FormEvent) {
    e.preventDefault();
    if (active) return;
    setError(null);
    const trimmedUrl = url.trim();
    const trimmedParent = parent.trim();
    if (trimmedUrl === '') {
      setError({ key: 'newSession.repoDialog.enterCloneUrl' });
      return;
    }
    if (trimmedParent === '') {
      setError({ key: 'newSession.repoDialog.enterCloneParent' });
      return;
    }
    parentUsedRef.current = trimmedParent;
    settledRef.current = false;
    cancelSentRef.current = false;
    setProgress('');
    setPhase('starting');
    let id: number;
    try {
      id = (await startClone(trimmedUrl, trimmedParent)).job;
    } catch (err) {
      if (!mountedRef.current) return;
      setPhase('idle');
      const name = cloneName(trimmedUrl);
      setError(
        err instanceof ApiError && err.status === 409 && err.code === 'path_exists'
          ? {
              key: 'newSession.repoDialog.clonePathExists',
              params: { path: err.displayPath ?? cloneDestination(trimmedParent, name ?? '') },
            }
          : errorOrKey(err, 'newSession.repoDialog.cloneFailed'),
      );
      return;
    }
    if (!mountedRef.current || closingRef.current) {
      // Closed while the job was being made: stop it as soon as it is known.
      cancelSentRef.current = true;
      void cancelClone(id).then(settle, () => {});
      return;
    }
    jobRef.current = id;
    setPhase('running');
    setJob(id);
  }

  /** Escape, ×, the backdrop: close now; a running clone is cancelled without waiting for the answer. */
  function handleClose() {
    if (active) {
      closingRef.current = true;
      if (jobRef.current !== null) sendCancel(jobRef.current);
    }
    onClose();
  }

  /** The Cancel button of `Clone from URL`: waits for the job's end, which may be a success that won the race. */
  async function handleCancel() {
    if (phase !== 'running' || jobRef.current === null) {
      handleClose();
      return;
    }
    const id = jobRef.current;
    cancelSentRef.current = true;
    setPhase('cancelling');
    try {
      await settle(await cancelClone(id));
    } catch (err) {
      // Settled meanwhile (the poll saw the end), or closed: nothing to take back.
      if (!mountedRef.current || settledRef.current) return;
      setPhase('running');
      cancelSentRef.current = false;
      setError(errorOrKey(err, 'newSession.repoDialog.cloneFailed'));
    }
  }

  const name = cloneName(url);
  const parentShown = parent.trim();
  const cloneBusy = phase === 'starting' || phase === 'running' || phase === 'cancelling';

  return (
    <Dialog
      title={t('newSession.newRepository')}
      size="sm"
      isolateKeys
      busy={registerRepo.isPending || phase === 'cancelling'}
      initialFocus={pathInputRef}
      onClose={handleClose}
    >
      <form className={styles.form} onSubmit={mode === 'local' ? handleSubmit : handleClone}>
        <SegmentedControl<Mode>
          aria-label={t('newSession.repoDialog.mode')}
          stretch
          value={mode}
          onChange={(m) => {
            setMode(m);
            setError(null);
          }}
          options={[
            { value: 'local', label: t('newSession.repoDialog.modeLocal'), disabled: active },
            { value: 'url', label: t('newSession.repoDialog.modeUrl'), disabled: active },
          ]}
        />

        {mode === 'local' ? (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="nrd-path">
              {t('common.localClonePath')}
            </label>
            <DirectoryPathInput
              id="nrd-path"
              inputRef={pathInputRef}
              placeholder={t('common.repoPathPlaceholder')}
              value={path}
              onChange={setPath}
              onPickError={setError}
              onPicked={async (picked) => {
                // Snap to the top level: registering resolves to it anyway
                // (docs/design.md §17 「IPC」).
                const { toplevel } = await getGitToplevel(picked);
                if (toplevel === null) {
                  return { error: { key: 'common.notInGitRepo', params: { path: picked } } };
                }
                return { path: toplevel };
              }}
            />
            <span className={styles.hint}>{t('newSession.repoDialog.originHint')}</span>
          </div>
        ) : (
          <fieldset className={styles.fieldset} disabled={cloneBusy}>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="nrd-url">
                {t('newSession.repoDialog.cloneUrl')}
              </label>
              <TextInput
                id="nrd-url"
                ref={urlInputRef}
                placeholder={t('newSession.repoDialog.cloneUrlPlaceholder')}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="nrd-clone-parent">
                {t('newSession.repoDialog.cloneInto')}
              </label>
              <DirectoryPathInput
                id="nrd-clone-parent"
                placeholder={t('newSession.repoDialog.cloneParentPlaceholder')}
                value={parent}
                onChange={setParentEdit}
                onPickError={setError}
              />
              {name !== null && parentShown !== '' && (
                <span className={styles.hint}>
                  {t('newSession.repoDialog.cloneDestination', { path: cloneDestination(parentShown, name) })}
                </span>
              )}
            </div>
          </fieldset>
        )}

        {mode === 'url' && active && (
          <div className={styles.progress}>
            {progress !== '' ? progress : t('newSession.repoDialog.cloneStarting')}
          </div>
        )}

        {error && (
          <div className={styles.error} role="alert">
            {errorMarkText(t, error)}
          </div>
        )}

        {mode === 'local' ? (
          <ButtonRow className={styles.actions}>
            <Button onClick={handleClose} disabled={registerRepo.isPending}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" busy={registerRepo.isPending} disabled={registerRepo.isPending}>
              {registerRepo.isPending ? t('newSession.repoDialog.adding') : t('newSession.repoDialog.add')}
            </Button>
          </ButtonRow>
        ) : (
          <ButtonRow className={styles.actions}>
            <Button ref={cancelButtonRef} onClick={() => void handleCancel()} disabled={phase === 'cancelling'}>
              {phase === 'cancelling' ? t('newSession.repoDialog.cancelling') : t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" busy={cloneBusy} disabled={cloneBusy}>
              {cloneBusy ? t('newSession.repoDialog.cloning') : t('newSession.repoDialog.clone')}
            </Button>
          </ButtonRow>
        )}
      </form>
    </Dialog>
  );
}
