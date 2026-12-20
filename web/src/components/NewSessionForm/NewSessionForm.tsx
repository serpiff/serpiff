import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { ApiError, getGitToplevel } from '../../api/client';
import { keys, useBranchPull, isCreatingSession, useCreateSession, useIsCreatingSession, useRepos, useRepoWorktrees } from '../../api/queries';
import type { SessionKind } from '../../api/types';
import { useT } from '../../i18n';
import { errorMarkText, errorOrKey } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { repoText } from '../../lib/repoLabels';
import { useRepoLabels } from '../../lib/useRepoLabels';
import { useAppStore } from '../../store';
import { PlusIcon } from '../Icons/PlusIcon';
import { BranchPickerDialog } from './BranchPickerDialog';
import { DirectoryPathInput } from './DirectoryPathInput';
import type { PickedOutcome } from './DirectoryPathInput';
import { NewRepositoryDialog } from './NewRepositoryDialog';
import { PickerField } from './PickerField';
import { matchLocalBranch, matchPullRequest } from './matchWorktrees';
import type { WorktreeCandidate } from './matchWorktrees';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextInput } from '../Field/TextInput';
import { Select } from '../Field/Select';
import styles from './NewSessionForm.module.css';
import { parsePrNumber, usePrLookup } from './prLookup';
import { PullRequestPickerDialog } from './PullRequestPickerDialog';
import {
  INITIAL_WORKTREE_STATE,
  changeWorktreeByHand,
  effectiveWorktree,
  keepShownWorktree,
  resumeFollowing,
} from './worktreeDefault';
import type { WorktreeMode } from './worktreeDefault';

interface Props {
  onCreated: (sessionId: number) => void;
  onCancel: () => void;
  /** The Repository select's initial explicit choice, if given — for
   * Issue #159 stage 2 (a session-list repo header's own `+`, which opens
   * this form pre-pointed at that repo). `undefined` (the default) falls
   * back to the usual `lastRepoId`/first-repo logic below, same as before
   * this prop existed. */
  initialRepoId?: number;
}

/** The command the stale `origin/HEAD` hint points at. */
const SET_HEAD_COMMAND = 'git remote set-head origin --auto';

/** What the open picker dialog starts with (docs/design.md §1 「ピッカーの開き方」):
 * a character typed on the field is the input's first one, the cursor after
 * it; any other way of opening shows the field's current value, selected. */
interface PickerOpening {
  query: string;
  selectAll: boolean;
}

/** Existing worktrees offered for the Worktree field (docs/design.md §1
 * 「既存 worktree の提案」): one `⎇ <path> [Use]` row each. */
function WorktreeSuggestions({
  candidates,
  onUse,
}: {
  candidates: WorktreeCandidate[];
  onUse: (path: string) => void;
}) {
  const t = useT();
  if (candidates.length === 0) return null;
  return (
    <ul className={styles.suggestions} aria-label={t('newSession.existingWorktrees')}>
      {candidates.map(({ worktree, headDiffers }) => (
        <li key={worktree.path} className={styles.suggestion}>
          <span className={styles.suggestionPath} title={worktree.path}>
            <span aria-hidden="true">⎇</span> {worktree.display_path}
          </span>
          {headDiffers && <span className={styles.hint}>{t('newSession.headDiffers')}</span>}
          <Button
            size="xs"
            className={styles.useButton}
            onClick={() => onUse(worktree.path)}
            aria-label={t('newSession.useWorktreeAria', { path: worktree.path })}
          >
            {t('newSession.use')}
          </Button>
        </li>
      ))}
    </ul>
  );
}

export function NewSessionForm({ onCreated, onCancel, initialRepoId }: Props) {
  const t = useT();
  const queryClient = useQueryClient();
  const reposQuery = useRepos();
  const createSession = useCreateSession();
  const lastRepoId = useAppStore((s) => s.lastRepoId);
  const setLastRepoId = useAppStore((s) => s.setLastRepoId);

  // `undefined` means "no explicit choice yet" — `repoId` below then falls
  // back to `lastRepoId`/the first repo/nothing. Once the user (or a
  // successful `NewRepositoryDialog` registration) makes an explicit
  // choice, it always wins, even if `repos` changes shape afterwards (e.g.
  // a slow `useRepos` fetch resolving after this component already
  // rendered). Seeded from `initialRepoId` (stage 2's session-list `+`) so
  // that, unlike the usual `lastRepoId` fallback, it survives even if
  // `repos` hasn't loaded yet on the very first render.
  const [chosenRepoId, setChosenRepoId] = useState<number | undefined>(initialRepoId);
  // Whether `NewRepositoryDialog` (Issue #159) is open — mounted only
  // while `true` (see that component's own doc for why, same convention as
  // `prPicker`/`PullRequestPickerDialog` below).
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  // PR is the common case (reviewing someone's PR), so it's the default;
  // branch-name sessions are more of a power-user/local-testing path.
  const [kindType, setKindType] = useState<'pull_request' | 'local_branch'>('pull_request');
  const [prNumber, setPrNumber] = useState('');
  const [branchName, setBranchName] = useState('');
  // Only meaningful for a `local_branch` session: a `pull_request` session
  // never sends `base_ref` at all (there is no input for it — see the
  // render below), always letting the server resolve it from GitHub.
  const [baseRef, setBaseRef] = useState('');
  // The Worktree field (docs/design.md §1 「Local branch の Worktree の既定」):
  // what is shown (`worktreeMode`/`externalWorktree`, below) is derived from
  // this plus the typed branch name and the worktree list, until the user
  // changes the field by hand.
  const [worktreeState, setWorktreeState] = useState(INITIAL_WORKTREE_STATE);
  const [error, setError] = useState<ErrorMark | null>(null);
  // Set alongside `error` when creation failed with a 409
  // `SessionAlreadyExists` — renders an "Open session #N" button next to
  // the error line. Reset on every submit so a later, different failure
  // doesn't keep showing a stale button.
  const [existingSessionId, setExistingSessionId] = useState<number | null>(null);
  // `PullRequestPickerDialog` (Issue #81) while open, `null` while closed —
  // mounted only while open (see that component's own doc for why, vs. a
  // `SetupDialog`-style always-mounted `open` flag).
  const [prPicker, setPrPicker] = useState<PickerOpening | null>(null);
  // Same for `BranchPickerDialog` (Issue #49).
  const [branchPicker, setBranchPicker] = useState<PickerOpening | null>(null);
  // Focused after the PR picker closes by any route but opening a session
  // (see `closePrPicker` below): WebKit does not focus a button on click, so
  // the dialog's own focus restore would not always land here. Everything
  // except confirming a number goes here, and so does a confirmed number
  // while Create is disabled; a confirmed number otherwise goes to Create
  // (`createButtonRef`, docs/design.md §1 #1308).
  const prFieldRef = useRef<HTMLButtonElement>(null);
  // Focused after the PR picker confirms a number: PR number is the last
  // field the reader has to touch (Worktree is skipped), so Enter / a row
  // click leaves them one Enter from creating.
  const createButtonRef = useRef<HTMLButtonElement>(null);
  // Same for the Branch name field.
  const branchFieldRef = useRef<HTMLButtonElement>(null);

  const repos = reposQuery.data ?? [];
  const repoLabels = useRepoLabels();
  const busy = createSession.isPending;
  // A creation started elsewhere (a review-request row): one at a time (Issue #784, §34).
  const otherBusy = useIsCreatingSession() && !busy;

  // Defaults to the last repo a session was created under (persisted in
  // `useAppStore`), once repos have loaded — falling back to the first
  // registered repo, or `undefined` if there aren't any (the select then
  // shows the disabled `No repositories` placeholder below). A derived
  // value (not `useEffect` + `useState`): recomputes on every render from
  // whatever `repos`/`lastRepoId` currently are, so it can never clobber an
  // explicit choice the user already made (which lives in `chosenRepoId`
  // and always takes precedence), and there's no window right after
  // `repos` loads where a stale initial value briefly shows.
  const repoId: number | undefined =
    chosenRepoId ??
    (lastRepoId !== null && repos.some((r) => r.id === lastRepoId) ? lastRepoId : repos[0]?.id);

  const previewRepoId = repoId;
  // The base a branch session gets when "Base ref" is left empty (docs/design.md
  // §1「ブランチのセッションの base の既定」). Shown only; the input stays empty
  // and `base_ref` is not sent, so the server decides.
  const selectedRepo = repos.find((r) => r.id === repoId);
  const defaultBaseRef = selectedRepo?.default_base_ref ?? 'origin/main';
  // A missing clone is always `fallback`, but `git remote set-head` cannot fix it.
  const baseSource = selectedRepo?.clone_missing ? undefined : selectedRepo?.default_base_ref_source;
  // The line under the PR field (the dialog has its own); the existing
  // worktree matching below reads it.
  const {
    isDebouncePending,
    show: showPreview,
    preview,
    text: previewText,
    isErrorText: previewIsError,
  } = usePrLookup(previewRepoId, prNumber, kindType === 'pull_request', 0);

  // Existing worktrees to suggest (Issue #49): fetched once per repo, matched
  // here (the branch name as shown: no query is made, so waiting would only
  // leave stale candidates up). A failed fetch leaves `data` undefined, so nothing is shown.
  const worktreesQuery = useRepoWorktrees(repoId);
  let worktreeCandidates: WorktreeCandidate[] = [];
  if (worktreesQuery.data) {
    if (kindType === 'local_branch') {
      worktreeCandidates = matchLocalBranch(worktreesQuery.data, branchName);
    } else if (showPreview && !isDebouncePending && preview.isSuccess) {
      worktreeCandidates = matchPullRequest(worktreesQuery.data, preview.data);
    }
  }
  // The branch's open PR (Issue #461): asked once while this form watches the
  // same (repo, branch name), again after a reopen or A -> B -> A; a pending
  // or failed answer shows nothing.
  const branchPullQuery = useBranchPull(repoId, branchName, kindType === 'local_branch');
  const branchPull = branchPullQuery.data?.pull_request ?? null;
  const branchPullSessionId = branchPull?.session_id ?? null;
  const branchPullText =
    branchPull === null
      ? ''
      : branchPullSessionId === null
        ? t('newSession.branchPull.open', { n: branchPull.number, title: branchPull.title })
        : t('newSession.branchPull.hasSession', { n: branchPull.number });
  const shownWorktree = effectiveWorktree(
    worktreeState,
    kindType === 'local_branch',
    worktreesQuery.data,
    branchName,
  );
  const worktreeMode = shownWorktree.mode;
  const externalWorktree = shownWorktree.path;
  /** The user picked a Worktree mode or typed a path: the default stops
   * following the branch name. */
  function changeWorktree(patch: { mode?: WorktreeMode; path?: string }) {
    setWorktreeState(changeWorktreeByHand(shownWorktree, patch));
  }
  // With `Existing path` chosen and a path already typed, the suggestion has
  // nothing to add; it is never switched to automatically.
  const showWorktreeSuggestions = worktreeMode === 'managed' || externalWorktree.trim() === '';

  /** `Use` on a suggestion: switches Worktree to `Existing path` and puts the
   * path in (still editable). */
  function handleUseWorktree(path: string) {
    changeWorktree({ mode: 'external', path });
  }

  /** The PR picker confirmed a number (a row, or what was typed; `null`:
   * emptied): writes it to the field and closes the dialog — nothing is
   * created here (2026-09-22: this used to create the session directly;
   * moved to "fill the number in" once the picker became a dialog). Focus then
   * skips Worktree and lands on Create, but creating stays a separate
   * operation (Enter / click on Create; docs/design.md §1 #1308).
   *
   * The explicit `setTimeout` is deliberate, not a stray habit: closing the
   * dialog unmounts `PullRequestPickerDialog`, whose own cleanup effect
   * restores focus to whatever was focused when it opened (same convention
   * `SetupDialog` uses) — a *synchronous* `.focus()` call here would race
   * that cleanup and could still lose. Queuing this one as a macrotask
   * guarantees it runs strictly after React has finished unmounting the
   * dialog (and hence after that cleanup).
   *
   * Where focus goes (docs/design.md §1 #1308): with a number, to Create
   * (also when the same number is confirmed again); emptied, back to the
   * field, since there is nothing to create yet; likewise back to the field
   * while Create is disabled. Neither reopens the dialog:
   * the field opens on an operation, never on focus (§1 「ピッカーの開き方」). */
  function handlePickerSubmit(number: number | null) {
    const next = number === null ? '' : String(number);
    if (next !== prNumber) setPrNumber(next);
    setPrPicker(null);
    setTimeout(() => {
      // Read the button as it is once the timer fires, not the render's
      // `busy` / `otherBusy` / `reposQuery.isPending`: `focus()` on a
      // disabled button does nothing and focus would fall to the body, so
      // fall back to the field when Create cannot take it. This relies on
      // the Create JSX stating `disabled={busy || otherBusy ||
      // reposQuery.isPending}` itself: `Button`'s `busy` alone only sets
      // `aria-disabled`, not the `disabled` property read here.
      const create = createButtonRef.current;
      if (number !== null && create !== null && !create.disabled) create.focus();
      else prFieldRef.current?.focus();
    }, 0);
  }

  /** Closes the PR dialog without confirming (Escape, a backdrop click, ×)
   * and puts focus back on the field: WebKit does not focus a button on
   * click, so the dialog's own saved focus target would not be the field. */
  function closePrPicker() {
    setPrPicker(null);
    setTimeout(() => prFieldRef.current?.focus(), 0);
  }

  function closeBranchPicker() {
    setBranchPicker(null);
    setTimeout(() => branchFieldRef.current?.focus(), 0);
  }

  /** The branch picker confirmed a name (a row, or what was typed; `''`:
   * emptied): fills it in and lets the Worktree default apply again, even
   * after a hand change — but only for a row or a different name; the same
   * name confirmed from the input just closes
   * (docs/design.md §1 「ブランチピッカー」). Focus returns to the field on a
   * macrotask, for the same reason as `handlePickerSubmit`. */
  function handleBranchSubmit(name: string, via: 'row' | 'input') {
    // Confirming the unchanged name from the input only closes: after a
    // hand-picked Worktree, looking at the list and pressing Enter must not
    // silently put the default back. A row click is always a choice.
    if (via === 'row' || name !== branchName.trim()) {
      setBranchName(name);
      setWorktreeState(resumeFollowing);
    }
    closeBranchPicker();
  }

  /** `typed`: the character typed on the field, if that opened it. */
  function openPrPicker(typed?: string) {
    setPrPicker(
      typed !== undefined
        ? { query: typed, selectAll: false }
        : { query: prNumber, selectAll: true },
    );
  }

  function openBranchPicker(typed?: string) {
    // Worktrees made since the form opened must show up (and default) the
    // same way the picker shows them.
    if (previewRepoId !== undefined) {
      void queryClient.invalidateQueries({ queryKey: keys.repoWorktrees(previewRepoId) });
    }
    setBranchPicker(
      typed !== undefined
        ? { query: typed, selectAll: false }
        : { query: branchName, selectAll: true },
    );
  }

  /** Target changed (the select, or `Use PR`). Leaving Local branch keeps
   * Worktree as shown; coming back applies the default again while it is
   * still followed. */
  function switchTarget(next: 'pull_request' | 'local_branch') {
    if (next === 'pull_request') {
      setWorktreeState((state) => keepShownWorktree(state, shownWorktree));
    }
    setKindType(next);
  }

  /** `Use PR` on the open-PR hint: Target becomes Pull request with the number
   * filled in; nothing is created until Create. */
  function handleUsePullRequest(number: number) {
    switchTarget('pull_request');
    setPrNumber(String(number));
  }

  /** A branch picker row that already has a session: open it. */
  function handleBranchPickerOpenSession(sessionId: number) {
    setBranchPicker(null);
    onCreated(sessionId);
  }

  /** A picker row already tracked by a session: same as the form's own 409
   * "Open session #N" affordance — just open it, nothing to fill in. The
   * form itself is about to be replaced by that session's view, so there's
   * no focus to manage here the way `handlePickerSubmit` needs. */
  function handlePickerOpenSession(sessionId: number) {
    setPrPicker(null);
    onCreated(sessionId);
  }

  /** `NewRepositoryDialog` (Issue #159) resolved a repo — either freshly
   * registered, or (its own 409 handling) already registered at the given
   * path. Either way this is success from the form's point of view: select
   * it, remember it as `lastRepoId`, and close the dialog. Focus returns to
   * the `+` button on its own — `NewRepositoryDialog`'s mount/unmount
   * effect restores focus to whatever was focused when it opened, which is
   * that button (same as the PR / branch pickers' fields). */
  function handleRepoAdded(id: number) {
    setChosenRepoId(id);
    setWorktreeState(INITIAL_WORKTREE_STATE);
    setLastRepoId(id);
    setAddRepoOpen(false);
    // Review fix: a repo is now selected, so a stale "Add a repository
    // first." (or an unrelated leftover 409 "Open session #N") must not
    // keep showing next to a form that's no longer missing a repo.
    setError(null);
    setExistingSessionId(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // Also reached by Enter in a field; the cache is read right now since the
    // render's `busy` / `otherBusy` lag a tick behind a press (Issue #784).
    if (isCreatingSession(queryClient)) return;
    setError(null);
    setExistingSessionId(null);
    try {
      if (repoId === undefined) {
        setError({ key: 'newSession.error.addRepoFirst' });
        return;
      }
      const resolvedRepoId = repoId;

      let kind: SessionKind;
      if (kindType === 'pull_request') {
        const n = parsePrNumber(prNumber);
        if (n === undefined) {
          setError({ key: 'newSession.error.invalidPr' });
          return;
        }
        kind = { type: 'pull_request', number: n };
      } else {
        if (branchName.trim().length === 0) {
          setError({ key: 'newSession.error.enterBranch' });
          return;
        }
        kind = { type: 'local_branch', name: branchName.trim() };
      }

      if (worktreeMode === 'external' && externalWorktree.trim().length === 0) {
        setError({ key: 'newSession.error.enterWorktreePath' });
        return;
      }

      const session = await createSession.mutateAsync({
        repo_id: resolvedRepoId,
        kind,
        // Never sent for a PR session: the server always resolves (and
        // follows) its base from GitHub.
        base_ref:
          kindType === 'local_branch' && baseRef.trim().length > 0 ? baseRef.trim() : undefined,
        // The `worktreeMode === 'external' && ... === 0` case already
        // returned above, so "external" here always has a non-empty path.
        external_worktree: worktreeMode === 'external' ? externalWorktree.trim() : undefined,
      });
      setLastRepoId(resolvedRepoId);
      onCreated(session.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.existingSessionId !== undefined) {
        setError({ raw: err.message });
        setExistingSessionId(err.existingSessionId);
      } else {
        setError(errorOrKey(err, 'newSession.error.createFailed'));
      }
    }
  }

  return (
    <>
      <form className={styles.form} onSubmit={handleSubmit}>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="nsf-repo">
            {t('newSession.repository')}
          </label>
          <div className={styles.inputRow}>
            <Select
              id="nsf-repo"
              className={styles.rowInput}
              value={repoId !== undefined ? String(repoId) : ''}
              onChange={(e) => {
                const id = Number(e.target.value);
                setChosenRepoId(id);
                // The previous repo's worktree path must not carry over.
                setWorktreeState(INITIAL_WORKTREE_STATE);
                setLastRepoId(id);
              }}
            >
              {/* Only shown with zero (visible) repos — a disabled
                  placeholder so the select still shows something
                  meaningful rather than defaulting to whichever real
                  option happens to come first (there is none). The `+`
                  button to the right is still reachable and still the way
                  to get past this. Reads `Loading…` (review fix) while
                  `useRepos()` hasn't resolved yet at all — distinct from
                  actually having zero registered repos — so a `<select>`
                  briefly rendered before the first fetch settles doesn't
                  misleadingly claim there's nothing to pick from. */}
              {repos.length === 0 && (
                <option value="" disabled>
                  {reposQuery.isPending ? t('common.loading') : t('newSession.noRepos')}
                </option>
              )}
              {repos.map((r) => (
                <option key={r.id} value={r.id} title={r.display_path}>
                  {repoText(repoLabels, r)}
                </option>
              ))}
            </Select>
            {/* Opens `NewRepositoryDialog` (Issue #159, docs/design.md §1
                "入口 1") — moved out of the select itself (2026-09-27, from
                the real app: an action mixed into a list of repositories
                read poorly) into a `+` button next to it. Always enabled,
                unlike the PR / branch fields below — registering a repo
                needs no pre-existing selection. */}
            <button
              type="button"
              className={styles.iconButton}
              onClick={() => setAddRepoOpen(true)}
              title={t('newSession.newRepository')}
              aria-label={t('newSession.newRepository')}
            >
              {/* `strokeWidth` is set for this 14px size: `PlusIcon`'s default
                  1.6 is tuned for SplitDiff's 16px comment button and renders
                  visibly thicker here. 0.875 in its 10-unit viewBox draws the
                  same 1.225px line as `SearchIcon` (1.4 in 16 units) at 14px,
                  the app's other icon-button glyph weight. */}
              <PlusIcon size={14} strokeWidth={0.875} />
            </button>
          </div>
        </div>

        {/* A `<select>`, like Repository above and Worktree below: all three
            are "pick one, then fill in what it needs", and one control shape
            for all of them reads as one form rather than three little
            widgets (2026-09-22, from the real app — radios, then tabs, then
            this). "Target" rather than the code's own `kind`: it names what
            the reader is choosing (what to review), not how the session
            stores it. */}
        <div className={styles.field}>
          <label className={styles.label} htmlFor="nsf-target">
            {t('newSession.target')}
          </label>
          <Select
            id="nsf-target"
            value={kindType}
            onChange={(e) => switchTarget(e.target.value as 'pull_request' | 'local_branch')}
          >
            <option value="pull_request">{t('newSession.target.pullRequest')}</option>
            <option value="local_branch">{t('newSession.target.localBranch')}</option>
          </Select>
        </div>

        {kindType === 'pull_request' ? (
          <div className={styles.field}>
            {/* `htmlFor` stays on purpose: clicking the label opens the
                dialog, as clicking an input's label focuses the input. */}
            <label className={styles.label} id="nsf-pr-number-label" htmlFor="nsf-pr-number">
              {t('newSession.prNumber')}
            </label>
            {/* Opens `PullRequestPickerDialog` (Issue #81, #494): a button
                dressed as an input (`PickerField`). Disabled without a repo
                (the dialog has nothing to list). */}
            <PickerField
              id="nsf-pr-number"
              labelId="nsf-pr-number-label"
              value={prNumber === '' ? '' : `#${prNumber}`}
              placeholder={t('newSession.choosePr')}
              disabled={previewRepoId === undefined}
              buttonRef={prFieldRef}
              onOpen={openPrPicker}
            />
            {previewText !== null && (
              <span
                className={`${previewIsError ? styles.previewError : styles.hint} ${styles.previewClamp}`}
                role="status"
                title={previewText}
              >
                {previewText}
              </span>
            )}
          </div>
        ) : (
          <div className={styles.field}>
            <label className={styles.label} id="nsf-branch-name-label" htmlFor="nsf-branch-name">
              {t('newSession.branchName')}
            </label>
            {/* Opens `BranchPickerDialog` (Issue #49, #494): the newest local
                branches, so the name need not be typed. Same build and
                disabled condition as the PR field. */}
            <PickerField
              id="nsf-branch-name"
              labelId="nsf-branch-name-label"
              value={branchName}
              placeholder={t('newSession.chooseBranch')}
              disabled={previewRepoId === undefined}
              buttonRef={branchFieldRef}
              onOpen={openBranchPicker}
            />
            {branchPull !== null && (
              <div className={styles.suggestion}>
                <span className={`${styles.suggestionPath} ${styles.prHint}`} role="status" title={branchPullText}>
                  {branchPullText}
                </span>
                {branchPullSessionId === null ? (
                  <Button size="xs" className={styles.useButton} onClick={() => handleUsePullRequest(branchPull.number)}>
                    {t('newSession.usePr')}
                  </Button>
                ) : (
                  <Button size="xs" className={styles.useButton} onClick={() => onCreated(branchPullSessionId)}>
                    {t('common.openThatSession')}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        {kindType === 'local_branch' && (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="nsf-base-ref">
              {t('newSession.baseRef')}
            </label>
            <TextInput
              id="nsf-base-ref"
              placeholder={defaultBaseRef}
              value={baseRef}
              onChange={(e) => setBaseRef(e.target.value)}
            />
            <span className={styles.hint}>
              {baseSource === 'origin_head' ? (
                t('newSession.baseHint.originHead', { base: defaultBaseRef })
              ) : baseSource === 'fallback' ? (
                <>
                  {t('newSession.baseHint.fallback.before', { base: defaultBaseRef })}
                  <code>{SET_HEAD_COMMAND}</code>
                  {t('newSession.baseHint.fallback.after')}
                </>
              ) : (
                t('newSession.baseHint.plain', { base: defaultBaseRef })
              )}
            </span>
          </div>
        )}

        <div className={styles.field}>
          <label className={styles.label} htmlFor="nsf-worktree-mode">
            {t('newSession.worktree')}
          </label>
          <Select
            id="nsf-worktree-mode"
            value={worktreeMode}
            onChange={(e) => changeWorktree({ mode: e.target.value as WorktreeMode })}
          >
            <option value="managed">{t('newSession.worktree.managed')}</option>
            <option value="external">{t('newSession.worktree.external')}</option>
          </Select>
          {/* What each mode means, in the open rather than in a `title` the
              radios used to carry — a `<select>`'s options can't show one. */}
          {worktreeMode === 'managed' ? (
            <>
              <span className={styles.hint}>{t('newSession.worktree.managedHint')}</span>
              <WorktreeSuggestions candidates={worktreeCandidates} onUse={handleUseWorktree} />
            </>
          ) : (
            <>
              <DirectoryPathInput
                placeholder={t('newSession.worktree.pathPlaceholder')}
                aria-label={t('newSession.worktree.pathAria')}
                value={externalWorktree}
                onChange={(path) => changeWorktree({ mode: 'external', path })}
                onPickError={(mark) => {
                  setError(mark);
                  setExistingSessionId(null);
                }}
                onPicked={async (picked): Promise<PickedOutcome | undefined> => {
                  // Never snapped: a folder inside a clone would become a
                  // different worktree (docs/design.md §17 「IPC」).
                  const { toplevel, is_toplevel } = await getGitToplevel(picked);
                  if (toplevel === null) return { error: { key: 'newSession.error.notWorktree', params: { path: picked } } };
                  if (!is_toplevel) {
                    return {
                      error: { key: 'newSession.error.notToplevel', params: { path: picked, toplevel } },
                    };
                  }
                  return undefined;
                }}
              />
              {shownWorktree.defaultedFor !== null && (
                <span className={styles.hint}>
                  {t('newSession.worktree.using', { branch: shownWorktree.defaultedFor })}
                </span>
              )}
              {showWorktreeSuggestions && (
                <WorktreeSuggestions candidates={worktreeCandidates} onUse={handleUseWorktree} />
              )}
              <span className={styles.hint}>{t('newSession.worktree.externalHint')}</span>
            </>
          )}
        </div>

        {error && (
          <div className={styles.error}>
            {errorMarkText(t, error)}
            {existingSessionId !== null && (
              <Button size="xs" className={styles.errorAction} onClick={() => onCreated(existingSessionId)}>
                {t('newSession.openSession', { n: existingSessionId })}
              </Button>
            )}
          </div>
        )}

        <ButtonRow
          className={styles.actions}
          start={
            otherBusy && (
              <span id="nsf-other-busy" className={styles.hint}>
                {t('newSession.otherBusy')}
              </span>
            )
          }
        >
          <Button onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </Button>
          {/* Also disabled while `reposQuery.isPending` (review fix): before
              the first `useRepos()` fetch resolves, `repoId` can't yet tell
              "genuinely no repos" apart from "haven't loaded yet", so
              submitting would misfire "Add a repository first." for a repo
              that's actually about to show up. */}
          <Button
            ref={createButtonRef}
            type="submit"
            variant="primary"
            busy={busy}
            disabled={busy || otherBusy || reposQuery.isPending}
            aria-describedby={otherBusy ? 'nsf-other-busy' : undefined}
          >
            {busy ? t('newSession.creating') : t('newSession.create')}
          </Button>
        </ButtonRow>
      </form>
      {prPicker !== null && previewRepoId !== undefined && (
        <PullRequestPickerDialog
          repoId={previewRepoId}
          initialQuery={prPicker.query}
          selectAll={prPicker.selectAll}
          onClose={closePrPicker}
          onSubmit={handlePickerSubmit}
          onOpenSession={handlePickerOpenSession}
        />
      )}
      {branchPicker !== null && previewRepoId !== undefined && (
        <BranchPickerDialog
          repoId={previewRepoId}
          initialQuery={branchPicker.query}
          selectAll={branchPicker.selectAll}
          onClose={closeBranchPicker}
          onSubmit={handleBranchSubmit}
          onOpenSession={handleBranchPickerOpenSession}
        />
      )}
      {addRepoOpen && (
        <NewRepositoryDialog onClose={() => setAddRepoOpen(false)} onAdded={handleRepoAdded} />
      )}
    </>
  );
}
