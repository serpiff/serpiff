import { useRef, useState } from 'react';

import { useT } from '../../i18n';
import { useFiles, useSession, useStartSuggestionRun, useSuggestions } from '../../api/queries';
import { ApiError } from '../../api/client';
import type { SuggestionModel, SuggestionPreset } from '../../api/types';
import { isMac } from '../../lib/platform';
import { loadRunPreferences, saveRunPreferences } from '../../lib/suggestionPrefs';
import {
  countSendableFiles,
  CUSTOM_PROMPT_MAX_BYTES,
  MODEL_CHOICES,
  MODEL_LABEL,
  PRESET_LABEL_KEY,
  runDisabledReason,
  suggestionErrorMessage,
} from '../../lib/suggestions';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import { Select } from '../Field/Select';
import { TextArea } from '../Field/TextArea';
import styles from './RunSuggestionsDialog.module.css';

/** The command the run starts (not translated). */
const CLAUDE_COMMAND = 'claude';
const PRESETS: SuggestionPreset[] = ['review_en', 'review_ja', 'custom'];

/**
 * The Suggestions run dialog (Issue #347, docs/design.md §24 "画面"): which
 * instruction (the presets `sidebar.suggestions.preset.*`: Review (English) / Review (日本語) / Custom with its
 * own text), which model, whether to skip generated and Viewed-pattern files
 * (Issue #821, §40; the checkbox sits after the custom text so the preset and
 * its text stay together), what is sent, and `Run`. The shell, Esc / Tab and the
 * focus are `Dialog`'s (§48); Ctrl/Cmd+Enter (Run) is its `onKeyDown`. Open/closed is
 * the store's `suggestionRunDialogOpen` (not persisted); the last choice
 * (preset, model, custom text, skip option) is kept in `localStorage`
 * (`lib/suggestionPrefs.ts`).
 *
 * A `409` (a run is already going) and any other failure show inside the
 * dialog; on success it closes and the panel picks the new run up through
 * SSE (`suggestions_updated`).
 */
export function RunSuggestionsDialog() {
  const open = useAppStore((s) => s.suggestionRunDialogOpen);
  const setOpen = useAppStore((s) => s.setSuggestionRunDialogOpen);
  const sessionId = useAppStore((s) => s.selectedSessionId);
  if (!open || sessionId === null) return null;
  // Mounted only while open, so the stored choice is read fresh each time
  // and no draft state outlives a close.
  return <DialogBody sessionId={sessionId} onClose={() => setOpen(false)} />;
}

function DialogBody({ sessionId, onClose }: { sessionId: number; onClose: () => void }) {
  const sessionQuery = useSession(sessionId);
  const filesQuery = useFiles(sessionId);
  const suggestionsQuery = useSuggestions(sessionId);
  const start = useStartSuggestionRun(sessionId);

  const [prefs] = useState(() => loadRunPreferences(useAppStore.getState().language));
  const [preset, setPreset] = useState<SuggestionPreset>(prefs.preset);
  const [model, setModel] = useState<SuggestionModel>(prefs.model);
  const [customPrompt, setCustomPrompt] = useState(prefs.customPrompt);
  const [skipUnreviewed, setSkipUnreviewed] = useState(prefs.skipUnreviewed);
  const t = useT();
  const [failure, setFailure] = useState<{ err: unknown } | null>(null);
  const error =
    failure === null
      ? null
      : (suggestionErrorMessage('start the run', failure.err, t) ??
        (failure.err instanceof ApiError ? failure.err.message : t('diff.suggestion.fail.startRunPlain')));

  const runButtonRef = useRef<HTMLButtonElement>(null);
  const firstFieldRef = useRef<HTMLSelectElement>(null);

  // Focus goes to the first field: a `<select>` is a typing target for the app's single-key shortcuts,
  // so none of them can act underneath.

  const runningAlready = suggestionsQuery.data?.running != null;
  const disabledReason = runDisabledReason(preset, customPrompt, t);
  const canRun = !start.isPending && !runningAlready && disabledReason === null;

  function handleKeyDown(e: KeyboardEvent): boolean {
    if (!((e.ctrlKey || e.metaKey) && e.key === 'Enter')) return false;
    e.stopImmediatePropagation();
    e.preventDefault();
    runButtonRef.current?.click();
    return true;
  }

  const session = sessionQuery.data;
  const isPullRequest = session?.kind.type === 'pull_request';
  const sendable = filesQuery.data ? countSendableFiles(filesQuery.data, skipUnreviewed) : null;

  const leftOut = skipUnreviewed ? t('sidebar.suggestions.run.leftOutAll') : t('sidebar.suggestions.run.leftOutBinary');
  // The `claude` command is set in `<code>` inside the sentence: split the text at a marker.
  const CODE_MARK = '\u0000';
  const [noteBefore, noteAfter] = t(isPullRequest ? 'sidebar.suggestions.run.notePr' : 'sidebar.suggestions.run.noteLocal', {
    command: CODE_MARK,
  }).split(CODE_MARK);

  function run() {
    if (!canRun) return;
    setFailure(null);
    saveRunPreferences({ preset, model, customPrompt, skipUnreviewed });
    start.mutate(
      {
        preset,
        model,
        skip_unreviewed: skipUnreviewed,
        ...(preset === 'custom' ? { custom_prompt: customPrompt.trim() } : {}),
      },
      {
        onSuccess: () => onClose(),
        // A 409 with no code is "a run is already going" (worded when drawn, so a language change re-words it).
        onError: (err) => setFailure({ err }),
      },
    );
  }

  return (
    <Dialog
      title={
        <>
          <span className={styles.ai}>✦</span> {t('sidebar.suggestions.run.title')}
        </>
      }
      onClose={onClose}
      initialFocus={firstFieldRef}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.fields}>
        <label className={styles.field}>
          <span className={styles.label}>{t('sidebar.suggestions.run.instructions')}</span>
          <Select
            ref={firstFieldRef}
            value={preset}
            onChange={(e) => setPreset(e.target.value as SuggestionPreset)}
          >
            {PRESETS.map((p) => (
              <option key={p} value={p}>
                {t(PRESET_LABEL_KEY[p])}
              </option>
            ))}
          </Select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('common.model')}</span>
          <Select value={model} onChange={(e) => setModel(e.target.value as SuggestionModel)}>
            {MODEL_CHOICES.map((m) => (
              <option key={m} value={m}>
                {MODEL_LABEL[m]}
              </option>
            ))}
          </Select>
        </label>
      </div>

      {preset === 'custom' && (
        <>
          <TextArea
            className={styles.textarea}
            value={customPrompt}
            onChange={(e) => setCustomPrompt(e.target.value)}
            placeholder={t('sidebar.suggestions.run.promptPlaceholder')}
            aria-label={t('sidebar.suggestions.run.promptLabel')}
          />
          {disabledReason !== null && customPrompt.trim().length > 0 && (
            <div className={styles.hintDanger}>
              {t('sidebar.suggestions.run.reasonWithLimit', { reason: disabledReason, n: CUSTOM_PROMPT_MAX_BYTES / 1024 })}
            </div>
          )}
        </>
      )}

      <Checkbox
        className={styles.checkRow}
        checked={skipUnreviewed}
        onChange={(e) => setSkipUnreviewed(e.target.checked)}
        label={t('sidebar.suggestions.run.skip')}
      />

      <div className={styles.sends}>
        <div className={styles.sendsTitle}>{t('sidebar.suggestions.run.sends')}</div>
        <ul className={styles.sendsList}>
          {isPullRequest && <li>{t('sidebar.suggestions.run.sendsPrText')}</li>}
          <li>
            {sendable !== null
              ? t('sidebar.suggestions.run.sendsDiffUpTo', { n: sendable, leftOut })
              : t('sidebar.suggestions.run.sendsDiff', { leftOut })}
          </li>
          <li>
            {t(isPullRequest ? 'sidebar.suggestions.run.sendsPastPr' : 'sidebar.suggestions.run.sendsPast')}
          </li>
        </ul>
        <p className={styles.note}>
          {noteBefore}
          <code>{CLAUDE_COMMAND}</code>
          {noteAfter}
        </p>
      </div>

      {runningAlready && <div className={styles.hintDanger}>{t('sidebar.suggestions.run.alreadyRunning')}</div>}
      {error !== null && <div className={styles.hintDanger}>{error}</div>}

      <ButtonRow
        className={styles.actions}
        start={<span className={styles.kbdHint}>{t('sidebar.suggestions.run.hint', { key: isMac ? '⌘+Enter' : 'Ctrl+Enter' })}</span>}
      >
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" tone="ai" ref={runButtonRef} disabled={!canRun} onClick={run}>
          {t('common.run')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
