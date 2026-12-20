// The "a newer language server is available" row of the footer's "⚠ N" list and its popover (Issue #1033,
// docs/design.md §8 「入っている言語サーバーの更新」 → 画面): `<server> <new> is available` with `Later` and
// `Update…`. `Update…` opens a popover with `LspInstallStep` (the install flow's own step, sharing the store's
// `lspInstall`, so an update started in Setup shows here and the other way round). `Later` puts the row off
// for that version until the next launch (`store.ts`'s `lspUpdateLater`); Setup keeps showing it.

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { RefObject } from 'react';

import { useLspInstallPlan } from '../../api/queries';
import { useT } from '../../i18n';
import type { NoticeTone } from '../../lib/headerNotices';
import { runLspUpdate } from '../../lib/lspInstall';
import type { LspUpdateNoticeLanguage } from '../../lib/lspUpdateNotice';
import { useRefocusOnError } from '../../lib/useRefocusOnError';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { CloseButton } from '../IconButton/CloseButton';
import { CloseIcon } from '../Icons/CloseIcon';
import { DownloadIcon } from '../Icons/DownloadIcon';
import { LspInstallStep } from '../LspInstall/LspInstallStep';
import { Popover } from '../Popover/Popover';
import sharedStyles from './LspSetupNotice.module.css';
import { NoticeRow, NoticeRowButton } from './NoticeRow';

interface RowProps {
  language: LspUpdateNoticeLanguage;
  /** The notice's text and tone (`DiffView.tsx` words a running / finished / failed update in them). */
  text: string;
  tone: NoticeTone;
  /** The list popover's Close button: where focus goes if this row's popover closes because its button
   * scrolled out of the list's view while focus was inside it. */
  listCloseRef: RefObject<HTMLButtonElement | null>;
}

export function LspUpdateNoticeRow({ language, text, tone, listCloseRef }: RowProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const state = useAppStore((s) => s.lspInstall[language.id]);
  const setInstallState = useAppStore((s) => s.setLspInstallState);
  const later = useAppStore((s) => s.laterLspUpdate);
  // Once a run is going (running, or just succeeded) the row is about that run: no Later. A confirm step
  // (maybe left by Update… in Setup) and a failure can be put off; that also drops the state.
  const inFlow = state?.update !== undefined && (state.status === 'running' || state.status === 'success');
  // An install of this language is running: not ours to replace by an update, and not a row to put off.
  const installRunning = state?.update === undefined && state?.status === 'running';
  // The state went (Cancel, a Later, a success fading out, or somewhere else): a popover that was open must
  // not open itself when a run for this language starts from elsewhere later.
  if (open && state?.update === undefined) setOpen(false);

  return (
    <NoticeRow
      tone={tone}
      text={text}
      description={language.current !== null ? t('diff.notice.updateInstalled', { name: language.name, version: language.current }) : undefined}
    >
      {!inFlow && !installRunning && (
        <NoticeRowButton
          label={t('diff.notice.updateLater')}
          ariaLabel={t('diff.notice.updateLaterAria', { server: language.server })}
          icon={<CloseIcon size={12} />}
          onClick={() => {
            setInstallState(language.id, undefined);
            later(language.id, language.latest);
          }}
        />
      )}
      <NoticeRowButton
        ref={anchorRef}
        label={t('setup.lsp.update')}
        ariaLabel={t('setup.lsp.updateAria', { server: language.server })}
        icon={<DownloadIcon size={13} />}
        onClick={() => {
          // An install of this language is running: it is not ours to replace.
          if (installRunning) return;
          // A press while an update is under way (the popover was closed) only opens it again. A leftover
          // install state (its success fading out) is not an update: it starts one.
          if (state?.update === undefined) {
            setInstallState(language.id, { status: 'confirm', update: language.update });
            setOpen(true);
          } else {
            setOpen((o) => !o);
          }
        }}
        expanded={open}
      />
      {open && state?.update !== undefined && (
        <LspUpdatePopover anchorRef={anchorRef} listCloseRef={listCloseRef} language={language} heading={text} onClose={() => setOpen(false)} />
      )}
    </NoticeRow>
  );
}

interface PopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  listCloseRef: RefObject<HTMLButtonElement | null>;
  language: LspUpdateNoticeLanguage;
  heading: string;
  onClose: () => void;
}

/** Closes on Escape or an outside pointerdown (`Popover`, §49); closing never touches a run. Cancel ends the
 * confirm step (the state goes), which also closes this. */
function LspUpdatePopover({ anchorRef, listCloseRef, language, heading, onClose }: PopoverProps) {
  const t = useT();
  const qc = useQueryClient();
  const plan = useLspInstallPlan(language.id, true);
  const state = useAppStore((s) => s.lspInstall[language.id]);
  const setInstallState = useAppStore((s) => s.setLspInstallState);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Issue #603: Run's own button vanishes with the confirm body, so focus moves to × first; a failure hands
  // it to Try again…, unless the reader moved it meanwhile.
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const tryAgainRef = useRef<HTMLButtonElement>(null);
  const armRefocus = useRefocusOnError(state?.status, closeButtonRef, tryAgainRef);

  function onAnchorScrolledOut() {
    const focusInside = panelRef.current?.contains(document.activeElement) ?? false;
    onClose();
    if (focusInside) listCloseRef.current?.focus();
  }

  // The state went (Cancel, or a success fading out): nothing to show.
  if (state?.update === undefined) return null;
  const update = state.update;

  return (
    <Popover
      anchorRef={anchorRef}
      bodyRef={bodyRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('lsp.update.popover')}
      onClose={onClose}
      onAnchorScrolledOut={onAnchorScrolledOut}
    >
      {(close) => (
        <>
          <div className={sharedStyles.header}>
            <span className={sharedStyles.heading}>{heading}</span>
            <CloseButton size={20} ref={closeButtonRef} onClick={close} />
          </div>
          <div className={sharedStyles.body} ref={bodyRef}>
            <div className={sharedStyles.section}>
              <LspInstallStep
                state={state}
                serverName={language.server}
                displayName={language.name}
                command={update.command}
                tool={plan.data?.tool ?? null}
                targetDir={null}
                configuredCommand={language.configuredCommand}
                installedVersion={update.latest}
                onCancel={() => {
                  // Like the popover's own close: drop the step, close, and focus goes back to Update….
                  setInstallState(language.id, undefined);
                  onClose();
                  anchorRef.current?.focus();
                }}
                onRun={() => {
                  armRefocus();
                  closeButtonRef.current?.focus();
                  void runLspUpdate(qc, language.id, update);
                }}
              />
              {state.status === 'error' && (
                <ButtonRow>
                  <Button
                    focusRing="inside"
                    variant="primary"
                    size="sm"
                    ref={tryAgainRef}
                    onClick={() => setInstallState(language.id, { status: 'confirm', update })}
                  >
                    {t('setup.lsp.retry')}
                  </Button>
                </ButtonRow>
              )}
            </div>
          </div>
        </>
      )}
    </Popover>
  );
}
