// The confirm/running/result body shared by `components/DiffView/LspSetupNotice.tsx`
// (the header bar's popover) and `components/Setup/SetupPanel.tsx` (Issue
// #130 stage 2, docs/design.md §8's "Language Server が無いときの提案") — one
// component, not two, since both need the exact same confirm step (yellow
// box, `Uses`/`Installs to`, Cancel/Run) and the exact same running/success/
// failure bodies; only the button row AROUND this (Don't show for <Lang> /
// Check again / Install… / Try again…, none of which this component itself
// renders) differs per caller, since a Setup row has no "Don't show"
// concept at all (docs/design.md §8: "SetupPanel は常に全言語を表示し").

import { useEffect, useRef, useState } from 'react';

import type { LspInstallTool } from '../../api/types';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import { lspInstallFailureLine, lspUpdateNoteText } from '../../lib/lspInstall';
import type { LspInstallUiState } from '../../lib/lspInstall';
import { CheckIcon } from '../Icons/CheckIcon';
import { CloseIcon } from '../Icons/CloseIcon';
import { IconButton } from '../IconButton/IconButton';
import { CopyIcon } from '../Icons/CopyIcon';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import styles from './LspInstallStep.module.css';

/** How long the retry command's copy button shows a checkmark — same value
 * (and reasoning) as `LspSetupNotice.tsx`'s own `COPIED_FLASH_MS`, not
 * imported from there since that constant is private to that module. */
const COPIED_FLASH_MS = 1500;

export interface LspInstallStepProps {
  state: LspInstallUiState;
  /** `LspLanguage::server_name` — `"gopls"`/`"tsc"`. */
  serverName: string;
  /** `LspLanguage::display_name` — `"Go"`/`"TypeScript"`, for the success
   * body's "Language features for … files are starting." line. */
  displayName: string;
  /** `LspInstallPlan.command` — the exact, fixed command that will run
   * (confirm step) or just ran (a failure's own retry line). For an update
   * (`state.update`) the update's own command is shown instead. */
  command: string;
  /** `LspInstallPlan.tool` — `null` means this shouldn't have been rendered
   * at all (the caller gates "Install…" on `tool !== null`), but the
   * confirm step still renders sensibly (just without a `Uses` line) if it
   * somehow is. */
  tool: LspInstallTool | null;
  targetDir: string | null;
  /** An update only (Issue #1033): `config.toml`'s `[lsp.servers.<id>].command` when it is an absolute path.
   * The update changes the default install location, so a configured path may keep running the old binary:
   * shown in the confirm step so the mismatch is seen. */
  configuredCommand?: string | null;
  /** The fresh version to show in the success line, once `useSetup()`'s
   * post-install refetch has landed — `undefined`/`null` shows the server
   * name alone, no version. */
  installedVersion?: string | null;
  onCancel: () => void;
  onRun: () => void;
}

export function LspInstallStep(rawProps: LspInstallStepProps) {
  const t = useT();
  // An update (Issue #1033) runs its own command, which the state carries.
  // The version it goes to is shown on success: the language is `ok` throughout, so `installedVersion`
  // would still be the old one until the `setup` refetch lands.
  const props = rawProps.state.update
    ? { ...rawProps, command: rawProps.state.update.command, installedVersion: rawProps.state.update.latest }
    : rawProps;
  // Issue #603: the live region is a sibling of the state's body, so it is the same DOM element
  // across confirm → running → success/error (a region swapped in together with its text is
  // often not announced). It is visually hidden and says the state in one line; the visible body
  // keeps its own structure.
  return (
    <>
      <LspInstallBody {...props} />
      <div className={styles.srOnly} aria-live="polite">
        {liveLine(props, t)}
      </div>
    </>
  );
}

/** The one line the live region reads for each state — empty while the confirm step is up. */
function liveLine({ state, serverName, command }: LspInstallStepProps, t: T): string {
  switch (state.status) {
    case 'confirm':
      return '';
    case 'running':
      return t('lsp.install.runningLive', { command });
    case 'success':
      // No version: it arrives later (`installedVersion`) and would make this read twice.
      return t(state.update ? 'lsp.update.updated' : 'lsp.install.installed', { server: serverName });
    case 'error':
      return lspInstallFailureLine(command, state.exitCode, state.timedOut, t);
  }
}

function LspInstallBody({
  state,
  serverName,
  displayName,
  command,
  tool,
  targetDir,
  configuredCommand,
  installedVersion,
  onCancel,
  onRun,
}: LspInstallStepProps) {
  const t = useT();
  if (state.status === 'confirm') {
    const update = state.update !== undefined;
    const note = lspUpdateNoteText(state.update?.note, t);
    return (
      <div className={styles.confirmBox}>
        <div className={styles.confirmIntro}>{t('lsp.install.confirmIntro')}</div>
        <code className={styles.confirmCommand}>{command}</code>
        <dl className={styles.meta}>
          {tool && (
            <>
              <dt>{t('lsp.install.uses')}</dt>
              <dd>
                {tool.path ?? tool.name}
                {tool.version ? ` (${tool.version})` : ''}
              </dd>
            </>
          )}
          {update && configuredCommand && (
            <>
              <dt>{t('lsp.update.configuredCommand')}</dt>
              <dd>{configuredCommand}</dd>
            </>
          )}
          {targetDir && !update && (
            <>
              <dt>{t('lsp.install.installsTo')}</dt>
              <dd>{targetDir}</dd>
            </>
          )}
        </dl>
        {update && <div className={styles.updateNote}>{t('lsp.update.restartNote', { server: serverName })}</div>}
        {note !== null && <div className={styles.updateNote}>{note}</div>}
        <ButtonRow>
          <Button size="sm" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" tone="warn" size="sm" onClick={onRun}>
            {update ? t('lsp.update.run') : t('lsp.install.run')}
          </Button>
        </ButtonRow>
      </div>
    );
  }

  if (state.status === 'running') {
    return (
      <div className={styles.resultRow}>
        <RefreshIcon size={13} className={styles.spinner} />
        <span>
          {t('lsp.install.runningBefore')}
          <code className={styles.inlineCommand}>{command}</code>
          {t('lsp.install.runningAfter')}
        </span>
      </div>
    );
  }

  if (state.status === 'success') {
    return (
      <div className={styles.successBody}>
        <div className={styles.resultRow}>
          <span className={styles.successMark}>
            <CheckIcon size={13} />
          </span>
          <span>
            {serverName}
            {installedVersion ? ` ${installedVersion}` : ''}
          </span>
        </div>
        <div className={styles.successNote}>
          {state.update ? t('lsp.update.restarted', { name: displayName }) : t('lsp.install.starting', { name: displayName })}
        </div>
      </div>
    );
  }

  // state.status === 'error'
  return (
    <div className={styles.errorBody}>
      <div className={styles.resultRow}>
        <span className={styles.dangerMark}>
          <CloseIcon size={12} />
        </span>
        <span>{lspInstallFailureLine(command, state.exitCode, state.timedOut, t)}</span>
      </div>
      {(state.lostConnection || state.outputTail) && (
        <pre className={styles.outputBox}>{state.lostConnection ? t('lsp.install.lostConnection') : state.outputTail}</pre>
      )}
      <div className={styles.retryNote}>
        {t('lsp.install.retryNote')}
      </div>
      <RetryCommand command={command} />
    </div>
  );
}

/** The failure body's own command row + copy button — a small standalone
 * component (not inlined into `LspInstallStep` above) purely so its
 * `copied`/timeout state doesn't have to be threaded through that
 * component's own props. */
function RetryCommand({ command }: { command: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timeoutRef.current !== null) clearTimeout(timeoutRef.current);
    };
  }, []);

  function handleCopy() {
    navigator.clipboard
      .writeText(command)
      .then(() => {
        setCopied(true);
        if (timeoutRef.current !== null) clearTimeout(timeoutRef.current);
        timeoutRef.current = setTimeout(() => {
          timeoutRef.current = null;
          setCopied(false);
        }, COPIED_FLASH_MS);
      })
      .catch(() => {
        // Same best-effort swallow as `LspSetupNotice.tsx`'s own copy
        // button — the command is still right there as plain text.
      });
  }

  return (
    <div className={styles.retryCommandRow}>
      <code className={styles.retryCommand}>{command}</code>
      <IconButton
        size={24}
        frame="outline"
        focusRing="inside"
        onClick={handleCopy}
        label={copied ? t('common.copied') : t('common.copyCommand')}
      >
        {copied ? <CheckIcon size={13} className={styles.copiedIcon} /> : <CopyIcon size={13} />}
      </IconButton>
    </div>
  );
}
