// The setup script's log (Issue #416, docs/design.md §39「画面」): the state at the top right, the
// repository's `Script` field (the same `setup_script` as `RepositorySettingsDialog`'s, with `Save`),
// the end of the log (monospace, scrolling; while the script runs it is asked for every second and the
// view follows the tail), `Cancel run` / `Run` (before the first run) / `Run again` / `Save & Run`
// (the script is edited), and `Close`. Opened from `Running setup script…` in the footer, the `⚠ N`
// list's `View log`, and the header's `…` menu.
//
// `run` / `cancel` / save errors (409 while a run is going or the worktree is missing, 400 for no
// script) are shown in the dialog. The shell, Escape / Tab and the focus are `Dialog`'s (docs/design.md
// §48); nothing closes it while a save is in flight (`busy`).

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { useCancelSetupScript, useRunSetupScript, useSetupLog, useUpdateRepoSetupScript } from '../../api/queries';
import { ApiError } from '../../api/client';
import type { RepoRecord, SetupScriptRun, WorktreeStatus } from '../../api/types';
import { useT } from '../../i18n';
import type { Key } from '../../i18n/en';
import { errorMarkText, errorOrKey } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { setupRunRefusedKey, setupStatusLabel } from '../../lib/setupScript';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { TextArea } from '../Field/TextArea';
import styles from './SetupLogDialog.module.css';

const SCRIPT_ID = 'setup-log-script';
const SCRIPT_HINT_ID = 'setup-log-script-hint';

/** How close to the bottom (px) the log counts as "at the tail" and keeps following it. */
const FOLLOW_SLACK_PX = 24;

interface Props {
  sessionId: number;
  /** `SessionInfo.setup`: the state the session says (the log response carries a fresher one). */
  setup: SetupScriptRun | null;
  /** The session's repository (its `setup_script` is the `Script` field's saved value); `null` before
   * the repositories have loaded: the field is left out. */
  repo: Pick<RepoRecord, 'id' | 'owner' | 'name' | 'setup_script'> | null;
  /** `SessionInfo.worktree_status`: `Run` is off while the session has no slot (`preparing` /
   * `unassigned`, docs/design.md §42; the server would answer 409). Omitted: not known. */
  worktreeStatus?: WorktreeStatus;
  onClose: () => void;
  /** Where focus goes on close when the element that had it is gone (the `⚠ N` row's `View log`
   * and the `…` menu's row vanish when the dialog opens): the diff pane. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

const FOCUSABLE = 'button:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function SetupLogDialog({ sessionId, setup: sessionSetup, repo, worktreeStatus, onClose, fallbackFocusRef }: Props) {
  const t = useT();
  const language = useAppStore((s) => s.language);
  const dialogRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLPreElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  // Whether the log is scrolled to its end: then a longer log keeps it there; scrolling up stops it.
  const followingRef = useRef(true);

  const logQuery = useSetupLog(sessionId, true);
  const run = useRunSetupScript();
  const cancel = useCancelSetupScript();
  const update = useUpdateRepoSetupScript();
  const [error, setError] = useState<ErrorMark | null>(null);
  // The textarea's text while it differs from the saved value; `null` follows the repository's value
  // (changed elsewhere, it shows here too), and typing the saved value back returns to following.
  const [draft, setDraft] = useState<string | null>(null);
  const saved = repo?.setup_script ?? '';
  const script = draft ?? saved;
  const dirty = draft !== null && draft !== saved;
  // No script to run (the server answers 400): only when the field is there to say so.
  const scriptEmpty = repo !== null && script.trim() === '';
  const saving = update.isPending;

  const setup = logQuery.data?.setup ?? sessionSetup;
  const running = setup?.status === 'running';
  // §42: no slot yet, so there is nowhere to run. The row in the `⚠ N` list has `Prepare worktree`.
  const noWorktree = worktreeStatus === 'preparing' || worktreeStatus === 'unassigned';
  const busy = run.isPending || cancel.isPending || saving;
  const status = setupStatusLabel(setup, t);

  /** The Close button; the unsaved edit goes with the dialog. A no-op while a save is in flight (`Dialog`'s `busy` guards the other ways out). */
  function requestClose() {
    if (saving) return;
    onClose();
  }

  // The session's state moved (`SessionUpdated`: it started, ended, was canceled): read the log once
  // more so the end of it is not left a second behind.
  const { refetch } = logQuery;
  const sessionSetupKey = sessionSetup === null ? '' : `${sessionSetup.status}|${sessionSetup.finished_at ?? ''}`;
  // The error of a run / cancel is about the state it was pressed in: a change drops it.
  const [prevSetupKey, setPrevSetupKey] = useState(sessionSetupKey);
  if (sessionSetupKey !== prevSetupKey) {
    setPrevSetupKey(sessionSetupKey);
    setError(null);
  }
  const firstSync = useRef(true);
  useEffect(() => {
    if (firstSync.current) {
      firstSync.current = false;
      return;
    }
    void refetch();
  }, [sessionSetupKey, refetch]);

  const log = logQuery.data?.log;
  // Never run (`Not run yet`): no log area and no truncated line until a run starts (§39, Issue #786).
  // A failed load still shows its message.
  const showLog = setup !== null || logQuery.isError;
  useLayoutEffect(() => {
    const el = logRef.current;
    if (el && followingRef.current) el.scrollTop = el.scrollHeight;
  }, [log, showLog]);

  function onLogScroll() {
    const el = logRef.current;
    if (!el) return;
    followingRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  }

  // Focus fell to <body> (a pressed button went disabled): the key must not reach the page's shortcuts,
  // so it goes to the dialog. Tab is `Dialog`'s (from outside, the first element; Shift+Tab, the last).
  // Called only while this is the front-most dialog. Cmd / Ctrl keys (Cmd+R ...) are the browser's.
  function swallowKeysFromBody(e: KeyboardEvent): boolean {
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (e.key === 'Escape' || e.key === 'Tab' || !dialog || (active !== null && active !== document.body) || e.metaKey || e.ctrlKey) {
      return false;
    }
    e.stopImmediatePropagation();
    e.preventDefault();
    dialog.focus();
    return true;
  }

  /** Saves the field (empty or whitespace only is "no script"); false when it failed (the error is shown). */
  async function save(): Promise<boolean> {
    if (!repo || busy) return false;
    setError(null);
    try {
      await update.mutateAsync({ repoId: repo.id, setupScript: script.trim() === '' ? null : script });
    } catch (err) {
      setError(errorOrKey(err, 'setupLog.saveFailed'));
      return false;
    }
    // The pressed Save goes disabled (nothing left to save): keep focus in the field.
    if (document.activeElement === saveRef.current) textareaRef.current?.focus();
    setDraft(null);
    return true;
  }

  async function saveAndRun() {
    if (await save()) await act(run, 'setupLog.runFailed');
  }

  async function act(mutation: typeof run | typeof cancel, failure: Key) {
    if (busy) return;
    setError(null);
    if (mutation === run) followingRef.current = true;
    try {
      await mutation.mutateAsync(sessionId);
    } catch (err) {
      const refused = err instanceof ApiError ? setupRunRefusedKey(err.code) : null;
      setError(refused !== null ? { key: refused } : errorOrKey(err, failure));
    }
  }

  const statusClass = {
    running: styles.statusRunning,
    ok: styles.statusOk,
    danger: styles.statusDanger,
    muted: styles.statusMuted,
  }[status.tone];

  return (
    <Dialog
      ref={dialogRef}
      title={t('common.setupScript')}
      size="lg"
      busy={saving}
      tabSelector={FOCUSABLE}
      fallbackFocus={fallbackFocusRef}
      // Rendered inside the diff view, whose single-key shortcuts must not see this dialog's keys.
      isolateKeys
      onClose={onClose}
      onKeyDown={swallowKeysFromBody}
      headerExtra={
        <span
          className={`${styles.status} ${statusClass}`}
          role="status"
          title={setup?.finished_at ? t('setupLog.finished', { time: new Date(setup.finished_at).toLocaleString(language) }) : undefined}
        >
          {status.tone === 'running' && <span className={styles.ring} aria-hidden="true" />}
          {status.text}
        </span>
      }
    >
      {repo && (
        <div className={styles.scriptField}>
          <label className={styles.scriptLabel} htmlFor={SCRIPT_ID}>
            {t('setupLog.script')}
          </label>
          <TextArea
            id={SCRIPT_ID}
            ref={textareaRef}
            className={styles.textarea}
            value={script}
            onChange={(e) => setDraft(e.target.value === saved ? null : e.target.value)}
            readOnly={saving}
            mono
            wrap="off"
            rows={5}
            spellCheck={false}
            aria-describedby={SCRIPT_HINT_ID}
          />
          <div id={SCRIPT_HINT_ID} className={styles.hint}>
            {t('common.setupScriptHint')}
            <br />
            {t('setupLog.shared', { repo: `${repo.owner}/${repo.name}` })}
          </div>
          <div className={styles.caution}>{t('common.setupScriptCaution')}</div>
          <ButtonRow>
            <Button ref={saveRef} onClick={() => void save()} disabled={!dirty || busy}>
              {t('common.save')}
            </Button>
          </ButtonRow>
        </div>
      )}
      {showLog && logQuery.data?.truncated && <div className={styles.truncated}>{t('setupLog.truncated')}</div>}
      {showLog && (
        <pre
          ref={logRef}
          className={log ? styles.log : `${styles.log} ${styles.logEmpty}`}
          tabIndex={0}
          aria-label={t('setupLog.logAria')}
          onScroll={onLogScroll}
        >
          {logQuery.isError ? t('common.logLoadFailed', { message: logQuery.error.message }) : log ? log : logQuery.isPending ? '' : t('setupLog.empty')}
        </pre>
      )}
      {error && (
        <div className={styles.error} role="alert">
          {errorMarkText(t, error)}
        </div>
      )}
      {noWorktree && !running && (
        <div className={styles.hint}>
          {worktreeStatus === 'preparing' ? t('setupLog.disabled.preparing') : t('setupLog.disabled.unassigned')}
        </div>
      )}
      <ButtonRow className={styles.actions}>
        <Button onClick={requestClose} disabled={saving}>
          {t('common.close')}
        </Button>
        {running ? (
          <Button tone="danger" onClick={() => void act(cancel, 'setupLog.cancelFailed')} disabled={busy}>
            {t('setupLog.cancelRun')}
          </Button>
        ) : (
          <Button
            variant="primary"
            onClick={() => void (dirty ? saveAndRun() : act(run, 'setupLog.runFailed'))}
            disabled={busy || scriptEmpty || noWorktree}
          >
            {dirty ? t('setupLog.saveAndRun') : setup === null ? t('common.run') : t('setupLog.runAgain')}
          </Button>
        )}
      </ButtonRow>
    </Dialog>
  );
}
