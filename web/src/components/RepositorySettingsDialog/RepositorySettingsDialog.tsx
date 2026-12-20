// A repository's settings: the setup script that runs each time a managed worktree is given to a session
// (Issue #416, docs/design.md §39「画面」) and the number of managed worktrees kept for its sessions (Issue #837,
// §42「上限と設定」). Opened from the gear on a session-list repo header.
//
// The shell, Escape / Tab, the focus and the "no close while in flight" guard (`busy`) are `Dialog`'s
// (docs/design.md §48). Save sends `PATCH /api/repos/{id}`; a failure is
// shown in the dialog, which stays open. The number is saved with `PUT /api/repos/{id}/settings`, after
// the script, and only when it changed. `Review requests` (§45) goes in the same `PUT`; only the fields that changed are sent.

import { useRef, useState } from 'react';

import { useRepoSettings, useUpdateRepoSettings, useUpdateRepoSetupScript } from '../../api/queries';
import type { RepoRecord, RepoSettingsPatch } from '../../api/types';
import { useT } from '../../i18n';
import { errorMarkText, errorOrKey, failureMark } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { MAX_WORKTREES_LIMIT, parseMaxManagedWorktrees } from '../../lib/managedWorktrees';
import { Dialog } from '../Dialog/Dialog';
import formStyles from '../NewSessionForm/NewRepositoryDialog.module.css';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Checkbox } from '../Field/Checkbox';
import { TextArea } from '../Field/TextArea';
import { TextInput } from '../Field/TextInput';
import styles from './RepositorySettingsDialog.module.css';

const FOCUSABLE = 'button:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

const MAX_WORKTREES_ID = 'repo-settings-max-worktrees';
const REVIEW_REQUESTS_ID = 'repo-settings-review-requests';

interface Props {
  repo: Pick<RepoRecord, 'id' | 'owner' | 'name' | 'setup_script'>;
  /** Closed with or without saving (Escape, backdrop, ×, Cancel, a successful Save). */
  onClose: () => void;
}

export function RepositorySettingsDialog({ repo, onClose }: Props) {
  const t = useT();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const maxRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const update = useUpdateRepoSetupScript();
  const updateSettings = useUpdateRepoSettings(repo.id);
  const settings = useRepoSettings(repo.id);

  const [script, setScript] = useState(repo.setup_script ?? '');
  const [error, setError] = useState<ErrorMark | null>(null);
  // The field's text while it was edited; `null` follows the saved value (which arrives after the
  // dialog opens, and may be changed elsewhere).
  const [maxDraft, setMaxDraft] = useState<string | null>(null);
  const savedMax = settings.data?.max_managed_worktrees ?? null;
  const maxText = maxDraft ?? (savedMax === null ? '' : String(savedMax));
  const [maxInvalid, setMaxInvalid] = useState(false);
  // The checkbox the same way: `null` follows the saved value until it is clicked.
  const [autoDraft, setAutoDraft] = useState<boolean | null>(null);
  const savedAuto = settings.data?.auto_review_sessions ?? false;
  const autoChecked = autoDraft ?? savedAuto;
  const pending = update.isPending || updateSettings.isPending;

  /** Cancel; a no-op while the request is in flight. */
  function requestClose() {
    if (pending) return;
    onClose();
  }

  /** Focus fell to <body> (Save went disabled while saving, and the save failed): the key must not
   * reach the page's shortcuts. Tab comes back to the first element, the others to the dialog. Called
   * only while this is the front-most dialog. Cmd / Ctrl keys (Cmd+R ...) are the browser's. */
  function swallowKeysFromBody(e: KeyboardEvent): boolean {
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (e.key === 'Escape' || !dialog || (active !== null && active !== document.body) || e.metaKey || e.ctrlKey) return false;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Tab') dialog.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    else dialog.focus();
    return true;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    // Checked before anything is sent: an out-of-range number saves nothing.
    const max = parseMaxManagedWorktrees(maxText);
    if (max === 'invalid') {
      setMaxInvalid(true);
      maxRef.current?.focus();
      return;
    }
    setMaxInvalid(false);
    try {
      // Empty or whitespace only is "no script"; the server stores it as null too.
      await update.mutateAsync({ repoId: repo.id, setupScript: script.trim() === '' ? null : script });
    } catch (err) {
      setError(errorOrKey(err, 'repoSettings.saveScriptFailed'));
      return;
    }
    // One PUT for the fields that changed. Never `auto_review_sessions_since`: the server writes
    // it, and rejects it in a body.
    const patch: RepoSettingsPatch = {};
    if (maxDraft !== null && max !== savedMax) patch.max_managed_worktrees = max;
    if (autoDraft !== null && autoDraft !== savedAuto) patch.auto_review_sessions = autoDraft;
    if (Object.keys(patch).length > 0) {
      try {
        await updateSettings.mutateAsync(patch);
      } catch (err) {
        setError(failureMark(err, 'repoSettings.settingsNotSaved', 'repoSettings.settingsNotSavedPlain'));
        return;
      }
    }
    onClose();
  }

  return (
    <Dialog
      ref={dialogRef}
      title={t('repoSettings.title', { repo: `${repo.owner}/${repo.name}` })}
      size="sm"
      busy={pending}
      initialFocus={textareaRef}
      // Drawn inside the session panel, whose own keydown handler (Arrow / Enter navigation) would
      // otherwise see this textarea's keys.
      isolateKeys
      onClose={onClose}
      onKeyDown={swallowKeysFromBody}
    >
      <form className={formStyles.form} onSubmit={handleSubmit}>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="repo-settings-setup-script">
            {t('common.setupScript')}
          </label>
          <TextArea
            id="repo-settings-setup-script"
            ref={textareaRef}
            className={styles.textarea}
            value={script}
            onChange={(e) => setScript(e.target.value)}
            readOnly={pending}
            mono
            wrap="off"
            spellCheck={false}
            aria-describedby="repo-settings-setup-script-hint"
          />
          <div id="repo-settings-setup-script-hint" className={formStyles.hint}>
            {t('common.setupScriptHint')}
          </div>
          <div className={styles.caution}>
            {t('common.setupScriptCaution')}
          </div>
        </div>

        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor={MAX_WORKTREES_ID}>
            {t('repoSettings.maxWorktrees')}
          </label>
          <TextInput
            id={MAX_WORKTREES_ID}
            ref={maxRef}
            className={styles.number}
            type="text"
            inputMode="numeric"
            placeholder={t('repoSettings.maxPlaceholder')}
            value={maxText}
            onChange={(e) => {
              setMaxDraft(e.target.value);
              setMaxInvalid(false);
            }}
            // Read-only until the saved number has arrived: typing before it would be replaced by it.
            readOnly={pending || settings.isPending}
            autoComplete="off"
            invalid={maxInvalid}
            aria-describedby={maxInvalid ? `${MAX_WORKTREES_ID}-hint ${MAX_WORKTREES_ID}-error` : `${MAX_WORKTREES_ID}-hint`}
          />
          <div id={`${MAX_WORKTREES_ID}-hint`} className={formStyles.hint}>
            {t('repoSettings.maxHint')}
          </div>
          {maxInvalid && (
            <div id={`${MAX_WORKTREES_ID}-error`} className={formStyles.error} role="alert">
              {t('repoSettings.maxInvalid', { max: MAX_WORKTREES_LIMIT })}
            </div>
          )}
        </div>

        <div className={formStyles.field} role="group" aria-labelledby={`${REVIEW_REQUESTS_ID}-label`}>
          <div id={`${REVIEW_REQUESTS_ID}-label`} className={formStyles.label}>
            {t('repoSettings.reviewRequests')}
          </div>
          <Checkbox
            checked={autoChecked}
            onChange={(e) => setAutoDraft(e.target.checked)}
            // Disabled until the saved value has arrived (and for good if it never does): clicking before it would be replaced by it.
            disabled={pending || settings.data === undefined}
            aria-describedby={`${REVIEW_REQUESTS_ID}-hint`}
            label={t('repoSettings.autoSessions')}
          />
          {/* Not the Checkbox's `hint`: that sits inside the `<label>` and would change its text, which the
              existing DOM tests read (docs/design.md §52). */}
          <div id={`${REVIEW_REQUESTS_ID}-hint`} className={`${formStyles.hint} ${styles.checkHint}`}>
            {t('repoSettings.autoSessionsHint')}
          </div>
          {settings.isError && <div className={formStyles.error}>{t('repoSettings.loadFailed')}</div>}
        </div>

        {error && <div className={formStyles.error}>{errorMarkText(t, error)}</div>}

        <ButtonRow className={formStyles.actions}>
          <Button onClick={requestClose} disabled={pending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={pending}>
            {t('common.save')}
          </Button>
        </ButtonRow>
      </form>
    </Dialog>
  );
}
