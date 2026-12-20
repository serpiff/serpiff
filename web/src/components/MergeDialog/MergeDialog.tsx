import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';

import { ApiError } from '../../api/client';
import {
  useDeleteBranch,
  useDeleteSession,
  useMergeInfo,
  useMergePullRequest,
  useRepos,
  useSession,
  useSetupBlocking,
} from '../../api/queries';
import type { MergeInfo, MergeMethod } from '../../api/types';
import { useT } from '../../i18n';
import { confirmAndDeleteSession } from '../../lib/deleteSessionFlow';
import { sessionPrTarget } from '../../lib/develop';
import { withEllipsis } from '../../lib/ellipsis';
import { errorMarkText } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { pullRequestUrl } from '../../lib/githubUrl';
import {
  alsoMergesLine,
  baseBranchName,
  canConfirmMerge,
  canStartMerge,
  confirmMergeLabel,
  defaultMessage,
  hasCommitMessage,
  isUnfinishedMerge,
  initialMethod,
  mergeFailureKey,
  mergeRequestBody,
  mergeVerdict,
  mergedLine,
  methodDescription,
  methodLabel,
  orderedMethods,
  shortSha,
  showDeleteBranch,
  stackBelow,
  stackNotice,
} from '../../lib/mergeDialog';
import type { MergeVerb, ReasonTone } from '../../lib/mergeDialog';
import { isPressOnLayerAbove, pressOrigin } from '../../lib/searchBar';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { TextArea } from '../Field/TextArea';
import { TextInput } from '../Field/TextInput';
import { Badge } from '../Badge/Badge';
import styles from './MergeDialog.module.css';


/** How long to wait before reading again once GitHub says it is still working
 * out whether the pull request can be merged (`UNKNOWN`). Read once only. */
const UNKNOWN_RETRY_MS = 3000;

/** How long after a successful write the merge box is read again. */
const REREAD_AFTER_WRITE_MS = 3000;

const REASON_ID = 'merge-dialog-reason';
const STACK_NOTICE_ID = 'merge-dialog-stack-notice';
const ALSO_MERGES_ID = 'merge-dialog-also-merges';

/** After a 504 (GitHub accepted the merge but had not finished it) the merge
 * box is read again every `REREAD_AFTER_WRITE_MS`, at most this many times. */
const UNFINISHED_REREADS = 10;

/** The least room the method menu keeps from the window's edges. */
const MENU_MARGIN = 8;

/** Where focus goes when the merge button's step ends: the merge button, else
 * the ▾ (when the merge is blocked), else the dialog frame. */
function focusMainOrFallback(main: HTMLElement | null, caret: HTMLElement | null, frame: HTMLElement | null) {
  const target = [main, caret].find((el) => el !== null && !(el as HTMLButtonElement).disabled) ?? frame;
  target?.focus();
}

/** A held Enter / Space (auto-repeat) must not press Confirm: it may be the
 * very key press that opened step 2. */
function swallowHeldKey(e: ReactKeyboardEvent<HTMLButtonElement>) {
  if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
}

function toneClass(tone: ReasonTone | 'merged'): string {
  switch (tone) {
    case 'ok':
      return styles.lineOk;
    case 'warn':
      return styles.lineWarn;
    case 'danger':
      return styles.lineDanger;
    case 'merged':
      return styles.lineMerged;
    case 'muted':
      return styles.lineMuted;
  }
}

/**
 * The merge dialog (Issue #433, docs/design.md §16 「マージと close」), opened
 * by the header bar's Merge / Merged / Closed button (Review's, or the Develop
 * screen's, §68). Reads `mergeSessionId` (the session it was opened for) from
 * the store and renders `null` while closed, like `ReviewDialog`; `App.tsx`
 * mounts it unconditionally. Every open reads the merge box from GitHub
 * again. An open pull request shows why it cannot be merged (or that it can),
 * the method and the commit message; a merged one shows `Merged as <sha>`
 * and the clean-up; a closed one says so. Closing, reopening and the draft
 * switch are rows of the Details panel (`PrActionsSection`, §68). Failures show
 * in the dialog, not as toasts.
 *
 * The decisions (the reason line, the button words, which rows show) are in
 * `lib/mergeDialog.ts`; this component only renders them.
 */
export function MergeDialog() {
  const sessionId = useAppStore((s) => s.mergeSessionId);
  const mergeOpen = sessionId !== null;
  const setMergeSessionId = useAppStore((s) => s.setMergeSessionId);
  const setDevelopDeleteRequest = useAppStore((s) => s.setDevelopDeleteRequest);
  const playPartySnake = useAppStore((s) => s.playPartySnake);
  // The Develop screen's dialog (docs/design.md §68 「ヘッダーのマージの入口と片付け」): no Party Snake,
  // the PR's own base and head in the summary, and the worktree is what is deleted afterwards.
  // Fixed when the dialog opens: a CLI open may switch the mode while a merge is running, and the dialog
  // must stay what it was opened as (Party Snake, which delete row, the verdict's wording).
  const [develop, setDevelop] = useState(() => useAppStore.getState().appMode === 'develop');
  const setupBlocking = useSetupBlocking();
  const developShown = useAppStore((s) => s.appMode === 'develop') && !setupBlocking;
  const t = useT();

  const sessionQuery = useSession(sessionId ?? undefined);
  const reposQuery = useRepos();
  const target = sessionQuery.data === undefined ? null : sessionPrTarget(sessionQuery.data);
  const mergeQuery = useMergeInfo(sessionId ?? undefined, mergeOpen && target !== null);
  const mergeMutation = useMergePullRequest();
  const deleteBranchMutation = useDeleteBranch();
  const deleteSession = useDeleteSession();

  // What the dialog is open for: `null` while closed, else the session. Each
  // change of it (an open, or a switch to another session) starts clean
  // (render-phase, the documented "adjust state while rendering" pattern):
  // the previous open's form, error and retry must not leak.
  const openFor = mergeOpen ? sessionId : null;
  const [prevOpenFor, setPrevOpenFor] = useState<number | null>(null);
  // The cache's `dataUpdatedAt` when this open began. While it has not moved,
  // the data is the last open's answer lingering in the cache (the dialog
  // stays mounted across a close).
  const [baseline, setBaseline] = useState(0);
  // The form was last filled for this `<session>:<state>`; `null` after each
  // open. A later read of the same state (the retry, the read after a write)
  // must not wipe what is being typed.
  const [formFor, setFormFor] = useState<string | null>(null);
  const [method, setMethod] = useState<MergeMethod | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  // The failure line, as a mark: it is worded when drawn, so a language change reaches it.
  const [error, setError] = useState<ErrorMark | null>(null);
  // The split button's method menu.
  const [menuOpen, setMenuOpen] = useState(false);
  // Step 2 of a merge (GitHub's two steps): the commit message is being
  // edited and `Confirm …` is the button that merges.
  const [editing, setEditing] = useState(false);
  // A merge answered 504: GitHub may still finish it, so it is not a failure.
  const [unfinished, setUnfinished] = useState(false);
  // The re-reads after a 504 are still going (they stop after `UNFINISHED_REREADS` while the notice stays).
  const [tracking, setTracking] = useState(false);
  const unfinishedReads = useRef(0);
  const setMergeRunningFor = useAppStore((s) => s.setMergeRunningFor);
  const mergeRunningFor = mergeMutation.isPending ? (mergeMutation.variables?.sessionId ?? null) : tracking ? openFor : null;
  // Tells the store which session's merge is in flight, including the polling after a 504 (`OpenBridge` keeps
  // this dialog open then); cleared when the tracking ends and on unmount.
  useEffect(() => {
    if (mergeRunningFor === null) return;
    setMergeRunningFor(mergeRunningFor);
    return () => setMergeRunningFor(null);
  }, [mergeRunningFor, setMergeRunningFor]);
  const menuId = useId();
  // The session the one `UNKNOWN` retry has been made for.
  const [retriedFor, setRetriedFor] = useState<number | null>(null);
  // Writes in flight, set synchronously: two quick clicks cannot both pass a
  // `disabled` that only follows the next render.
  const inFlightRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<HTMLButtonElement>(null);
  const mergeButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Cancel (or Esc) in step 2 sends focus back to the merge button.
  const returnToMain = useRef(false);
  const focusedFor = useRef<string | null>(null);
  const firstFocusDone = useRef(false);
  // Counts the opens (and session switches): a late answer of an earlier one
  // must not write into this one's records.
  const openSeq = useRef(0);
  // `openFor` as the last render saw it, for a write's answer to compare with.
  const openForRef = useRef<number | null>(null);
  // The quiet re-read a few seconds after a write (GitHub's read right after
  // a write can still be the old state).
  const rereadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A write succeeded and focus may have been lost with the pressed button.
  const checkFocus = useRef(false);
  const commitsView = useAppStore((s) => s.view === 'commits');

  if (openFor !== prevOpenFor) {
    setPrevOpenFor(openFor);
    if (openFor !== null) {
      setDevelop(useAppStore.getState().appMode === 'develop');
      setBaseline(mergeQuery.dataUpdatedAt);
      setFormFor(null);
      setError(null);
      setUnfinished(false);
      setTracking(false);
      setMenuOpen(false);
      setEditing(false);
      setRetriedFor(null);
    }
  }

  // Only the last open's lingering answer counts as loading: a later read
  // (the retry, the one after a write) keeps what is on screen.
  const loading = mergeOpen && (mergeQuery.isPending || (mergeQuery.isFetching && mergeQuery.dataUpdatedAt <= baseline));
  // A failed read after the last open's answer leaves that answer in `data`:
  // it is not drawn as if it were this open's.
  const staleOnError = mergeQuery.isError && mergeQuery.dataUpdatedAt <= baseline;
  const info: MergeInfo | null = mergeOpen && !loading && !staleOnError ? (mergeQuery.data ?? null) : null;
  const errorMessage =
    mergeOpen && !loading && mergeQuery.error ? t('merge.readFailed', { message: mergeQuery.error.message }) : null;
  const formKey = info === null ? null : `${sessionId}:${info.state}`;
  const methodCount = info === null ? 0 : orderedMethods(info).length;

  // Merging is blocked (a draft, conflicts, …): the ▾ is disabled with the merge button.
  const blockedNow = info !== null && info.state === 'open' && mergeVerdict(info, t).blocked;

  // The menu is closed whenever it is not shown or cannot be used (step 2,
  // fewer than two methods, merging blocked).
  if (menuOpen && (editing || methodCount <= 1 || blockedNow)) setMenuOpen(false);

  // The form is filled again when the head changes too: the default squash
  // body lists the commits, so the old head's text would leave out the new ones.
  const fillKey = info === null ? null : `${formKey}:${info.head_sha}`;
  const filling = info !== null && fillKey !== null && formFor !== fillKey;
  // A re-read can take the chosen method away (the repository's settings).
  const methodGone = info !== null && method !== null && !info.methods.includes(method);
  if (info !== null && (filling || methodGone)) {
    if (filling) {
      setFormFor(fillKey);
      // A new state or head gets its own one retry for `UNKNOWN`.
      setRetriedFor(null);
    }
    // A new head of the same state keeps the chosen method (and step 2); a new
    // state, or a method that is no longer allowed, starts from the default.
    const sameForm = formFor !== null && formFor.startsWith(`${formKey}:`);
    const keep = sameForm && method !== null && info.methods.includes(method);
    const next = keep ? method : initialMethod(info);
    const message = next === null ? { title: '', body: '' } : defaultMessage(info, next);
    setMethod(next);
    setTitle(message.title);
    setBody(message.body);
    // The method is fixed while editing: step 2 ends with the method.
    if (!keep) setEditing(false);
  }

  // No pull request (or no session): nothing to merge here, close. A branch session's pull request
  // counts (§68 「PR の対象の解決」).
  const notPullRequest = sessionId === null || (sessionQuery.data !== undefined && target === null);
  useEffect(() => {
    if (mergeOpen && notPullRequest) setMergeSessionId(null);
  }, [mergeOpen, notPullRequest, setMergeSessionId]);

  useEffect(() => {
    openForRef.current = openFor;
  }, [openFor]);

  // Each open (or a switch to another session) gets one "first" focus.
  useEffect(() => {
    focusedFor.current = null;
    firstFocusDone.current = false;
    openSeq.current += 1;
    return () => {
      if (rereadTimer.current !== null) clearTimeout(rereadTimer.current);
      rereadTimer.current = null;
    };
  }, [openFor]);

  // A write that left the state as it was can remove the button just pressed
  // (Delete branch): focus then falls to the page, so bring it back to the frame.
  useEffect(() => {
    if (!checkFocus.current) return;
    checkFocus.current = false;
    const root = dialogRef.current;
    if (mergeOpen && root !== null && !root.contains(document.activeElement)) root.focus();
  });

  // Once the state is known: the first time in an open, on the first action
  // (the merge button of an open pull request, else its ▾; the frame for a merged
  // or closed one, and for an open one whose
  // merge and ▾ cannot be pressed). When an action then changes the state (the merge succeeded), on
  // the frame, so that a held Enter cannot press the next button unseen.
  useEffect(() => {
    const root = dialogRef.current;
    if (!mergeOpen || root === null || formKey === null || focusedFor.current === formKey) return;
    focusedFor.current = formKey;
    const first = !firstFocusDone.current;
    firstFocusDone.current = true;
    let target: HTMLElement | null = root;
    if (first) {
      target =
        root.dataset.state === 'open'
          ? (root.querySelector<HTMLElement>('button[data-first-focus]:not(:disabled)') ??
            root.querySelector<HTMLElement>('button[data-menu-trigger]:not(:disabled)'))
          : // Merged and closed: the buttons delete things, so an Enter right after
            // opening must not reach one.
            root;
    }
    (target ?? root).focus();
  }, [mergeOpen, formKey]);

  /** The Escape steps of the dialog (`Dialog`'s `onKeyDown`, called while it is front-most), and the
   * Tab that leaves the method menu. Everything else is `Dialog`'s. */
  function handleKeyDown(e: KeyboardEvent): boolean {
    if (e.key === 'Tab' && menuOpen) {
      // Leaves the menu: focus is parked on the ▾ and `Dialog`'s Tab goes on from there.
      setMenuOpen(false);
      caretRef.current?.focus();
      return false;
    }
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return false;
    e.stopImmediatePropagation();
    e.preventDefault();
    // An open method menu, then step 2, takes the Esc; the dialog stays.
    if (menuOpen) {
      setMenuOpen(false);
      caretRef.current?.focus();
    } else if (editing) {
      // Not while a write is under way.
      if (!inFlightRef.current) {
        returnToMain.current = true;
        setEditing(false);
      }
    } else {
      setMergeSessionId(null);
    }
    return true;
  }

  // Entering step 2 focuses the title (a rebase has none: the Confirm
  // button); leaving it by Cancel or Esc focuses the merge button.
  useEffect(() => {
    if (editing) {
      const root = dialogRef.current;
      (
        root?.querySelector<HTMLElement>('input[data-commit-title]') ?? root?.querySelector<HTMLElement>('button[data-confirm]')
      )?.focus();
    } else {
      // Left by Cancel or Esc, or the step ended without a press (the method
      // went away): focus lost with the removed fields goes to the main button.
      const lost = !dialogRef.current?.contains(document.activeElement) || document.activeElement === dialogRef.current;
      if (returnToMain.current || lost) {
        focusMainOrFallback(mergeButtonRef.current, caretRef.current, dialogRef.current);
      }
      returnToMain.current = false;
    }
  }, [editing]);

  // The method menu is `position: fixed` at the ▾ (the dialog scrolls, so an
  // absolute menu would be cut off at its edge): above the ▾ when it fits,
  // else below, right edges aligned. Placed again when the window resizes or
  // anything scrolls.
  useLayoutEffect(() => {
    if (!menuOpen) return;
    function place() {
      const menu = menuRef.current;
      const caret = caretRef.current;
      if (menu === null || caret === null) return;
      const at = caret.getBoundingClientRect();
      const height = menu.offsetHeight;
      const gap = 4;
      const above = at.top - gap - height >= MENU_MARGIN || at.bottom + gap + height > window.innerHeight - MENU_MARGIN;
      menu.style.top = `${Math.max(MENU_MARGIN, above ? at.top - gap - height : at.bottom + gap)}px`;
      menu.style.left = `${Math.max(MENU_MARGIN, at.right - menu.offsetWidth)}px`;
    }
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [menuOpen]);

  // The method menu: focus goes to the chosen row when it opens, and a press
  // outside it (and its ▾) closes it.
  useEffect(() => {
    if (!menuOpen) return;
    const rows = menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
    const chosen = [...(rows ?? [])].find((r) => r.getAttribute('aria-checked') === 'true');
    (chosen ?? rows?.[0])?.focus();
    function handlePointerDown(e: PointerEvent) {
      const origin = pressOrigin(e.target); // an attachment counts as its owner (§48)
      if (splitRef.current?.contains(origin as Node)) return;
      if (isPressOnLayerAbove(origin, splitRef.current)) return; // a dialog above takes this press (§48)
      if (menuRef.current?.contains(document.activeElement)) caretRef.current?.focus();
      setMenuOpen(false);
    }
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [menuOpen]);

  // The menu closed under the reader's focus (a re-read blocked merging or
  // left one method): bring focus back into the dialog.
  const menuWasOpen = useRef(false);
  useEffect(() => {
    const closed = menuWasOpen.current && !menuOpen;
    menuWasOpen.current = menuOpen;
    const root = dialogRef.current;
    if (closed && root !== null && !root.contains(document.activeElement)) {
      focusMainOrFallback(mergeButtonRef.current, caretRef.current, root);
    }
  }, [menuOpen]);

  const open = info?.state === 'open';
  const computing = open && mergeVerdict(info, t).computing;
  const retried = retriedFor === sessionId;
  const refetch = mergeQuery.refetch;
  useEffect(() => {
    if (!mergeOpen || !computing || retried) return;
    const timer = setTimeout(() => {
      // "Retried" only once the read is back, so "Still checking" does not
      // show for the moment the retry is on its way.
      const seq = openSeq.current;
      void refetch().finally(() => {
        // Not into a later open's record if the dialog was reopened meanwhile.
        if (openSeq.current === seq) setRetriedFor(sessionId);
      });
    }, UNKNOWN_RETRY_MS);
    return () => clearTimeout(timer);
  }, [mergeOpen, computing, retried, sessionId, refetch]);

  if (!mergeOpen) return null;

  const session = sessionQuery.data;
  const prNumber = target?.number ?? null;
  const repo = session ? reposQuery.data?.find((r) => r.id === session.repo_id) : undefined;
  const busy = mergeMutation.isPending || deleteBranchMutation.isPending;
  const developBase = info === null ? '' : info.base_ref_name || (session ? baseBranchName(session.base_ref) : '');
  const verdict = info !== null && open ? mergeVerdict(info, t, develop, session?.remote_head != null) : null;
  // The reason line says "still a draft" only when nothing before it in the verdict applies.
  const draftReason = info !== null && info.is_draft && info.can_merge && !info.merge_queue;
  // The one retry is done and GitHub is still working it out.
  const stillChecking = verdict?.computing === true && retried && !mergeQuery.isFetching;
  const reasonText = stillChecking ? t('merge.stillChecking') : verdict?.reason?.text;
  const methods = info === null ? [] : orderedMethods(info);
  const startAllowed = canStartMerge({ info, method, busy });
  const mergeAllowed = canConfirmMerge({ info, method, title, busy });
  const noticeText = info === null ? null : stackNotice(info, t);
  const alsoMerges = info === null ? null : alsoMergesLine(info, t);
  const describedBy = (extra: string | null) =>
    [verdict?.reason ? REASON_ID : null, extra].filter((id) => id !== null).join(' ') || undefined;

  function scheduleReread() {
    if (rereadTimer.current !== null) clearTimeout(rereadTimer.current);
    rereadTimer.current = setTimeout(() => {
      rereadTimer.current = null;
      void refetch();
    }, REREAD_AFTER_WRITE_MS);
  }

  // After a 504: read again every 3 seconds while the pull request is still
  // open, up to `UNFINISHED_REREADS` times. A change of state ends the notice
  // (and step 2). Closing the dialog clears the timer.
  function pollUnfinished() {
    if (rereadTimer.current !== null) clearTimeout(rereadTimer.current);
    const seq = openSeq.current;
    rereadTimer.current = setTimeout(() => {
      rereadTimer.current = null;
      void refetch().then((result) => {
        if (openSeq.current !== seq) return;
        if (result.data !== undefined && result.data.state !== 'open') {
          setUnfinished(false);
          setTracking(false);
          setError(null);
          setEditing(false);
          if (result.data.state === 'merged' && !develop) playPartySnake('merge');
        } else if (++unfinishedReads.current < UNFINISHED_REREADS) {
          pollUnfinished();
        } else {
          setTracking(false);
        }
      });
    }, REREAD_AFTER_WRITE_MS);
  }

  async function run(verb: MergeVerb, action: () => Promise<unknown>): Promise<boolean> {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    // The answer of a write may come after the dialog was closed or opened for
    // another session: it then touches nothing of the dialog now open (the
    // same session opened again does get it).
    const target = openForRef.current;
    const startedAt = Date.now();
    setError(null);
    setUnfinished(false);
    setTracking(false);
    try {
      await action();
      if (openForRef.current !== target) return false;
      checkFocus.current = true;
      setEditing(false);
      // The state may now be `UNKNOWN` again (after a reopen): allow one retry.
      setRetriedFor(null);
      scheduleReread();
      return true;
    } catch (err) {
      if (openForRef.current !== target) return false;
      const status = err instanceof ApiError ? err.status : null;
      if (verb === 'merge' && isUnfinishedMerge(err, Date.now() - startedAt)) {
        setUnfinished(true);
        setTracking(true);
        unfinishedReads.current = 0;
        pollUnfinished();
        return false;
      }
      if (verb === 'merge' && err instanceof ApiError && err.status === 409 && err.code === 'head_moved') {
        // The head moved after the dialog read it: show the new one.
        setError({ key: 'merge.headMoved' });
        return false;
      }
      setError({ key: mergeFailureKey(verb, status), params: { message: err instanceof Error ? err.message : String(err) } });
      return false;
    } finally {
      inFlightRef.current = false;
    }
  }

  function selectMethod(next: MergeMethod) {
    // The new method's own default text goes in when step 2 opens (as on GitHub).
    if (info !== null) setMethod(next);
  }

  function chooseFromMenu(next: MergeMethod) {
    selectMethod(next);
    setMenuOpen(false);
    focusMainOrFallback(mergeButtonRef.current, caretRef.current, dialogRef.current);
  }

  function handleMenuKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const rows = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])];
    if (rows.length === 0) return;
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
    rows[next].focus();
  }

  // Focus leaving the menu and its ▾ for elsewhere (Tab) closes it.
  function handleSplitBlur(e: FocusEvent<HTMLDivElement>) {
    const related = e.relatedTarget;
    if (related === null || splitRef.current?.contains(related as Node)) return;
    setMenuOpen(false);
  }

  // Step 1 -> 2: the commit message of the chosen method is filled afresh
  // (an earlier, cancelled edit is gone, as on GitHub).
  function startEditing() {
    if (inFlightRef.current || !startAllowed || info === null || method === null) return;
    setMenuOpen(false);
    const message = defaultMessage(info, method);
    setTitle(message.title);
    setBody(message.body);
    setEditing(true);
  }

  function cancelEditing() {
    returnToMain.current = true;
    setEditing(false);
  }

  async function handleMerge() {
    if (!mergeAllowed || info === null || method === null || sessionId === null) return;
    // The head sent is the one step 2 shows.
    const request = mergeRequestBody(method, title, body, info.head_sha);
    const ok = await run('merge', () => mergeMutation.mutateAsync({ sessionId, ...request }));
    if (ok && !develop) playPartySnake('merge');
  }

  function handleDeleteBranch() {
    if (sessionId === null) return;
    void run('delete branch', () => deleteBranchMutation.mutateAsync({ sessionId }));
  }

  async function handleDeleteSession() {
    if (!session) return;
    // The confirmation is the session list's own. The dialog closes once it is
    // confirmed: the session is about to go.
    if (await confirmAndDeleteSession(session, deleteSession.mutate)) setMergeSessionId(null);
  }

  // The Develop screen holds the worktree rows, so it opens its own confirmation (`DeleteWorktreeDialog`, §59 「削除」).
  function handleDeleteWorktree() {
    if (sessionId === null) return;
    setDevelopDeleteRequest(sessionId);
    setMergeSessionId(null);
  }

  const prUrl = repo && prNumber !== null ? pullRequestUrl(repo, prNumber) : null;
  const deleteBranchRow =
    info !== null && showDeleteBranch(info) ? (
      <Button disabled={busy} title={info.head_branch ?? undefined} onClick={handleDeleteBranch}>
        {t('merge.deleteBranchBefore')}
        <span className={styles.branch}>{info.head_branch}</span>
        {t('merge.deleteBranchAfter')}
      </Button>
    ) : null;
  // The default-branch row (the repository's own clone) cannot be deleted from Develop, so no button there (§68).
  const cloneRow = repo !== undefined && session !== undefined && session.id === repo.clone_session_id && !repo.clone_missing;
  // Opened in Develop but the mode switched meanwhile (a CLI open during the merge) or the Setup screen
  // covers Develop (§7 「セッションを開く間の表示」): the Develop screen that would draw the confirmation is
  // not mounted, so no button. It shows again when the screen comes back.
  const deleteSessionRow = develop ? (
    cloneRow || !developShown ? null : (
      <Button disabled={busy} onClick={handleDeleteWorktree}>
        {t('merge.deleteWorktree')}
      </Button>
    )
  ) : (
    <Button disabled={busy} onClick={() => void handleDeleteSession()}>
      {t('merge.deleteSession')}
    </Button>
  );

  return (
    <Dialog
      ref={dialogRef}
      // What the first-focus effect reads.
      frameData={{ state: info?.state }}
      title={
        <>
          {prNumber !== null && <span className={styles.num}>{t('common.prNumber', { n: prNumber })}</span>}{' '}
          {session?.kind.type === 'local_branch' ? (session.branch_pr?.title ?? '') : (session?.title ?? '')}
          {session && <span className={styles.sha}> @ {shortSha(develop ? (info?.head_sha ?? target?.headSha ?? session.head_sha) : session.head_sha)}</span>}
        </>
      }
      onClose={() => setMergeSessionId(null)}
      onKeyDown={handleKeyDown}
    >
      {loading && (
        <div className={`${styles.line} ${toneClass('muted')}`}>
          <span className={styles.spin} aria-hidden="true" />
          <span>{t('common.checkingPullRequest')}</span>
        </div>
      )}
      {errorMessage !== null && <div className={`${styles.line} ${toneClass('danger')}`}>{errorMessage}</div>}

      {info !== null && open && (
        <>
          {verdict?.reason && (
            <div id={REASON_ID} role="status" className={`${styles.line} ${toneClass(verdict.reason.tone)}`}>
              <span>{reasonText}</span>
              {verdict.reason.link && prUrl !== null && (
                <a className={styles.link} href={prUrl} {...externalLinkClickHandlers(prUrl)}>
                  {t('common.openOnGitHub')}
                </a>
              )}
              {/* The switch itself is the Details panel's Ready for review row (§68 「draft ⇄ ready for review」). */}
              {draftReason && info.can_update && <span>{t('merge.reason.draftHint')}</span>}
            </div>
          )}
          {info.local_head_differs && (
            <div className={`${styles.line} ${toneClass('warn')}`} data-local-head-differs="">
              <span>{t('merge.localHeadDiffers')}</span>
            </div>
          )}
          {methods.length === 0 && (
            <div className={`${styles.line} ${toneClass('danger')}`}>
              <span>{t('merge.noMethod')}</span>
            </div>
          )}
          {editing && method !== null && hasCommitMessage(method) && (
            <>
              <TextInput
                type="text"
                className={styles.titleInput}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                aria-label={t('merge.commitTitle')}
                data-commit-title=""
                disabled={busy}
              />
              <TextArea
                className={styles.textarea}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                aria-label={t('merge.commitMessage')}
                disabled={busy}
              />
            </>
          )}
          {editing && method !== null && alsoMerges !== null && (
            <div id={ALSO_MERGES_ID} className={styles.alsoMerges}>
              {alsoMerges}
            </div>
          )}
          <div className={styles.head}>
            {t('merge.summary.merges')}
            <span className={styles.mono}>{shortSha(info.head_sha)}</span>
            {develop ? (
              <>
                {/* `base_ref_name` is empty when GitHub did not tell it: the session's own base then. */}
                {developBase !== '' && (
                  <>
                    {t('merge.summary.into')}
                    <span className={styles.mono}>{developBase}</span>
                  </>
                )}
                {t('merge.summary.prHead')}
              </>
            ) : (
              <>
                {session && (
                  <>
                    {t('merge.summary.into')}
                    <span className={styles.mono}>{baseBranchName(session.base_ref)}</span>
                  </>
                )}
                {session
                  ? commitsView
                    ? t('merge.summary.sessionHead')
                    : t('merge.summary.viewedHead')
                  : commitsView
                    ? t('merge.summary.noBase.sessionHead')
                    : t('merge.summary.noBase.viewedHead')}
              </>
            )}
          </div>
          {!editing && noticeText !== null && (
            <div id={STACK_NOTICE_ID} className={`${styles.line} ${styles.stackNotice} ${toneClass('warn')}`} data-stack-notice="">
              <span>{noticeText}</span>
              <ul className={styles.stackList}>
                {stackBelow(info).map((p) => {
                  const url = repo ? pullRequestUrl(repo, p.number) : null;
                  return (
                    <li key={p.number} className={styles.stackRow}>
                      {url !== null ? (
                        <a className={styles.stackLink} href={url} {...externalLinkClickHandlers(url)}>
                          #{p.number}
                        </a>
                      ) : (
                        <span>#{p.number}</span>
                      )}
                      <span className={styles.stackTitle}>{p.title}</span>
                      {p.is_draft && <Badge look="outline" tone="muted">{t('common.draft')}</Badge>}
                      <span className={styles.mono}>{shortSha(p.head_sha)}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <ButtonRow className={styles.actions}>
            {editing && method !== null ? (
              <>
                <Button disabled={busy} onClick={cancelEditing}>
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="primary"
                  tone="ok"
                  busy={mergeMutation.isPending}
                  data-confirm=""
                  onKeyDown={swallowHeldKey}
                  aria-describedby={describedBy(alsoMerges !== null ? ALSO_MERGES_ID : null)}
                  disabled={!mergeAllowed}
                  onClick={() => void handleMerge()}
                >
                  {mergeMutation.isPending ? t('merge.merging') : confirmMergeLabel(method, t)}
                </Button>
              </>
            ) : (
              <div className={styles.split} ref={splitRef} onBlur={handleSplitBlur}>
                <Button
                  variant="primary"
                  tone="ok"
                  className={methods.length > 1 ? styles.mergeMain : undefined}
                  busy={mergeMutation.isPending}
                  data-first-focus=""
                  ref={mergeButtonRef}
                  aria-describedby={describedBy(noticeText !== null ? STACK_NOTICE_ID : null)}
                  disabled={!startAllowed}
                  onClick={startEditing}
                >
                  {mergeMutation.isPending ? t('merge.merging') : method === null ? t('merge.merge') : withEllipsis(methodLabel(method, t))}
                </Button>
                {methods.length > 1 && (
                  <Button
                    variant="primary"
                    tone="ok"
                    className={styles.mergeCaret}
                    data-menu-trigger=""
                    ref={caretRef}
                    aria-label={t('merge.chooseMethod')}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    aria-controls={menuOpen ? menuId : undefined}
                    disabled={!startAllowed}
                    onClick={() => {
                      if (!inFlightRef.current) setMenuOpen((v) => !v);
                    }}
                  >
                    ▾
                  </Button>
                )}
                {menuOpen && methods.length > 1 && (
                  <div className={styles.menu} id={menuId} role="menu" aria-label={t('merge.methodMenu')} ref={menuRef} onKeyDown={handleMenuKeyDown}>
                    {methods.map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="menuitemradio"
                        tabIndex={-1}
                        aria-checked={m === method}
                        className={styles.menuItem}
                        onClick={() => chooseFromMenu(m)}
                      >
                        <span className={styles.menuCheck} aria-hidden="true">
                          {m === method ? '✓' : ''}
                        </span>
                        <span className={styles.menuText}>
                          <span className={styles.menuName}>{methodLabel(m, t)}</span>
                          <span className={styles.menuDesc}>{methodDescription(m, t)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </ButtonRow>
        </>
      )}

      {info !== null && info.state === 'merged' && (
        <>
          <div className={`${styles.line} ${toneClass('merged')}`}>
            <span>{mergedLine(info, t)}</span>
          </div>
          <div className={styles.secondary} data-actions="">
            <ButtonRow>
              {deleteBranchRow}
              {deleteSessionRow}
            </ButtonRow>
          </div>
        </>
      )}

      {info !== null && info.state === 'closed' && (
        <>
          <div className={`${styles.line} ${toneClass('muted')}`}>
            <span>{t('merge.closedLine')}</span>
          </div>
          <div className={styles.secondary} data-actions="">
            <ButtonRow>
              {deleteBranchRow}
              {deleteSessionRow}
            </ButtonRow>
          </div>
        </>
      )}

      {unfinished && info?.state === 'open' && (
        <div className={`${styles.line} ${toneClass('warn')}`} role="status" data-unfinished="">
          {t('merge.unfinished')}
        </div>
      )}
      {error !== null && (
        <div className={`${styles.line} ${toneClass('danger')}`} role="alert">
          {errorMarkText(t, error)}
        </div>
      )}
    </Dialog>
  );
}
