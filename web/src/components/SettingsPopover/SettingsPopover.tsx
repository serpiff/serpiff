import { useState } from 'react';
import type { RefObject } from 'react';

import type { ThemePreference } from '../../lib/theme';
import { useSettings, useUpdateSettings } from '../../api/queries';
import type { Settings } from '../../api/types';
import { deleteVoiceModel, downloadPercent, getVoiceModel, useVoiceModelStatus } from '../../api/voice';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import type { Key } from '../../i18n/en';
import { useAppStore } from '../../store';
import type { DiffPalette } from '../../store';
import { Button } from '../Button/Button';
import { Popover } from '../Popover/Popover';
import { Checkbox } from '../Field/Checkbox';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import { Select } from '../Field/Select';
import styles from './SettingsPopover.module.css';

const THEME_OPTIONS: Array<{ value: ThemePreference; label: Key }> = [
  { value: 'system', label: 'settings.theme.system' },
  { value: 'light', label: 'settings.theme.light' },
  { value: 'dark', label: 'settings.theme.dark' },
];

const PALETTE_OPTIONS: Array<{ value: DiffPalette; label: Key; hint: Key }> = [
  { value: 'default', label: 'settings.palette.default', hint: 'settings.palette.default.hint' },
  { value: 'pd', label: 'settings.palette.pd', hint: 'settings.palette.pd.hint' },
  { value: 'tritan', label: 'settings.palette.tritan', hint: 'settings.palette.tritan.hint' },
];

const PALETTE_SELECT_ID = 'settings-popover-diff-palette';
const PALETTE_HINT_ID = 'settings-popover-diff-palette-hint';

/** The English option's own name in English (docs/design.md §44: never in the dictionary). */
const LANGUAGE_NAME_EN = 'English';

const LANGUAGE_SELECT_ID = 'settings-popover-language';
const VOICE_LANGUAGE_SELECT_ID = 'settings-popover-voice-language';
const VOICE_MODEL_LABEL_ID = 'settings-popover-voice-model-label';

/** The size of the download as the text says it ("870MB": decimal, cut down to ten, so "about" is true). */
function approxSize(bytes: number): string | null {
  const mb = Math.floor(bytes / 1e7) * 10;
  return mb > 0 ? `${mb}MB` : null;
}

/** The voice input model's state and what can be done to it (docs/design.md §82 「モデル」): Delete (after a question: it is about 870MB to fetch
 * again), or Cancel while it downloads. It follows the server's events, so a download started from the chat shows its progress here. */
function VoiceModelRow() {
  const t = useT();
  const { status, setStatus, unreadable } = useVoiceModelStatus();
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A failure line is about the state it was made in: once the state moves it goes (events, a read, an answer).
  const stateKey = status === null ? '' : status.state;
  const [failureFor, setFailureFor] = useState(stateKey);
  if (failureFor !== stateKey) {
    setFailureFor(stateKey);
    setFailure(null);
    setAsking(false);
  }
  if (status === null) {
    return unreadable ? (
      <div className={styles.voiceModel} role="group" aria-labelledby={VOICE_MODEL_LABEL_ID}>
        <span className={styles.voiceModelState} data-state="failed">
          {t('settings.voiceModel.unreadable')}
        </span>
      </div>
    ) : null;
  }
  // Delete (or Cancel while it downloads). A failure is told in one line; the state is read again, since it is not known what was done.
  const act = () => {
    setAsking(false);
    setFailure(null);
    deleteVoiceModel().then(setStatus, (e: unknown) => {
      setFailure(e instanceof Error ? e.message : '');
      getVoiceModel().then(setStatus, () => undefined);
    });
  };
  const stateText =
    status.state === 'ready'
      ? t('settings.voiceModel.ready')
      : status.state === 'downloading'
        ? t('settings.voiceModel.downloading', { percent: downloadPercent(status) })
        : status.state === 'failed'
          ? status.error === ''
            ? t('settings.voiceModel.failed')
            : t('settings.voiceModel.failedWith', { error: status.error })
          : (() => {
              const size = approxSize(status.total);
              return size === null ? t('settings.voiceModel.absentPlain') : t('settings.voiceModel.absent', { size });
            })();
  return (
    <div className={styles.voiceModel} role="group" aria-labelledby={VOICE_MODEL_LABEL_ID}>
      {/* The name comes from the server (docs/design.md §82 「API」), so it never lags behind the model that is fetched. */}
      {status.model !== '' && <div className={styles.voiceModelName}>{status.model}</div>}
      <span className={styles.voiceModelState} data-state={status.state} title={status.state === 'failed' && status.error !== '' ? status.error : undefined}>
        {stateText}
      </span>
      {status.state === 'downloading' && (
        <Button size="sm" onClick={act}>
          {t('common.cancel')}
        </Button>
      )}
      {(status.state === 'ready' || status.state === 'failed') && !asking && (
        <Button size="sm" tone="danger" onClick={() => setAsking(true)}>
          {t('settings.voiceModel.delete')}
        </Button>
      )}
      {(status.state === 'ready' || status.state === 'failed') && asking && (
        <>
          <p className={styles.voiceModelAsk} role="status">
            {t('settings.voiceModel.deleteConfirm')}
          </p>
          <Button size="sm" onClick={() => setAsking(false)}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" variant="primary" tone="danger" onClick={act}>
            {t('settings.voiceModel.delete')}
          </Button>
        </>
      )}
      {failure !== null && (
        <p className={styles.voiceModelAsk} role="alert" data-state="failed">
          {failure === '' ? t('settings.voiceModel.actionFailed') : t('settings.voiceModel.actionFailedWith', { message: failure })}
        </p>
      )}
    </div>
  );
}

const THEME_LABEL_ID = 'settings-popover-theme-label';

interface Props {
  /** The gear button that opened this — `DiffView.tsx` owns both the
   * button (it reuses `IconButton`, same as every other
   * header-bar icon button) and the `open` state that mounts/unmounts
   * this component; this only needs the button back for two things: to
   * tell an outside click on the trigger itself apart from a genuine
   * outside click (`Popover` does that), and to return focus to it on
   * close, same as `SessionSwitcher`'s own `triggerRef`. */
  anchorRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  /** Opens the current session's repository settings dialog (docs/design.md §45「見つけやすくする」). The
   * parent owns that dialog (it must outlive this popover, which closes first); without it (no session,
   * or its repository is not known) the entry is not drawn. */
  onOpenRepositorySettings?: () => void;
  /** Opens the 「スマホからの接続」 dialog (docs/design.md §91). The parent owns it, as the repository settings'. Review's bar passes it
   * only on the Mac's own page: not in remote mode, and not in the Develop form. */
  onOpenRemoteAccess?: () => void;
  /** The Develop mode's form (docs/design.md §83): only the rows that work there (theme, diff colors, +/- signs,
   * whitespace, language, the voice input's two), in the Review's order with the others left out. Its changes view
   * is read-only and has no Viewed (`FileHeader` / `DiffView`'s `readOnly`), so "Mark generated files as Viewed" is out too. */
  develop?: boolean;
}

/**
 * The gear button's floating panel (docs/design.md §7 "テーマ") — a
 * single "Theme" control, System / Light / Dark, reflecting and setting
 * the store's `themePreference` (`lib/theme.ts`'s `resolveTheme`/
 * `useTheme` turn that into the actual light/dark theme everything else
 * renders).
 *
 * Drawn by `Popover` (docs/design.md §49): `position: fixed` under the gear button, right-aligned
 * (`align="end"`) and kept inside the window, closing on Escape or an outside pointerdown (and returning
 * the focus to the button). Rendered as an ordinary DOM descendant of `DiffView`'s `.headerBar`,
 * deliberately never portaled to `document.body`: that bar has its own explicit stacking context
 * (`position: relative; z-index: 30`, #117) so a floating panel inside it paints above `.scrollPane`'s
 * diff content. The panel's own `z-index: 1` (docs/design.md §49) only orders it inside that bar.
 */
export function SettingsPopover({ anchorRef, onClose, onOpenRepositorySettings, onOpenRemoteAccess, develop = false }: Props) {
  const themePreference = useAppStore((s) => s.themePreference);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  // Issues #489 / #493 (docs/design.md §2 "色覚への配慮"): the diff palette
  // and the +/- signs are per-device settings in the store, like the theme
  // (not the server's).
  const diffPalette = useAppStore((s) => s.diffPalette);
  const setDiffPalette = useAppStore((s) => s.setDiffPalette);
  const showDiffSigns = useAppStore((s) => s.showDiffSigns);
  const setShowDiffSigns = useAppStore((s) => s.setShowDiffSigns);
  const showWhitespace = useAppStore((s) => s.showWhitespace);
  const setShowWhitespace = useAppStore((s) => s.setShowWhitespace);
  // Issue #305 (docs/design.md §23 "設定の保存"): a SERVER-side setting,
  // unlike the theme above. The box shows the server's value; while a PUT is
  // in flight it shows the value being sent (so a click reads as done), and
  // a failure falls back to the server's value with a toast
  // (`useUpdateSettings`). Disabled until the first read lands, and while a
  // PUT is in flight, so a second click can't race the first.
  // From outside only this device's own settings are offered (theme, colors, signs, whitespace); the server's are not (§94).
  const canServerSettings = useCan('serverSettings');
  const canRepoSettings = useCan('repoSettings');
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  const autoViewGenerated = updateSettings.isPending
    ? (updateSettings.variables.auto_view_generated ?? settings.data?.auto_view_generated ?? false)
    : (settings.data?.auto_view_generated ?? false);
  const suggestionAiHeading = updateSettings.isPending
    ? (updateSettings.variables.suggestion_ai_heading ?? settings.data?.suggestion_ai_heading ?? false)
    : (settings.data?.suggestion_ai_heading ?? false);
  // Issue #1033 (docs/design.md §8 「入っている言語サーバーの更新」): the automatic update check, on by default.
  const lspUpdateCheck = updateSettings.isPending
    ? (updateSettings.variables.lsp_update_check ?? settings.data?.lsp_update_check ?? true)
    : (settings.data?.lsp_update_check ?? true);

  // Issue #548 (docs/design.md §44): the display language, also a server-side setting.
  const t = useT();
  const uiLanguage = updateSettings.isPending
    ? (updateSettings.variables.ui_language ?? settings.data?.ui_language ?? 'auto')
    : (settings.data?.ui_language ?? 'auto');

  // Issue #1143 (docs/design.md §82): the language the speech is turned into text in; `auto` follows the display language.
  const voiceLanguage = updateSettings.isPending
    ? (updateSettings.variables.voice_language ?? settings.data?.voice_language ?? 'auto')
    : (settings.data?.voice_language ?? 'auto');
  const displayLanguageName = settings.data?.language === 'ja' ? '日本語' : LANGUAGE_NAME_EN;

  const paletteHint = PALETTE_OPTIONS.find((opt) => opt.value === diffPalette)?.hint;
  const checkDisabled = settings.data === undefined || updateSettings.isPending;

  return (
    <Popover anchorRef={anchorRef} role="dialog" aria-label={t('common.settings')} width="fit" align="end" onClose={onClose}>
      <div className={styles.groupLabel} id={THEME_LABEL_ID}>
        {t('settings.theme')}
      </div>
      <SegmentedControl
        stretch
        aria-labelledby={THEME_LABEL_ID}
        options={THEME_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.label) }))}
        value={themePreference}
        onChange={setThemePreference}
      />
      <label className={styles.groupLabel} htmlFor={PALETTE_SELECT_ID}>
        {t('settings.diffColors')}
      </label>
      <Select
        id={PALETTE_SELECT_ID}
        size="sm"
        value={diffPalette}
        aria-describedby={PALETTE_HINT_ID}
        onChange={(e) => setDiffPalette(e.target.value as DiffPalette)}
      >
        {PALETTE_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {t(opt.label)}
          </option>
        ))}
      </Select>
      <div className={styles.checkHint} id={PALETTE_HINT_ID}>
        {paletteHint === undefined ? undefined : t(paletteHint)}
      </div>
      <div className={styles.checks}>
        <Checkbox
          size="sm"
          checked={showDiffSigns}
          onChange={(e) => setShowDiffSigns(e.target.checked)}
          label={t('settings.showSigns')}
        />
        <Checkbox
          size="sm"
          checked={showWhitespace}
          onChange={(e) => setShowWhitespace(e.target.checked)}
          label={t('settings.showWhitespace')}
        />
        {!develop && canServerSettings && (
          <>
          <Checkbox
            size="sm"
            checked={autoViewGenerated}
            disabled={checkDisabled}
            onChange={(e) => updateSettings.mutate({ auto_view_generated: e.target.checked })}
            label={t('settings.autoViewGenerated')}
            hint={settings.data === undefined && settings.isError ? t('settings.loadFailed') : t('settings.autoViewGenerated.hint')}
          />
          <Checkbox
            size="sm"
            checked={suggestionAiHeading}
            disabled={checkDisabled}
            onChange={(e) => updateSettings.mutate({ suggestion_ai_heading: e.target.checked })}
            label={t('settings.aiHeading')}
            hint={t('settings.aiHeading.hint')}
          />
          <Checkbox
            size="sm"
            checked={lspUpdateCheck}
            disabled={checkDisabled}
            onChange={(e) => updateSettings.mutate({ lsp_update_check: e.target.checked })}
            label={t('settings.lspUpdateCheck')}
          />
          </>
        )}
      </div>
      {canServerSettings && (
        <>
        <label
          className={checkDisabled ? `${styles.groupLabel} ${styles.labelDisabled}` : styles.groupLabel}
          htmlFor={LANGUAGE_SELECT_ID}
        >
          {t('settings.language')}
        </label>
        <Select
          id={LANGUAGE_SELECT_ID}
          size="sm"
          value={uiLanguage}
          disabled={checkDisabled}
          onChange={(e) => updateSettings.mutate({ ui_language: e.target.value as Settings['ui_language'] })}
        >
          <option value="auto">{t('settings.language.auto')}</option>
          {/* Each language's own name, in both languages (docs/design.md §44). */}
          <option value="en" lang="en">
            {LANGUAGE_NAME_EN}
          </option>
          <option value="ja" lang="ja">
            日本語
          </option>
        </Select>
        <label
          className={checkDisabled ? `${styles.groupLabel} ${styles.labelDisabled}` : styles.groupLabel}
          htmlFor={VOICE_LANGUAGE_SELECT_ID}
        >
          {t('settings.voiceLanguage')}
        </label>
        <Select
          id={VOICE_LANGUAGE_SELECT_ID}
          size="sm"
          value={voiceLanguage}
          disabled={checkDisabled}
          onChange={(e) => updateSettings.mutate({ voice_language: e.target.value as Settings['voice_language'] })}
        >
          <option value="auto">{t('settings.voiceLanguage.auto', { language: displayLanguageName })}</option>
          <option value="en" lang="en">
            {LANGUAGE_NAME_EN}
          </option>
          <option value="ja" lang="ja">
            日本語
          </option>
        </Select>
        <div className={styles.groupLabel} id={VOICE_MODEL_LABEL_ID}>
          {t('settings.voiceModel')}
        </div>
        <VoiceModelRow />
        </>
      )}
      {/* The Develop form has no row with the load failure's hint (the generated files row, §83): it is told here. */}
      {develop && canServerSettings && settings.data === undefined && settings.isError && <div className={styles.checkHint}>{t('settings.loadFailed')}</div>}
      {!develop && ((onOpenRepositorySettings && canRepoSettings) || onOpenRemoteAccess) && (
        <div className={styles.footer}>
          {onOpenRepositorySettings && canRepoSettings && (
            <Button
              variant="link"
              tone="neutral"
              size="sm"
              onClick={() => {
                // Not `onClose` alone: the focus goes back to the opener first, so the dialog remembers it
                // (and gives it back when it closes).
                onClose();
                anchorRef.current?.focus();
                onOpenRepositorySettings();
              }}
            >
              {t('settings.repoSettings')}
            </Button>
          )}
          {onOpenRemoteAccess && (
            <Button
              variant="link"
              tone="neutral"
              size="sm"
              onClick={() => {
                onClose();
                anchorRef.current?.focus();
                onOpenRemoteAccess();
              }}
            >
              {t('settings.remote')}
            </Button>
          )}
        </div>
      )}
    </Popover>
  );
}
