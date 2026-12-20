// The language servers as a two-column list (docs/design.md §22 「初回起動の案内」 ④; the Setup
// dialog's and the automatic Setup screen's "Language servers" section draw the same list). Each row:
// the language, its server's name under it, and on the right ✓ with the version when it is there,
// `Install…` when serpiff can install it, or a link to how to install it when serpiff cannot.
// Pressing `Install…` brings `LspInstallStep` (the same flow as the header bar's popover, sharing
// the store's `lspInstall`) into the row.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

import { useLspInstallPlan, useLspUpdates } from '../../api/queries';
import type { SetupInfo } from '../../api/types';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { KOTLIN_LSP_RELEASES_URL, KOTLIN_LSP_UPDATE_COMMANDS } from '../../lib/headerNoticeTitles';
import { isMac } from '../../lib/platform';
import { DOTNET_DOWNLOAD_URL, effectiveLspInstallState, installCommandTool, installPageLink, installStateOnly, installTarget } from '../../lib/lspSetupNotice';
import { configuredAbsoluteCommand, runLspInstall, runLspUpdate } from '../../lib/lspInstall';
import type { LspInstallUiState } from '../../lib/lspInstall';
import { useRefocusOnError } from '../../lib/useRefocusOnError';
import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { ExternalLinkIcon } from '../ExternalLinkIcon/ExternalLinkIcon';
import { CommandRow } from '../DiffView/LspSetupNotice';
import { LspInstallStep } from '../LspInstall/LspInstallStep';
import { languageServerLabels, languageServerRows, splitInTwoColumns } from './languageServers';
import type { LanguageServerRow } from './languageServers';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import styles from './LanguageServerList.module.css';

function Item({ row }: { row: LanguageServerRow }) {
  const qc = useQueryClient();
  const t = useT();
  const labels = languageServerLabels(t);
  const missing = row.state === 'missing' || row.state === 'too_old';
  // Whether the tool the install needs (`go`, `npm`…) is there is a live probe, asked only for a row that could use it.
  // A missing .NET runtime (docs/design.md §8 "C#") is not fixed by installing the server again: no Install…, no plan.
  const needsDotnet = missing && row.missingReason === 'dotnet_runtime';
  // Only a run still in flight shows its step in such a row; a leftover confirm / error would hide the .NET guidance.
  // An update's state (Issue #1033) belongs to an installed server's row: a language that went missing
  // meanwhile (a failed update that broke it) shows the install row, not "Couldn't update".
  const storedInstallState = useAppStore((s) => (row.state === 'ok' ? s.lspInstall[row.id] : installStateOnly(s.lspInstall[row.id])));
  const installState = effectiveLspInstallState(row, storedInstallState);
  // Issue #1033 (docs/design.md §8 「入っている言語サーバーの更新」): an installed server with a newer version.
  const updates = useLspUpdates();
  // An expired build (Kotlin, Issue #1639) shows `Expired` instead; no update is offered over it.
  const expired = row.state === 'ok' && row.expired;
  const update = row.state === 'ok' && !expired ? updates.data?.languages[row.id] : undefined;
  // The update's step needs the tool it runs (`Uses …`) only once `Update…` is pressed.
  const plan = useLspInstallPlan(row.id, (missing && row.installSupported && !needsDotnet) || installState?.update !== undefined);
  const setInstallState = useAppStore((s) => s.setLspInstallState);
  // Issue #603: Run's button vanishes with the confirm body and the row has no ×, so Run moves
  // focus to the language name (focusable only by script); a failure hands it to Try again…
  // unless the reader moved it meanwhile.
  const nameRef = useRef<HTMLSpanElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const armRefocus = useRefocusOnError(installState?.status, nameRef, retryRef);
  // Pressing Install… / Update… swaps that button for the step: focus goes to the language name (the same
  // place Run hands it to) so it does not fall to <body>; Cancel brings the button back and focus returns to it.
  const actionRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (installState === undefined && restoreFocus.current) {
      restoreFocus.current = false;
      actionRef.current?.focus();
    }
  }, [installState]);
  function start(state: LspInstallUiState) {
    nameRef.current?.focus();
    setInstallState(row.id, state);
  }
  function cancel() {
    restoreFocus.current = true;
    setInstallState(row.id, undefined);
  }
  function run() {
    armRefocus();
    nameRef.current?.focus();
    // An update carries its command in the state (`Update…` took it), so a retry runs the same one.
    if (installState?.update) void runLspUpdate(qc, row.id, installState.update);
    else void runLspInstall(qc, row.id);
  }
  const canInstall = row.installSupported && !needsDotnet && plan.data?.tool != null;
  // What serpiff cannot install for the reader: the server's `install_command` is a page to open
  // (Windows, Linux) or a command to run (`brew…`, `xcode-select --install` on macOS).
  const page = needsDotnet
    ? { url: DOTNET_DOWNLOAD_URL }
    : missing && !row.installSupported
      ? installPageLink(row.installCommand)
      : null;
  // Issue #1656 (docs/design.md §18): the plan answered and there is no tool: say which tool, what to install
  // and where to read how. A plan that failed with no answer before it cannot say that (a failed refetch keeps
  // the last answer, so the guidance stays), so that case keeps the bare command (`showCommand`).
  const noTool = missing && row.installSupported && !needsDotnet && plan.data !== undefined && plan.data.tool === null;
  const noToolName = noTool ? installCommandTool(row.installCommand) : '';
  const noToolTarget = noTool ? installTarget(noToolName, t) : null;
  // The command to run oneself: for a language serpiff cannot install, or one it can when the plan could not be
  // fetched (a plan with no tool is `noTool`'s).
  const showCommand = missing && !needsDotnet && page === null && !noTool && (row.installSupported ? !plan.isPending && !canInstall : true);

  // While an install is on, the step below tells the state and the right side stays empty.
  let status: ReactNode = null;
  if (installState !== undefined) {
    // (nothing)
  } else if (expired) {
    // docs/design.md §8 "Kotlin" → "期限切れの知らせ": macOS gets the update command under the row, elsewhere a link to the releases.
    status = (
      <>
        <span className={styles.old}>{labels.expired(row.version)}</span>
        {!isMac && (
          <a
            href={KOTLIN_LSP_RELEASES_URL}
            className={styles.link}
            aria-label={labels.downloadNewBuildAria(row.server)}
            {...externalLinkClickHandlers(KOTLIN_LSP_RELEASES_URL)}
          >
            {labels.downloadNewBuild} <ExternalLinkIcon size={12} />
          </a>
        )}
      </>
    );
  } else if (row.state === 'ok') {
    status = (
      <span className={styles.ok}>
        <span aria-hidden="true" className={styles.check}>
          ✓
        </span>
        <span className={styles.srOnly}>{labels.installed}</span>
        {row.version !== null && <> {row.version}</>}
      </span>
    );
    if (update) {
      status = (
        <div className={styles.updateGroup}>
          {status}
          <span className={styles.updateAvailable}>{labels.updateAvailable(update.latest)}</span>
          <Button
            variant="primary"
            size="sm"
            aria-label={labels.updateAria(row.server)}
            ref={actionRef}
            onClick={() => start({ status: 'confirm', update: { command: update.update_command, latest: update.latest, note: update.note ?? null } })}
          >
            {labels.update}
          </Button>
        </div>
      );
    }
  } else if (row.state === 'disabled') {
    // Which switch did it (docs/design.md §18): on hover.
    status = (
      <span className={styles.muted} title={row.disabledBy}>
        {labels.disabled}
        <span className={styles.srOnly}>{`: ${row.disabledBy}`}</span>
      </span>
    );
  } else {
    const hasState = row.state === 'too_old' || needsDotnet;
    const showInstall = row.installSupported && !needsDotnet && (canInstall || plan.isPending);
    const hasAction = showInstall || noToolTarget?.url != null || page !== null;
    const action = (
      <>
        {showInstall && (
          <Button
            variant="primary"
            size="sm"
            aria-label={labels.installAria(row.server)}
            disabled={!canInstall}
            ref={actionRef}
            onClick={() => start({ status: 'confirm' })}
          >
            {labels.install}
          </Button>
        )}
        {noToolTarget?.url != null && (
          <a
            href={noToolTarget.url}
            className={styles.link}
            aria-label={labels.howToAria(noToolTarget.name)}
            {...externalLinkClickHandlers(noToolTarget.url)}
          >
            {labels.howTo} <ExternalLinkIcon size={12} />
          </a>
        )}
        {page !== null && (
          <a
            href={page.url}
            className={styles.link}
            aria-label={needsDotnet ? labels.dotnetHowToAria : labels.howToAria(row.server)}
            {...externalLinkClickHandlers(page.url)}
          >
            {labels.howTo} <ExternalLinkIcon size={12} />
          </a>
        )}
      </>
    );
    const state = (
      <>
        {row.state === 'too_old' && <span className={styles.old}>{labels.outdated(row.version)}</span>}
        {needsDotnet && <span className={styles.old}>{labels.dotnetNeeded}</span>}
      </>
    );
    // A state beside an action (Outdated + How to install, .NET needed + How to install) wraps inside the right
    // side, like `updateGroup`, instead of squeezing the name in a narrow column (Issue #1656).
    status = hasState && hasAction ? (
      <div className={styles.stateGroup}>
        {state}
        {action}
      </div>
    ) : (
      <>
        {state}
        {action}
      </>
    );
  }

  return (
    <li className={styles.item}>
      <div className={styles.line}>
        <div className={styles.names}>
          <span ref={nameRef} tabIndex={-1} className={styles.name}>
            {row.name}
          </span>
          <span className={styles.server}>{row.server}</span>
        </div>
        {status}
      </div>
      {showCommand && installState === undefined && (
        <div className={styles.below}>
          <span className={styles.hint}>
            {labels.commandBefore}
            <code>{row.installCommand}</code>
            {labels.commandAfter}
            {row.id === 'typescript' && labels.nodeRequired}
          </span>
        </div>
      )}
      {noTool && noToolTarget !== null && installState === undefined && (
        <div className={styles.below}>
          <span className={styles.hint}>
            <code>{noToolName}</code>
            {labels.noToolMid(noToolTarget.name)}
            <code>{row.installCommand}</code>
            {labels.commandAfter}
          </span>
        </div>
      )}
      {expired && isMac && installState === undefined && (
        <div className={styles.below}>
          {KOTLIN_LSP_UPDATE_COMMANDS.map((command) => (
            // `server` only names the default install-command label, which `copyLabel` replaces.
            <CommandRow key={command} command={command} server="" copyLabel={t('lsp.setup.copyItem', { command })} />
          ))}
        </div>
      )}
      {needsDotnet && installState === undefined && (
        <div className={styles.below}>
          <span className={styles.hint}>{labels.dotnetHint(row.server)}</span>
        </div>
      )}
      {/* `resolve_command` found only the npm shim (Windows): a pnpm/yarn global install goes unseen (review fix r5). */}
      {row.id === 'typescript' && row.state === 'too_old' && row.version === null && installState === undefined && (
        <div className={styles.below}>
          <span className={styles.hint}>
            {labels.shimHintBefore}
            <code>[lsp.servers.typescript].command</code>
            {labels.shimHintAfter}
          </span>
        </div>
      )}
      {installState !== undefined && (
        <div className={styles.below}>
          <LspInstallStep
            state={installState}
            serverName={row.server}
            displayName={row.name}
            command={plan.data?.command ?? row.installCommand}
            tool={plan.data?.tool ?? null}
            targetDir={plan.data?.target_dir ?? null}
            configuredCommand={configuredAbsoluteCommand(row.command)}
            // Only once the probe says it is there: until then the version is the old one (or none).
            installedVersion={row.state === 'ok' ? row.version : null}
            onCancel={cancel}
            onRun={run}
          />
          {installState.status === 'error' && (
            <ButtonRow className={styles.retry}>
              <Button variant="primary" size="sm" ref={retryRef} onClick={() => setInstallState(row.id, { status: 'confirm', ...(installState.update ? { update: installState.update } : {}) })}>
                {labels.retry}
              </Button>
            </ButtonRow>
          )}
        </div>
      )}
    </li>
  );
}

/** Every language the server reports, in two columns by the language's name. */
export function LanguageServerList({ info }: { info: SetupInfo }) {
  const columns = splitInTwoColumns(languageServerRows(info)).filter((c) => c.length > 0);
  return (
    <div className={styles.root}>
      <div className={styles.columns}>
        {columns.map((rows, i) => (
          <ul key={i} className={styles.column}>
            {rows.map((row) => (
              <Item key={row.id} row={row} />
            ))}
          </ul>
        ))}
      </div>
    </div>
  );
}
