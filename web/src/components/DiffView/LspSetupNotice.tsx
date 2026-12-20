// The missing-language-server notice's row and its popover (Issue #130
// stages 1–2, docs/design.md §8's "Language Server が無いときの提案").
// Since Issue #262 the header shows every notice only behind "⚠ N"
// (`NoticesOverflowChip.tsx`), whose list popover renders
// `LspSetupNoticeRow` in place of the plain row every other
// `headerNotices()` entry gets — this one has to be a `<button>` since it
// opens a popover (see `headerNotices.ts`'s own `Notice.key` doc).

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { useLspInstallPlan, useSetup } from '../../api/queries';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import type { NoticeTone } from '../../lib/headerNotices';
import { lspInstallStatusOverride, runLspInstall } from '../../lib/lspInstall';
import type { LspInstallUiState } from '../../lib/lspInstall';
import {
  canInstallFromNotice,
  effectiveLspInstallState,
  installStateOnly,
  lspLanguageDescription,
  lspLanguageStatusLine,
  lspNoticeChipText,
  lspNoticeHeading,
  lspRecheckResultLine,
  lspSetupRowDescription,
  manualInstallSectionContent,
  noToolDescription,
} from '../../lib/lspSetupNotice';
import type { LspSetupNoticeLanguage } from '../../lib/lspSetupNotice';
import { CHECKING_MIN_MS, useMinDuration } from '../../lib/useMinDuration';
import { useRefocusOnError } from '../../lib/useRefocusOnError';
import { useAppStore } from '../../store';
import { CheckIcon } from '../Icons/CheckIcon';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import { CopyIcon } from '../Icons/CopyIcon';
import { DownloadIcon } from '../Icons/DownloadIcon';
import { LspInstallStep } from '../LspInstall/LspInstallStep';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Popover } from '../Popover/Popover';
import styles from './LspSetupNotice.module.css';
import { NoticeRow, NoticeRowButton } from './NoticeRow';

/** The text the list row shows for this notice — `lspNoticeChipText`, or
 * a single language's in-flight install status ("Installing gopls", …).
 * Reads `lspInstall` straight off the store (not threaded through as a
 * prop) so the row keeps saying so after its popover closes. The row's
 * TONE comes from `Notice.tone` instead (`DiffView.tsx` turns a failed
 * install into `danger` there). */
function useLspSetupRowText(languages: LspSetupNoticeLanguage[]): string {
  const t = useT();
  const stored = useAppStore((s) => (languages.length === 1 ? installStateOnly(s.lspInstall[languages[0].id]) : undefined));
  const installState = languages.length === 1 ? effectiveLspInstallState(languages[0], stored) : undefined;
  return languages.length === 1
    ? lspInstallStatusOverride(languages[0].server, installState, t) ?? lspNoticeChipText(languages, t)
    : lspNoticeChipText(languages, t);
}

interface RowProps {
  /** The languages this row/popover should show — `DiffView.tsx`'s own
   * `missingLspLanguages()` call, passing every language with an active
   * `lib/lspInstall.ts` state as that function's own `keepActive` (so one
   * still shows through its success fade-out even after it stops being
   * "missing" — see `LspSetupNoticeLanguage`'s own doc on its `'ok'`
   * state). Never empty when this component is actually mounted. */
  languages: LspSetupNoticeLanguage[];
  /** "Don't show for <Lang>" — `lib/lspDismissed.ts`'s `dismiss`. */
  onDismiss: (id: string) => void;
  /** "Check again" — re-probes `GET /api/setup` and retries any language
   * that's now `ok` (`api/queries.ts`'s `useRecheckLanguageServers`).
   * Resolves `false` when the `setup` refetch itself failed. The popover
   * awaits it for its Checking… / "Still not found." line (Issue #274) and
   * stays open regardless (a language that's now `ok` simply drops out of
   * `languages` on the next render, closing its own section). */
  onCheckAgain: () => Promise<boolean>;
  /** The notice's tone (`Notice.tone` — `danger` after a failed install). */
  tone: NoticeTone;
  /** The list popover's Close button — where focus goes if this row's
   * popover closes because the row's button scrolled out of the list's
   * view while focus was inside it. */
  listCloseRef: RefObject<HTMLButtonElement | null>;
}

/**
 * The missing-language-server notice's row inside `NoticesOverflowChip`'s
 * list popover (2026-09-29, docs/design.md §7 "一覧の行の操作"): its text,
 * the same description its popover's body opens with
 * (`lspSetupRowDescription`), and an `Install…` icon button (a download
 * arrow) on the right that opens `LspSetupPopover`. The row itself isn't a
 * button; the popover is placed under, and returns focus to, that button.
 * The header's own standalone chip was removed in Issue #262, when every
 * notice started living only behind "⚠ N".
 */
export function LspSetupNoticeRow({ languages, onDismiss, onCheckAgain, tone, listCloseRef }: RowProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const chipText = useLspSetupRowText(languages);

  return (
    <NoticeRow tone={tone} text={chipText} description={lspSetupRowDescription(languages, t)}>
      <NoticeRowButton
        ref={anchorRef}
        label={t('setup.lsp.install')}
        icon={<DownloadIcon size={13} />}
        onClick={() => setOpen((o) => !o)}
        expanded={open}
      />
      {open && (
        <LspSetupPopover
          anchorRef={anchorRef}
          listCloseRef={listCloseRef}
          languages={languages}
          onClose={() => setOpen(false)}
          onDismiss={onDismiss}
          onCheckAgain={onCheckAgain}
        />
      )}
    </NoticeRow>
  );
}

interface PopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  listCloseRef: RefObject<HTMLButtonElement | null>;
  languages: LspSetupNoticeLanguage[];
  onClose: () => void;
  onDismiss: (id: string) => void;
  onCheckAgain: () => Promise<boolean>;
}

/** Where a Check again stands, kept by the popover and shared by every
 * section: either button re-checks ALL languages, so every section shows
 * the outcome. Dropped with the popover. */
type RecheckPhase = 'idle' | 'checking' | 'done' | 'failed';

/** What the sections render of the popover's {@link RecheckPhase}. */
interface RecheckView {
  /** Checking… is up: every Check again is disabled. */
  checking: boolean;
  /** The result, once Checking… is over; `null` while idle or checking. */
  result: 'done' | 'failed' | null;
}

/**
 * Closes on Escape or an outside pointerdown, through `Popover`
 * (`usePopoverDismiss`, docs/design.md §49). `NoticesOverflowChip.tsx` can
 * render this NESTED inside its own list popover (`LspSetupNoticeRow`); the
 * outer popover's Escape steps aside for it by the shared registry. × and an outside
 * click/Esc only CLOSE this popover — they never dismiss a language
 * (that's the separate "Don't show for …" button below); the row itself
 * stays. Closing (or reopening) never touches an in-flight/settled install
 * — see `useLspSetupRowText`'s own doc.
 */
function LspSetupPopover({ anchorRef, listCloseRef, languages, onClose, onDismiss, onCheckAgain }: PopoverProps) {
  const t = useT();
  const [phase, setPhase] = useState<RecheckPhase>('idle');
  const checking = useMinDuration(phase === 'checking', CHECKING_MIN_MS);
  // Closing unmounts this; a Check again still in flight must not touch state then.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function checkAgain() {
    setPhase('checking');
    let ok = false;
    try {
      ok = await onCheckAgain();
    } catch {
      // `ok` stays false: shown as "Could not check".
    }
    if (mounted.current) setPhase(ok ? 'done' : 'failed');
  }
  // The result waits for the minimum Checking… time, so it never appears under a still-lit "Checking…".
  const recheck: RecheckView = {
    checking,
    result: !checking && (phase === 'done' || phase === 'failed') ? phase : null,
  };

  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Its button scrolled out of the list's view: close, and if focus was in
  // here, hand it to the list's Close (docs/design.md §7).
  function onAnchorScrolledOut() {
    const focusInside = panelRef.current?.contains(document.activeElement) ?? false;
    onClose();
    if (focusInside) listCloseRef.current?.focus();
  }

  // A single language shows its own explanatory sentence
  // (`lspLanguageDescription`) right under the popover's own heading (which
  // already names it); two or more each get their own language-name
  // heading plus a terser muted status line instead — see
  // `LanguageSection`'s own doc.
  const showLanguageHeadings = languages.length > 1;
  const lspInstall = useAppStore((s) => s.lspInstall);
  // Built once, when the result lands, and kept until the next press: rebuilt on every render it
  // would change when a language's install starts (Install… / Cancel), and the live region would
  // read that as a reaction to something else. Adjusted during render (like `useMinDuration`'s
  // `held`), not in an effect.
  const [frozen, setFrozen] = useState<string | null>(null);
  if (recheck.result === null) {
    if (frozen !== null) setFrozen(null);
  } else if (frozen === null) {
    setFrozen(recheckAnnouncement(languages, recheck.result, lspInstall, t));
  }
  const announcement = frozen ?? '';
  // Issue #603: Run's own button vanishes with the confirm body, so focus moves to × first.
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const storedInstallState = useAppStore((s) => (languages.length === 1 ? installStateOnly(s.lspInstall[languages[0].id]) : undefined));
  const installState = languages.length === 1 ? effectiveLspInstallState(languages[0], storedInstallState) : undefined;
  const heading =
    languages.length === 1
      ? lspInstallStatusOverride(languages[0].server, installState, t) ?? lspNoticeHeading(languages, t)
      : lspNoticeHeading(languages, t);

  return (
    <Popover
      anchorRef={anchorRef}
      bodyRef={bodyRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('lsp.setup.popover')}
      onClose={onClose}
      onAnchorScrolledOut={onAnchorScrolledOut}
    >
      {(close) => (
        <>
          <div className={styles.header}>
            <span className={styles.heading}>{heading}</span>
            <CloseButton size={20} ref={closeButtonRef} onClick={close} />
          </div>
          <div className={styles.body} ref={bodyRef}>
            {languages.map((lang, i) => (
              <div key={lang.id}>
                {i > 0 && <div className={styles.divider} />}
                <LanguageSection
                  lang={lang}
                  showHeading={showLanguageHeadings}
                  closeButtonRef={closeButtonRef}
                  onDismiss={onDismiss}
                  onCheckAgain={checkAgain}
                  recheck={recheck}
                />
              </div>
            ))}
          </div>
          <div className={styles.srOnly} aria-live="polite">
            {announcement}
          </div>
        </>
      )}
    </Popover>
  );
}

/** How long the copy button shows a green checkmark in place of the copy
 * icon after a successful `navigator.clipboard.writeText` — a plain, made-up
 * duration (this app has no other "copied!" affordance to match; the
 * `flash`/`useFlash` machinery elsewhere in this codebase is a DIFFERENT
 * thing — a "you just navigated here" row/file tint, unrelated to a copy
 * confirmation), long enough to actually notice, short enough not to linger. */
const COPIED_FLASH_MS = 1500;

/**
 * One language's own block within the popover — dispatches on whether
 * serpiff can install the language's server itself
 * (`canInstallFromNotice`: `installSupported` and no `missingReason`;
 * Issue #246 stage 3): {@link InstallableLanguageSection} for Go /
 * TypeScript / Rust, {@link ManualInstallLanguageSection} for a language
 * with no install tool at all (Kotlin, Swift, Java, C++), and for C# whose server is there but whose
 * .NET 10 runtime is not (`missingReason`; docs/design.md §8 "C#"). C# (`dotnet`), Python (`uv`) and Perl (`cargo`) have one, like Go / TypeScript / Rust.
 */
function LanguageSection(props: LanguageSectionProps) {
  return canInstallFromNotice(props.lang) ? (
    <InstallableLanguageSection {...props} />
  ) : (
    <ManualInstallLanguageSection {...props} />
  );
}

interface LanguageSectionProps {
  lang: LspSetupNoticeLanguage;
  showHeading: boolean;
  /** The popover's ×: where Run moves focus (Issue #603). */
  closeButtonRef: RefObject<HTMLButtonElement | null>;
  onDismiss: (id: string) => void;
  /** The popover's `checkAgain` (it owns the state, not the section). */
  onCheckAgain: () => void;
  recheck: RecheckView;
}

/** The line a finished Check again leaves for one language — the one place that decides, for both
 * the visible line and the live region. An installable language in an install step (`installState`
 * set: confirm / running / success / error) renders `LspInstallStep` instead of its button row, so it
 * has no line; neither does an `ok` one. */
function recheckLineFor(
  lang: LspSetupNoticeLanguage,
  installState: LspInstallUiState | undefined,
  result: RecheckView['result'],
  t: T,
): string | null {
  // The same condition `LanguageSection` dispatches on: only an installable language swaps its
  // button row for the install step; a manual one (Kotlin, C# without its .NET runtime) keeps its row
  // whatever the store holds.
  if ((canInstallFromNotice(lang) && installState) || result === null) return null;
  return result === 'failed' ? t('setup.couldNotCheck') : lspRecheckResultLine(lang, t);
}

/** What the popover's live region reads: the visible lines, with the language's name in front when
 * there are several (a failure is one sentence for all, so it is read once). Built once, when the
 * result lands, and held (see `LspSetupPopover`). */
function recheckAnnouncement(
  languages: LspSetupNoticeLanguage[],
  result: RecheckView['result'],
  lspInstall: Record<string, LspInstallUiState>,
  t: T,
): string {
  const lines = languages.flatMap((l) => {
    const line = recheckLineFor(l, installStateOnly(lspInstall[l.id]), result, t);
    return line === null ? [] : [{ name: l.name, line }];
  });
  if (result === 'failed') return lines.length > 0 ? t('setup.couldNotCheck') : '';
  return lines.map((l) => (lines.length > 1 ? t('lsp.setup.recheckNamed', { name: l.name, line: l.line }) : l.line)).join(' ');
}

/** The button row's left side after a Check again (Issue #274): the result,
 * or nothing. `margin-right: auto` keeps the buttons right-aligned. */
function RecheckResult({ lang, recheck }: { lang: LspSetupNoticeLanguage; recheck: RecheckView }) {
  const t = useT();
  const installState = useAppStore((s) => installStateOnly(s.lspInstall[lang.id]));
  // No `role="status"` here: it mounts together with its text, which VoiceOver can miss. The
  // popover's always-mounted live region reads the result aloud instead (`recheckAnnouncement`).
  const text = recheckLineFor(lang, installState, recheck.result, t);
  if (text === null) return null;
  return <span className={styles.recheckResult}>{text}</span>;
}

/**
 * The accent "Check again" button, shared by both sections. With `onInstall` (the install plan found its tool,
 * possibly right after this button was pressed) it is the "Install…" button instead: the SAME element, so focus
 * stays on it when Check again turns into Install… (Issue #1656).
 */
function CheckAgainButton({ onCheckAgain, recheck, onInstall }: { onCheckAgain: () => void; recheck: RecheckView; onInstall?: () => void }) {
  const t = useT();
  if (onInstall) {
    return (
      <Button focusRing="inside" variant="primary" size="sm" onClick={onInstall}>
        {t('setup.lsp.install')}
      </Button>
    );
  }
  return (
    // `aria-disabled`, not `disabled`: a disabled element drops focus in some browsers (docs/design.md §8, Retry).
    <Button
      focusRing="inside"
      variant="primary"
      size="sm"
      onClick={() => {
        if (!recheck.checking) onCheckAgain();
      }}
      aria-disabled={recheck.checking}
    >
      {recheck.checking ? t('setup.checking') : t('lsp.setup.checkAgain')}
    </Button>
  );
}

/**
 * {@link LanguageSection} for a language serpiff CAN install itself: its
 * status, the install
 * command (+ copy button), and its button row — OR, once "Install…"/"Try
 * again…" has been pressed, `LspInstallStep`'s confirm/running/success/
 * failure body instead (Issue #130 stage 2). `showHeading` picks between
 * the single-language layout (no name heading of its own; a full
 * explanatory sentence instead) and the two-or-more layout (a name heading
 * plus a terser status line) — kept for both the stage 1 body and the
 * install body, so a reader mid-install in a two-language popover still
 * sees which language it's about.
 *
 * `GET /api/lsp/{lang}/install-plan` is fetched HERE, unconditionally,
 * rather than only once "Install…" is pressed (docs/design.md §8 stage 2:
 * "install-plan はポップオーバーを開いたときに取得") — this component only
 * exists while the popover is open, so mounting it IS "the popover
 * opened". A failed/still-loading plan (`plan.data === undefined`) is
 * treated as "no tool" — the stage 1 `[Check again]` button shows instead
 * of `[Install…]` until a real plan with a `tool` actually lands (the same
 * button element turns into Install…, so focus stays).
 *
 * Once the plan says there is no tool (Issue #1656), its sentence
 * ({@link noToolDescription}) stands in for the description, or for the status
 * line under a heading with two or more languages, and `installIntro` is left out.
 */
function InstallableLanguageSection({ lang, showHeading, closeButtonRef, onDismiss, onCheckAgain, recheck }: LanguageSectionProps) {
  const t = useT();
  const qc = useQueryClient();
  const plan = useLspInstallPlan(lang.id, true);
  const setInstallState = useAppStore((s) => s.setLspInstallState);
  const installState = useAppStore((s) => installStateOnly(s.lspInstall[lang.id]));
  const setupQuery = useSetup();
  // Review fix "n7": only shown once `useSetup()`'s own post-success
  // refetch has actually landed (`state === 'ok'`) — otherwise, right after
  // a successful install, this would briefly show whatever STALE version
  // (usually none at all — the language was `missing`/`too_old` a moment
  // ago) `setup` still had cached from before `runLspInstall`'s own
  // `invalidateQueries` finished refetching.
  const installedVersion =
    setupQuery.data?.languages[lang.id]?.state === 'ok' ? setupQuery.data.languages[lang.id].version : null;
  // Issue #603: Run moves focus to × before the confirm body (and Run with it) goes; a failure
  // hands it to this section's Try again…, unless the reader moved it meanwhile.
  const tryAgainRef = useRef<HTMLButtonElement>(null);
  const armRefocus = useRefocusOnError(installState?.status, closeButtonRef, tryAgainRef);
  function run() {
    armRefocus();
    closeButtonRef.current?.focus();
    void runLspInstall(qc, lang.id);
  }
  // Review fix "b3": the success-state fade timer lives in `runLspInstall`
  // itself now, not here — a component-level effect only runs while
  // something is mounted to own it, which a closed popover isn't.

  // One branch for confirm / running / success / error, so `LspInstallStep` (and the live region
  // it owns) is the same element across all four.
  if (installState) {
    return (
      <div className={styles.section}>
        {showHeading && <div className={styles.languageHeading}>{lang.name}</div>}
        <LspInstallStep
          state={installState}
          serverName={lang.server}
          displayName={lang.name}
          command={plan.data?.command ?? lang.installCommand}
          tool={plan.data?.tool ?? null}
          targetDir={plan.data?.target_dir ?? null}
          installedVersion={installedVersion}
          onCancel={() => setInstallState(lang.id, undefined)}
          onRun={run}
        />
        {installState.status === 'error' && (
          <ButtonRow>
            <Button focusRing="inside" tone="muted" size="sm" onClick={() => onDismiss(lang.id)}>
              {t('lsp.setup.dontShow', { name: lang.name })}
            </Button>
            <Button focusRing="inside" variant="primary" size="sm" ref={tryAgainRef} onClick={() => setInstallState(lang.id, { status: 'confirm' })}>
              {t('setup.lsp.retry')}
            </Button>
          </ButtonRow>
        )}
      </div>
    );
  }

  const hasTool = plan.data?.tool != null;
  // Issue #1656: the sentence naming the missing tool replaces the status line too (two or more languages),
  // and then says what to run, so the `installIntro` line below would say it twice.
  const noTool = noToolDescription(lang, plan.data, t);

  return (
    <div className={styles.section}>
      {showHeading && <div className={styles.languageHeading}>{lang.name}</div>}
      <div className={showHeading && noTool === undefined ? styles.statusLine : styles.description}>
        {noTool ?? (showHeading ? lspLanguageStatusLine(lang, t) : lspLanguageDescription(lang, t))}
      </div>
      {!showHeading && noTool === undefined && <div className={styles.installIntro}>{t('lsp.setup.installIntro')}</div>}
      <CommandRow command={lang.installCommand} server={lang.server} />
      <RecheckResult lang={lang} recheck={recheck} />
      <ButtonRow>
        <Button focusRing="inside" tone="muted" size="sm" onClick={() => onDismiss(lang.id)}>
          {t('lsp.setup.dontShow', { name: lang.name })}
        </Button>
        <CheckAgainButton
          onCheckAgain={onCheckAgain}
          recheck={recheck}
          onInstall={hasTool ? () => setInstallState(lang.id, { status: 'confirm' }) : undefined}
        />
      </ButtonRow>
    </div>
  );
}

/**
 * {@link LanguageSection} for a language with no install tool at all
 * (`installSupported: false` — Kotlin, whose `install_command` is a
 * compound shell command serpiff never runs, and Swift, whose
 * sourcekit-lsp comes with the Swift toolchain; Issue #246 stage 3 — and C# with a `missingReason`, which
 * needs the .NET runtime, not another install): no
 * `install-plan` fetch and no Install…, just the explanation, then the
 * server's own `install_command` to copy — or, when that is an install
 * page's URL (Kotlin outside macOS, Swift outside macOS), a link to it
 * (opened the §17 "外部リンク" way) — and `[Don't show for <Lang>] [Check
 * again]`. What it shows is `lib/lspSetupNotice.ts`'s
 * `manualInstallSectionContent`. With a `missingReason` that is the full
 * explanation alone: no command, no link.
 */
function ManualInstallLanguageSection({ lang, showHeading, onDismiss, onCheckAgain, recheck }: LanguageSectionProps) {
  const t = useT();
  const content = manualInstallSectionContent(lang, showHeading, t);
  return (
    <div className={styles.section}>
      {content.heading !== null && <div className={styles.languageHeading}>{content.heading}</div>}
      <div className={showHeading ? styles.statusLine : styles.description}>{content.text}</div>
      {content.intro !== null && <div className={styles.installIntro}>{content.intro}</div>}
      {content.command !== null && <CommandRow command={content.command} server={lang.server} />}
      {content.link !== null && (
        <div className={styles.installIntro}>
          {t('lsp.setup.installFromBefore')}
          <a href={content.link.url} className={styles.externalLink} {...externalLinkClickHandlers(content.link.url)}>
            {content.link.label}
          </a>
          {t('lsp.setup.installFromAfter')}
        </div>
      )}
      <RecheckResult lang={lang} recheck={recheck} />
      <ButtonRow>
        <Button focusRing="inside" tone="muted" size="sm" onClick={() => onDismiss(lang.id)}>
          {t('lsp.setup.dontShow', { name: lang.name })}
        </Button>
        <CheckAgainButton onCheckAgain={onCheckAgain} recheck={recheck} />
      </ButtonRow>
    </div>
  );
}

/**
 * The monospace command + icon copy button (Issue #130 stage 1) — shared by
 * both kinds of {@link LanguageSection}. The copy button swaps to a green
 * check for {@link COPIED_FLASH_MS} after a successful
 * `navigator.clipboard.writeText`.
 */
export function CommandRow({
  command,
  server,
  copyLabel,
}: {
  command: string;
  server: string;
  /** The copy button's accessible name; defaults to the install command's. */
  copyLabel?: string;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  // The pending "switch back to the copy icon" timer, so it can be cleared
  // both on unmount and on a rapid second copy (review fix) — without
  // this, an unmounted row (the popover closed, or this language dropped
  // out of `languages` on a "Check again") would still fire `setCopied` on
  // a component that's no longer there.
  const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimeoutRef.current !== null) clearTimeout(copiedTimeoutRef.current);
    };
  }, []);

  function handleCopy() {
    navigator.clipboard
      .writeText(command)
      .then(() => {
        setCopied(true);
        if (copiedTimeoutRef.current !== null) clearTimeout(copiedTimeoutRef.current);
        copiedTimeoutRef.current = setTimeout(() => {
          copiedTimeoutRef.current = null;
          setCopied(false);
        }, COPIED_FLASH_MS);
      })
      .catch(() => {
        // Clipboard access denied/unavailable (an insecure context, a
        // permission the reader never granted, ...) — the command is still
        // right there as plain text to select and copy by hand, so this is
        // silently swallowed rather than shown as an error.
      });
  }

  return (
    <div className={styles.commandRow}>
      <code className={styles.command}>{command}</code>
      <IconButton
        size={24}
        frame="outline"
        focusRing="inside"
        onClick={handleCopy}
        // Issue #246 review "n4": names the server so two languages' copy
        // buttons in one popover are told apart by a screen reader.
        label={copied ? t('common.copied') : (copyLabel ?? t('lsp.setup.copyInstall', { server }))}
        title={copied ? t('common.copied') : t('common.copyCommand')}
      >
        {copied ? <CheckIcon size={13} className={styles.copiedIcon} /> : <CopyIcon size={13} />}
      </IconButton>
    </div>
  );
}
