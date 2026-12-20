import { useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import { useQueryClient } from '@tanstack/react-query';
import { fetchDevelopTarget, newCreationKey, useCreateDevelop, useCreatingDevelops, useSessions, useCreateWorktree, useDevelopTarget, useRepos } from '../../api/queries';
import type { DevelopRequest, DevelopResponse, DevelopTarget, RepoRecord } from '../../api/types';
import { useT } from '../../i18n';
import { developCreateErrorMark, existingSessionErrorMark, isDevelopSessionIn, prErrorMark } from '../../lib/developErrors';
import { developNoteText } from '../../lib/developNotes';
import { developPathPreview, INITIAL_BRANCH_NAME, isValidDevelopName, nameFromBranch, typeBranch, typeName, visibleCreating } from '../../lib/develop';
import type { BranchName } from '../../lib/develop';
import { errorMarkText } from '../../lib/errorMark';
import { failureMark } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { repoText } from '../../lib/repoLabels';
import { useRepoLabels } from '../../lib/useRepoLabels';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Select } from '../Field/Select';
import { TextInput } from '../Field/TextInput';
import { PlusIcon } from '../Icons/PlusIcon';
import { BranchPickerDialog } from '../NewSessionForm/BranchPickerDialog';
import { NewRepositoryDialog } from '../NewSessionForm/NewRepositoryDialog';
import formStyles from '../NewSessionForm/NewSessionForm.module.css';
import { PickerField } from '../NewSessionForm/PickerField';
import { PullRequestPickerDialog } from '../NewSessionForm/PullRequestPickerDialog';
import styles from './NewWorktreeDialog.module.css';
import { WorktreeName } from './WorktreeName';

interface Props {
  /** The repository the Repository select starts on (the list's own repository); else the last used one. */
  initialRepoId?: number;
  /** The Branch input's first text (`#<number>` for `Open in Develop` on a PR, Issue #1168). */
  initialBranch?: string;
  onClose: () => void;
  /** The worktree was made (or adopted): the screen opens it. */
  onCreated: (session: DevelopResponse) => void;
  /** A worktree is being made (not `Open`): the dialog is to close at once and the creation runs in the background
   * (docs/design.md §59 「作成を裏で進める」); the screen chooses its placeholder row. `key` is the creation's. */
  onCreating: (key: string, name: string, repoId: number) => void;
}

/** How long `Branch` rests before the server is asked what it would do (docs/design.md §59 「`Branch` の判定」). */
export const TARGET_DEBOUNCE_MS = 300;

/**
 * The `New worktree` dialog (docs/design.md §59 「作成」): Repository (starts on the last used one) and one
 * `Branch` input — a branch name or `#<number>` (a PR). 300ms after typing stops the server says what it would do
 * (`GET develop/target`) and the answer is one line under `Branch`: a new branch (`Base` and the path it will be made
 * at, whose last part is the Name: taken from the branch until it is changed by hand in the Name field, which opens
 * from `Change name` or on an error about the name), an existing branch (the path only), or an existing worktree
 * (`Open`, nothing to choose). The answer of an earlier input is never shown for a later one.
 */
export function NewWorktreeDialog({ initialRepoId, initialBranch, onClose, onCreated, onCreating }: Props) {
  const t = useT();
  const reposQuery = useRepos();
  const repos = reposQuery.data ?? [];
  const repoLabels = useRepoLabels();
  const lastRepoId = useAppStore((s) => s.lastRepoId);
  const setLastRepoId = useAppStore((s) => s.setLastRepoId);
  const [chosenRepoId, setChosenRepoId] = useState<number | undefined>(initialRepoId);
  const repo: RepoRecord | undefined =
    repos.find((r) => r.id === chosenRepoId) ?? repos.find((r) => r.id === lastRepoId) ?? repos[0];

  const [pair, setPair] = useState<BranchName>(() => (initialBranch === undefined ? INITIAL_BRANCH_NAME : typeBranch(INITIAL_BRANCH_NAME, initialBranch)));
  const [nameOpen, setNameOpen] = useState(false);
  // `Name` opened by itself (the path already exists): it stays open while it is typed in, without taking the focus.
  const [nameAutoOpened, setNameAutoOpened] = useState(false);
  const [base, setBase] = useState('');
  const [error, setError] = useState<ErrorMark | null>(null);
  const [basePicker, setBasePicker] = useState(false);
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  // The pickers next to `Branch or PR` (docs/design.md §59 「作成」): which one is open.
  const [targetPicker, setTargetPicker] = useState<'pr' | 'branch' | null>(null);
  const baseButtonRef = useRef<HTMLButtonElement>(null);
  const prButtonRef = useRef<HTMLButtonElement>(null);
  const branchButtonRef = useRef<HTMLButtonElement>(null);
  // `Open` (an existing worktree) waits in the dialog; a worktree that is made runs in the background (§59 「作成を裏で進める」).
  const create = useCreateDevelop();
  const createInBackground = useCreateWorktree();

  const defaultBase = repo?.default_base_ref ?? '';
  const shownBase = base === '' ? defaultBase : base;
  // Create / Open pressed before the answer for this input is in: the dialog waits for it (`handleSubmit`).
  const [waiting, setWaiting] = useState(false);
  const busy = create.isPending || waiting;
  // Cancel, Escape and the backdrop stay available while the answer is awaited (closing cancels the asking); only `Open`'s POST holds them.
  const closeLocked = create.isPending;
  // The dialog going away stops what Create is waiting for: its answer must not go on to close a newer dialog.
  const mounted = useRef(true);
  const asking = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      asking.current?.abort();
    };
  }, []);
  const qc = useQueryClient();

  // What `Branch` is: `#<number>` is a PR, anything else a branch. The server is asked once the input has rested.
  const input = pair.branch.trim();
  const prMatch = /^#([0-9]+)$/.exec(input);
  const mode = prMatch ? 'pr' : 'branch';
  const value = prMatch ? prMatch[1] : input;
  const wanted = repo === undefined || value === '' ? null : `${repo.id}|${mode}|${value}`;
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    if (wanted === null) return;
    const timer = setTimeout(() => setSettled(wanted), TARGET_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      // The input moved on: its answer must not come back for the same text typed again before it rests.
      setSettled(null);
    };
  }, [wanted]);
  // The Name the server is asked about (`path_exists`): only one typed by hand, and only a valid one (the server answers 400
  // for an invalid `name`); not-edited, the server makes the same default from the branch itself. It rests for the same
  // 300ms. An invalid or empty Name leaves the last asked one (the submit says what is wrong with it).
  const typedName = pair.nameEdited ? pair.name.trim() : undefined;
  const nameToAsk = typedName === undefined ? undefined : isValidDevelopName(typedName) ? typedName : null;
  const [settledName, setSettledName] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (nameToAsk === null) return;
    const timer = setTimeout(() => setSettledName(nameToAsk), TARGET_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [nameToAsk]);
  // A key that is not the current input's is not asked, so an earlier input's answer is never shown for this one.
  const targetQuery = useDevelopTarget(repo?.id, mode, wanted !== null && settled === wanted ? value : undefined, settledName);
  const target = targetQuery.data;
  const targetError = targetQuery.error;
  const isPr = mode === 'pr';
  const prError = isPr && targetError instanceof ApiError ? prErrorMark(targetError, true) : null;
  // A 400 that is not a PR's reason (the branch name's shape): said under Branch; Create stays available.
  const shapeError = prError === null && targetError instanceof ApiError && targetError.status === 400 ? ({ key: 'develop.error.invalidBranch' } satisfies ErrorMark) : null;
  const kind = target?.kind ?? null;

  // The name: from the PR's head branch, else from the typed branch, until it is changed by hand.
  const effectiveName = pair.nameEdited ? pair.name : isPr ? (target ? nameFromBranch(target.branch) : '') : pair.name;
  const pathPreview = developPathPreview(repo?.develop_worktree_dir_display, effectiveName);
  // `Base` is for a new branch (the PR's own base is the server's choice); the path for what is made.
  const showBase = !isPr && (kind === null || kind === 'new');
  // What the answer says before the POST does (§59 「作成を裏で進める」): the path being taken. The path
  // is the one of the Name the answer was asked for: not while that is not the Name now (typed since) nor while the answer is the
  // previous input's kept one.
  const answerIsCurrent = target !== undefined && !targetQuery.isPlaceholderData && nameToAsk !== null && settledName === nameToAsk;
  // A creation of this window with the same repository and Name is under way (what its placeholder row shows: pending, or done and
  // not yet in the list): its directory is not there for the server to see yet, or the answer was asked before it was.
  const sessionsQuery = useSessions();
  const creations = useCreatingDevelops();
  const inFlight = useMemo(() => visibleCreating(creations, sessionsQuery.data), [creations, sessionsQuery.data]);
  const isDevelopSession = isDevelopSessionIn(sessionsQuery.data);
  const takenInFlight = (name: string) => repo !== undefined && name !== '' && inFlight.some((c) => c.repoId === repo.id && c.name === name);
  // A creation of this repository that ends: the answer (asked before its directory existed) is asked again.
  const pendingHere = repo === undefined ? 0 : creations.filter((c) => c.status === 'pending' && c.repoId === repo.id).length;
  const seenPending = useRef(pendingHere);
  useEffect(() => {
    if (pendingHere < seenPending.current) void qc.invalidateQueries({ queryKey: ['developTarget'] });
    seenPending.current = pendingHere;
  }, [pendingHere, qc]);
  /** What Create would be refused for before the POST, one order for the shown line and for the press: the path being taken (the
   * answer's, when it is for this Name, or a creation under way), the session (Review or Develop) that has the branch. */
  function preCheck(answer: DevelopTarget | undefined, name: string, pathAnswered: boolean): ErrorMark | null {
    const answerKind = answer?.kind ?? null;
    if (answerKind !== 'worktree' && isValidDevelopName(name) && ((pathAnswered && answer?.path_exists) || takenInFlight(name))) {
      return { key: 'develop.error.pathExists', params: { path: developPathPreview(repo?.develop_worktree_dir_display, name) ?? name } };
    }
    if (answerKind !== 'worktree' && answer?.existing_session_id != null) return existingSessionErrorMark(answer.existing_session_id, isDevelopSession);
    return null;
  }
  const preErrors = preCheck(target, effectiveName.trim(), answerIsCurrent);
  const pathTaken = preErrors !== null && 'key' in preErrors && preErrors.key === 'develop.error.pathExists';
  const preBlocked = preErrors !== null;
  // The answer for this input (and the Name asked about) is in, or asking failed: Create / Open can decide on it.
  const answerReady =
    wanted === null ||
    (settled === wanted && (targetError !== null || (target !== undefined && !targetQuery.isPlaceholderData && (nameToAsk === null || nameToAsk === settledName))));
  if (pathTaken && !nameOpen && !nameAutoOpened) setNameAutoOpened(true);
  const showPath = prError === null && (kind !== 'worktree' || nameOpen) && (!isPr || kind !== null);

  /** Closes a picker and puts the focus back on the button that opened it (docs/design.md §48): WebKit does not focus
   * a button on click, so the dialog's own saved focus target would not be it. */
  function closeTargetPicker() {
    const opener = targetPicker === 'pr' ? prButtonRef : branchButtonRef;
    setTargetPicker(null);
    setTimeout(() => opener.current?.focus(), 0);
  }

  /** A choice goes into the input like typed text, so the judgement and the name follow as they do for typing. */
  function chooseTarget(text: string) {
    setPair((p) => typeBranch(p, text));
    setError(null);
    closeTargetPicker();
  }

  // Without a repository (it was removed) no picker stays open, nor comes back when one shows up again.
  if (repo === undefined && (targetPicker !== null || basePicker)) {
    setTargetPicker(null);
    setBasePicker(false);
  }

  /** The line for a failure of `Open`, which the dialog waits for (a creation in the background says it in a toast). */
  function failure(err: unknown): ErrorMark {
    if (err instanceof ApiError && err.code === 'path_exists') setNameOpen(true);
    // The server says where (`display_path`); a PR sent before its answer has no name here to build it from.
    return developCreateErrorMark(err, { isPr, branch: target?.branch ?? input, path: pathPreview ?? effectiveName, isDevelopSession, t });
  }

  /** `Open`: waits here and says a failure here. */
  function submitAndWait(request: DevelopRequest) {
    if (repo === undefined) {
      setError({ key: 'develop.error.noRepo' });
      return;
    }
    setError(null);
    create.mutate(
      { repoId: repo.id, request },
      {
        onSuccess: (session) => {
          setLastRepoId(repo.id);
          for (const note of session.notes) useAppStore.getState().pushToast(developNoteText(t, note), 'info');
          onCreated(session);
        },
        onError: (err) => setError(failure(err)),
      },
    );
  }

  /** A worktree that is made: the creation runs in the background and the dialog is closed at once (§59 「作成を裏で進める」);
   * its result is the mutation options' (`createWorktreeMutationOptions`). `name` is the worktree's `Name`, the placeholder's. */
  function submitInBackground(request: DevelopRequest, name: string, headBranch?: string) {
    if (repo === undefined) {
      setError({ key: 'develop.error.noRepo' });
      return;
    }
    setError(null);
    setLastRepoId(repo.id);
    const key = newCreationKey();
    createInBackground.mutate({ key, repoId: repo.id, request, name, isPr, branch: headBranch ?? target?.branch ?? input, path: developPathPreview(repo.develop_worktree_dir_display, name) ?? name });
    onCreating(key, name, repo.id);
  }

  /** Create / Open: with no answer for this input (and Name) yet — the 300ms has not passed or the answer is on its way — the
   * dialog asks now and waits here, then goes on exactly as if the answer had been there (the pre-checks are in the dialog,
   * §59 「作成を裏で進める」). */
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (input === '') {
      setError({ key: 'develop.error.branchRequired' });
      return;
    }
    if (repo === undefined || wanted === null || answerReady) {
      proceed(target, targetError);
      return;
    }
    setError(null);
    setWaiting(true);
    // The hook's own query follows (same key), so the lines under Branch show the answer too.
    setSettled(wanted);
    if (nameToAsk !== null) setSettledName(nameToAsk);
    const controller = new AbortController();
    asking.current = controller;
    try {
      const answer = await fetchDevelopTarget(qc, repo.id, mode, value, nameToAsk ?? undefined, controller.signal);
      if (mounted.current) proceed(answer, null);
    } catch (err) {
      if (mounted.current) proceed(undefined, err);
    } finally {
      if (mounted.current) setWaiting(false);
    }
  }

  /** What Create / Open does with the answer on hand (`answer`, or the `answerError` of asking): it is for the current input and Name. */
  function proceed(answer: DevelopTarget | undefined, answerError: unknown) {
    const answerKind = answer?.kind ?? null;
    const answerPrError = isPr && answerError instanceof ApiError ? prErrorMark(answerError, true) : null;
    if (answerPrError !== null) {
      setError(answerPrError);
      return;
    }
    const isShapeError = answerError instanceof ApiError && answerError.status === 400;
    // The branch's shape (not a PR's reason): the dialog says so, branch or PR, and keeps the input.
    if (isShapeError) {
      setError({ key: 'develop.error.invalidBranch' });
      return;
    }
    // A PR that could not be asked about (not for a reason of the PR) has no head branch to name the worktree after.
    if (isPr && answer === undefined && !pair.nameEdited && answerError !== null && answerError !== undefined) {
      setError(failureMark(answerError, 'develop.error.createFailed', 'develop.error.createFailed'));
      return;
    }
    const name0 = pair.nameEdited ? pair.name : isPr ? (answer ? nameFromBranch(answer.branch) : '') : pair.name;
    // The same checks, in the same order, as the line shown under the form (`preCheck`): the dialog stays open.
    const nameTyped = name0.trim();
    const refused = preCheck(answer, nameTyped, true);
    if (refused !== null) {
      if ('key' in refused && refused.key === 'develop.error.pathExists') setNameOpen(true);
      setError(refused);
      return;
    }
    if (answerKind === 'worktree') {
      // An existing worktree has nothing to name or choose; the server judges again (the worktree may have changed
      // since the line was shown) and ignores the name, so any valid one will do.
      if (isPr) {
        submitAndWait({ pr_number: Number(prMatch![1]) });
        return;
      }
      const workName = isValidDevelopName(nameTyped) ? nameTyped : nameFromBranch(input);
      if (workName === '') {
        setNameOpen(true);
        setError({ key: 'develop.error.nameRequired' });
        return;
      }
      submitAndWait({ name: workName, branch: input });
      return;
    }
    if (nameTyped === '') {
      setNameOpen(true);
      setError({ key: 'develop.error.nameRequired' });
      return;
    }
    if (!isValidDevelopName(nameTyped)) {
      setNameOpen(true);
      setError({ key: 'develop.error.invalidName' });
      return;
    }
    if (isPr) {
      submitInBackground({ pr_number: Number(prMatch![1]), name: nameTyped }, nameTyped, answer?.branch);
      return;
    }
    const wantsBase = !isPr && (answerKind === null || answerKind === 'new') && base.trim() !== '';
    submitInBackground({ name: nameTyped, branch: input, ...(wantsBase ? { base_ref: base.trim() } : {}) }, nameTyped, answer?.branch);
  }

  return (
    <>
    <Dialog title={t('develop.dialog.title')} size="sm" busy={closeLocked} onClose={onClose}>
      <form className={styles.body} onSubmit={handleSubmit} noValidate>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="nwd-repo">
            {t('develop.dialog.repository')}
          </label>
          <div className={formStyles.inputRow}>
            <Select
              id="nwd-repo"
              className={formStyles.rowInput}
              value={repo?.id ?? ''}
              disabled={busy}
              onChange={(e) => {
                setChosenRepoId(Number(e.target.value));
                // Base is the repository's: back to the new one's default.
                setBase('');
                setError(null);
              }}
            >
              {repos.length === 0 && (
                <option value="" disabled>
                  {reposQuery.isPending ? t('common.loading') : t('develop.dialog.noRepos')}
                </option>
              )}
              {repos.map((r) => (
                <option key={r.id} value={r.id} title={r.display_path}>
                  {repoText(repoLabels, r)}
                </option>
              ))}
            </Select>
            {/* Registers a repository from here (§1 「入口 3: Develop モード」), then chooses it. */}
            <button
              type="button"
              className={formStyles.iconButton}
              disabled={busy}
              onClick={() => setAddRepoOpen(true)}
              title={t('newSession.newRepository')}
              aria-label={t('newSession.newRepository')}
            >
              <PlusIcon size={14} strokeWidth={0.875} />
            </button>
          </div>
        </div>

        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="nwd-branch">
            {t('develop.dialog.branchOrPr')}
          </label>
          <div className={formStyles.inputRow}>
            <TextInput
              id="nwd-branch"
              className={formStyles.rowInput}
              value={pair.branch}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              aria-describedby="nwd-target-region"
              aria-invalid={prError !== null || shapeError !== null}
              onChange={(e) => {
                setPair((p) => typeBranch(p, e.target.value));
                setError(null);
              }}
            />
            <Button ref={prButtonRef} disabled={busy || repo === undefined} aria-haspopup="dialog" onClick={() => setTargetPicker('pr')}>
              {t('develop.dialog.pickPr')}
            </Button>
            <Button ref={branchButtonRef} disabled={busy || repo === undefined} aria-haspopup="dialog" onClick={() => setTargetPicker('branch')}>
              {t('develop.dialog.pickBranch')}
            </Button>
          </div>
          <div id="nwd-target-region" className={styles.targetRegion} aria-live="polite">
            {target?.pull_request && (
              <span className={formStyles.hint} data-testid="nwd-pr">
                {t('develop.dialog.targetPr', {
                  number: target.pull_request.number,
                  title: target.pull_request.title,
                  branch: target.branch,
                })}
              </span>
            )}
            {(prError !== null || shapeError !== null) && (
              <span className={formStyles.error} data-testid="nwd-target-error">
                {errorMarkText(t, prError ?? shapeError!)}
              </span>
            )}
            {kind === 'worktree' && target?.worktree && (
              <span className={formStyles.hint} title={target.worktree.path} data-testid="nwd-target">
                {t('develop.dialog.targetWorktree', { path: target.worktree.display_path })}
              </span>
            )}
            {(kind === 'branch' || kind === 'remote_branch') && (
              <span className={formStyles.hint} data-testid="nwd-target">
                {t(kind === 'branch' ? 'develop.dialog.targetBranch' : 'develop.dialog.targetRemoteBranch', {
                  branch: target?.branch ?? '',
                })}
              </span>
            )}
          </div>
        </div>
        {showBase && (
          <div className={formStyles.field}>
            <label className={formStyles.label} id="nwd-base-label" htmlFor="nwd-base">
              {t('develop.dialog.base')}
            </label>
            <PickerField
              id="nwd-base"
              labelId="nwd-base-label"
              value={shownBase}
              placeholder={t('develop.dialog.chooseBase')}
              disabled={busy || repo === undefined}
              buttonRef={baseButtonRef}
              onOpen={() => setBasePicker(true)}
            />
          </div>
        )}
        {showPath && (
          <WorktreeName
            name={effectiveName}
            pathPreview={pathPreview}
            open={nameOpen || nameAutoOpened}
            autoFocus={nameOpen}
            busy={busy}
            onOpen={() => setNameOpen(true)}
            onChange={(name) => setPair((p) => typeName(p, name))}
          />
        )}

        {(error ?? preErrors) && (
          <div className={formStyles.error} role="alert">
            {errorMarkText(t, (error ?? preErrors)!)}
          </div>
        )}

        <ButtonRow className={formStyles.actions}>
          <Button onClick={onClose} disabled={closeLocked}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={busy || reposQuery.isPending || prError !== null || preBlocked}>
            {kind === 'worktree'
              ? busy
                ? t('develop.dialog.opening')
                : t('develop.dialog.open')
              : busy
                ? t('develop.dialog.creating')
                : t('develop.dialog.create')}
          </Button>
        </ButtonRow>
      </form>
    </Dialog>
      {addRepoOpen && (
        <NewRepositoryDialog
          onClose={() => setAddRepoOpen(false)}
          onAdded={(id) => {
            setChosenRepoId(id);
            setLastRepoId(id);
            // Base is the repository's: back to the new one's default.
            setBase('');
            setError(null);
            setAddRepoOpen(false);
          }}
        />
      )}
      {targetPicker === 'pr' && repo !== undefined && (
        <PullRequestPickerDialog
          repoId={repo.id}
          initialQuery={prMatch ? prMatch[1] : ''}
          selectAll
          rowsAreChoices
          onClose={closeTargetPicker}
          // Emptied (`null`): nothing to choose.
          onSubmit={(number) => (number === null ? closeTargetPicker() : chooseTarget(`#${number}`))}
          onOpenSession={() => undefined}
        />
      )}
      {targetPicker === 'branch' && repo !== undefined && (
        <BranchPickerDialog
          repoId={repo.id}
          initialQuery={prMatch ? '' : input}
          selectAll
          rowsAreChoices
          onClose={closeTargetPicker}
          onSubmit={(name) => (name === '' ? closeTargetPicker() : chooseTarget(name))}
          onOpenSession={() => undefined}
        />
      )}
      {basePicker && repo !== undefined && (
        <BranchPickerDialog
          repoId={repo.id}
          initialQuery={shownBase}
          selectAll
          rowsAreChoices
          onClose={() => setBasePicker(false)}
          onSubmit={(name) => {
            // Empty (the input was cleared) or the default again: back to following the default.
            setBase(name === defaultBase ? '' : name);
            setBasePicker(false);
          }}
          onOpenSession={() => undefined}
        />
      )}
    </>
  );
}
