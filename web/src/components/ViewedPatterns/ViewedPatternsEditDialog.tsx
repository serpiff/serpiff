import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useRepoSettings, useRepos, useSession, useUpdateRepoSettings, useViewedPatternsMatches } from '../../api/queries';
import { useT } from '../../i18n';
import { errorMarkText } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { hasPatterns, invalidPatternMark, isInvalidPattern, matchesText } from '../../lib/viewedPatterns';
import { buildRepoLabels, repoText } from '../../lib/repoLabels';
import { useAppStore } from '../../store';
import type { ViewedPatternsDialogState } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import { TextArea } from '../Field/TextArea';
import styles from './ViewedPatterns.module.css';
import { markByPatternWithToast } from './run';

const TEXTAREA_ID = 'viewed-patterns-edit-text';
const ERROR_ID = 'viewed-patterns-edit-error';

/** The textarea's hint: example patterns (`.gitignore` syntax), not a sentence, so not translated. */
const PATTERN_EXAMPLE = '*_test.go\n*.snap\ntestdata/';

/** How long after the last keystroke the count of matching files is asked for. */
export const COUNT_DEBOUNCE_MS = 300;

interface Draft {
  text: string;
  auto: boolean;
  confirm: boolean;
}

/**
 * The editor of the repository's Viewed patterns (Issue #773, docs/design.md §40 「画面」): the
 * patterns, a live count of the files they match in this session, and the two options. Reads
 * `viewedPatternsDialog` from the store and renders nothing unless it is the `edit` one.
 */
export function ViewedPatternsEditDialog() {
  const dialog = useAppStore((s) => s.viewedPatternsDialog);
  if (dialog === null || dialog.kind !== 'edit') return null;
  return <EditBody dialog={dialog} />;
}

function EditBody({ dialog }: { dialog: ViewedPatternsDialogState }) {
  const { sessionId } = dialog;
  const t = useT();
  const setDialog = useAppStore((s) => s.setViewedPatternsDialog);
  const session = useSession(sessionId).data;
  const repoId = session?.repo_id;
  const repos = useRepos().data;
  const repo = repos?.find((r) => r.id === repoId);
  const labels = useMemo(() => buildRepoLabels(repos ?? []), [repos]);
  const settingsQuery = useRepoSettings(repoId);
  const save = useUpdateRepoSettings(repoId ?? -1);
  const qc = useQueryClient();

  // The form starts from the saved settings once they have been read afresh (a copy cached from
  // an earlier open is not trusted), and is the user's after that.
  const [draft, setDraft] = useState<Draft | null>(null);
  if (draft === null && settingsQuery.data && !settingsQuery.isFetching) {
    setDraft({
      text: settingsQuery.data.viewed_patterns,
      auto: settingsQuery.data.viewed_patterns_auto,
      confirm: settingsQuery.data.viewed_patterns_confirm,
    });
  }
  const savedText = settingsQuery.data?.viewed_patterns;

  // The text the count is asked for: the draft, a moment after the last keystroke.
  const [typed, setTyped] = useState<string | null>(null);
  const draftText = draft?.text;
  useEffect(() => {
    if (draftText === undefined) return;
    const timer = setTimeout(() => setTyped(draftText), COUNT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draftText]);
  const asked = typed ?? savedText;
  // The saved patterns are the confirmation's query too (one read serves both).
  const matchesQuery = useViewedPatternsMatches(sessionId, asked === savedText ? undefined : asked, draft !== null);

  const [saveError, setSaveError] = useState<ErrorMark | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  function close() {
    setDialog(null);
  }

  // The textarea is disabled until the settings arrive: focus it once when it becomes usable,
  // unless focus has already moved on from the dialog itself (Tab to Cancel meanwhile).
  const ready = draft !== null;
  useEffect(() => {
    if (ready && document.activeElement === dialogRef.current) textareaRef.current?.focus();
  }, [ready]);

  /** Saves the draft; false (with the error shown) when it did not go through. */
  async function saveDraft(): Promise<boolean> {
    if (draft === null) return false;
    setSaveError(null);
    try {
      await save.mutateAsync({
        viewed_patterns: draft.text,
        viewed_patterns_auto: draft.auto,
        viewed_patterns_confirm: draft.confirm,
      });
      return true;
    } catch (err) {
      setSaveError(
        isInvalidPattern(err)
          ? invalidPatternMark(err)
          : { key: 'viewedPatterns.saveFailed', params: { message: err instanceof Error ? err.message : String(err) } },
      );
      return false;
    }
  }

  // What applying does with the saved settings: the confirmation (the list is read again with the
  // new patterns), or the mark itself.
  async function applySaved(confirm: boolean) {
    if (confirm) {
      setDialog({ kind: 'confirm', sessionId, fromEdit: true });
    } else {
      setDialog(null);
      await markByPatternWithToast(qc, sessionId);
    }
  }

  // Apply: save the draft if it was edited, then apply. Patterns emptied (only reachable by an
  // edit) have nothing to apply: saving them closes the dialog.
  async function handleApply() {
    if (draft === null) return;
    if (edited && !(await saveDraft())) return;
    if (!hasPatterns(draft.text)) {
      close();
      return;
    }
    await applySaved(draft.confirm);
  }

  // The draft differs from the saved settings: Apply saves it first.
  const saved = settingsQuery.data;
  const edited =
    draft !== null &&
    saved !== undefined &&
    (draft.text !== saved.viewed_patterns || draft.auto !== saved.viewed_patterns_auto || draft.confirm !== saved.viewed_patterns_confirm);

  const matchesError = matchesQuery.isError && isInvalidPattern(matchesQuery.error) ? invalidPatternMark(matchesQuery.error) : null;
  const errorMark = saveError ?? matchesError;
  const errorText = errorMark === null ? null : errorMarkText(t, errorMark);
  const count = matchesQuery.data ? matchesQuery.data.to_mark.length + matchesQuery.data.already_viewed.length : null;
  const title = repo ? t('viewedPatterns.titleRepo', { repo: repoText(labels, repo) }) : t('viewedPatterns.title');

  return (
    <Dialog ref={dialogRef} title={title} className={styles.dialog} initialFocus={textareaRef} onClose={close}>
      <label htmlFor={TEXTAREA_ID} className={styles.label}>
        {t('viewedPatterns.edit.label')}
      </label>
      <TextArea
        id={TEXTAREA_ID}
        ref={textareaRef}
        className={styles.textarea}
        value={draft?.text ?? ''}
        disabled={draft === null}
        spellCheck={false}
        placeholder={PATTERN_EXAMPLE}
        mono
        invalid={errorText !== null}
        aria-describedby={errorText !== null ? ERROR_ID : undefined}
        onChange={(e) => {
          setDraft({ ...(draft as Draft), text: e.target.value });
          setSaveError(null);
        }}
      />
      {errorText !== null ? (
        <div id={ERROR_ID} className={`${styles.line} ${styles.lineDanger}`} role="alert">
          {errorText}
        </div>
      ) : (
        <div className={styles.matches}>
          {settingsQuery.isError
            ? t('viewedPatterns.settingsFailed', { message: settingsQuery.error.message })
            : count !== null
              ? matchesText(count, t)
              : ' '}
        </div>
      )}

      <div className={styles.checks}>
        <Checkbox
          checked={draft?.auto ?? false}
          disabled={draft === null}
          onChange={(e) => setDraft({ ...(draft as Draft), auto: e.target.checked })}
          label={t('viewedPatterns.edit.auto')}
        />
        <Checkbox
          checked={draft?.confirm ?? true}
          disabled={draft === null}
          onChange={(e) => setDraft({ ...(draft as Draft), confirm: e.target.checked })}
          label={t('viewedPatterns.edit.ask')}
        />
      </div>

      <ButtonRow className={styles.actions}>
        <Button onClick={close}>{t('common.cancel')}</Button>
        <Button
          variant="primary"
          disabled={draft === null || save.isPending || (!edited && !hasPatterns(draft.text))}
          onClick={() => void handleApply()}
        >
          {draft?.confirm === false ? t('viewedPatterns.apply') : t('viewedPatterns.applyAsk')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
