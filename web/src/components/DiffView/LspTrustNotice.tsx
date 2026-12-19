// The LSP-trust notice's row and its popover (Issue #164 stage 2,
// Issue #245 stage 3, docs/design.md §8's "web: 信頼のチップとポップオーバー").
// Modeled directly on `LspSetupNotice.tsx` (the install suggestion) —
// same shell, same outside-click/Esc-closes-without-acting popover behavior,
// and (review "c5") the exact same shared CSS classes (`body`/
// `popover`/`header`/`heading`/`section`/
// `description`/`languageHeading`/`divider`,
// imported from `LspSetupNotice.module.css` rather than duplicated —
// `LspTrustNotice.module.css` only keeps what's genuinely new here) — but
// the two are mutually exclusive per session (`headerNotices.ts`'s own
// doc): this one only ever renders while that one doesn't apply.
//
// Issue #245 stage 3: every language's own wording (chip/heading text,
// popover description, progress verb) is generalized per language —
// `lib/lspTrustNotice.ts`'s own table — rather than hardcoded to Rust.
// Unlike `LspSetupNotice.tsx`'s per-LANGUAGE "Don't show"/"Install…" (each
// language dismisses/installs independently), trust is per SESSION: a
// single "Keep off"/"Trust this PR" button pair covers every language
// `languages` lists, since `POST .../lsp/trust` has no per-language body
// (docs/design.md §8 "信頼") — only the DESCRIPTION/progress rows repeat
// per language, not the actions.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { useT } from '../../i18n';
import { formatList } from '../../lib/list';
import type { NoticeTone } from '../../lib/headerNotices';
import { effectiveLspTrustState, lspTrustStatusOverride, runLspTrust } from '../../lib/lspTrust';
import {
  lspTrustChipText,
  lspTrustDescription,
  lspTrustHeading,
  lspTrustProgressVerb,
  lspTrustRowDescription,
} from '../../lib/lspTrustNotice';
import type { LspTrustNoticeLanguage } from '../../lib/lspTrustNotice';
import { useRefocusOnError } from '../../lib/useRefocusOnError';
import { useAppStore } from '../../store';
import { CheckIcon } from '../Icons/CheckIcon';
import { CloseButton } from '../IconButton/CloseButton';
import { CloseIcon } from '../Icons/CloseIcon';
import { PowerIcon } from '../Icons/PowerIcon';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Popover } from '../Popover/Popover';
import sharedStyles from './LspSetupNotice.module.css';
import styles from './LspTrustNotice.module.css';
import { NoticeRow, NoticeRowButton } from './NoticeRow';

/** The text the list row shows for this notice — `lspTrustChipText`, or
 * the in-flight trust's own status line ("Starting rust-analyzer", …)
 * while one is running. The row's TONE comes from `Notice.tone` instead
 * (`DiffView.tsx` turns a failed `POST .../trust` into `danger` there). */
function useLspTrustRowText(languages: LspTrustNoticeLanguage[], sessionId: number): string {
  const uiLang = useAppStore((s) => s.language);
  const rawTrustState = useAppStore((s) => s.lspTrust[sessionId]);
  // Issue #164 review "c2" (generalized to 2+ languages in Issue #245
  // stage 3): a `'started'` trust whose languages have ALL since reported
  // `'failed'` reads as idle here — see `effectiveLspTrustState`'s own doc
  // for why this is computed at render time rather than by clearing the
  // store entry on a timer. Looks up each id straight off `languages` (this
  // component's own prop) rather than a second store read — by the time
  // `languages` includes a `keepActive`-preserved entry, its `.state` IS
  // that language's real current `lsp/status` state.
  const trustState = effectiveLspTrustState(rawTrustState, (id) => languages.find((l) => l.id === id)?.state);
  return lspTrustStatusOverride(languages, trustState, uiLang) ?? lspTrustChipText(languages, uiLang);
}

interface RowProps {
  /** The language(s) this row/popover should show — `DiffView.tsx`'s own
   * `untrustedLspLanguages()` call, passing this session's own active
   * `lib/lspTrust.ts` language id(s) (if any) as that function's
   * `keepActive` so the row keeps showing through "Starting rust-analyzer"
   * (or, with both languages trusted at once, "Starting rust-analyzer and
   * kotlin-lsp") and its own `ready` fade-out even after the language(s)
   * stop reporting `'untrusted'`. Never empty when this component is
   * actually mounted. */
  languages: LspTrustNoticeLanguage[];
  sessionId: number;
  /** `SessionInfo.head_sha` — shown, shortened, as the popover's `Head`
   * row. */
  headSha: string;
  /** The popover's `Author` row — `lib/lspTrustNotice.ts`'s `lspTrustAuthor`,
   * sourced from `lsp/status`'s own `pr_author` (docs/design.md §8: the
   * author is itself an input to the trust decision, so it comes straight
   * off the SAME cached auto-trust check that decided `untrusted`, not
   * from an unrelated `GET .../review` cache peek). `null` omits the row —
   * see `LspStatusResponse.pr_author`'s own doc for when that happens. */
  author: string | null;
  /** "Keep off" — `lib/lspTrustDismissed.ts`'s `keepOff`. */
  onKeepOff: () => void;
  /** The notice's tone (`Notice.tone` — `danger` after a failed trust
   * POST). */
  tone: NoticeTone;
  /** The list popover's Close button — where focus goes if this row's
   * popover closes because the row's button scrolled out of the list's
   * view while focus was inside it. */
  listCloseRef: RefObject<HTMLButtonElement | null>;
  /** Issue #293 (docs/design.md §8 「Calls の空状態」): the header was asked
   * to open the trust popover (`CallsTree`'s `Turn on…`). While true — on
   * mount, or when it turns true with the list already open — the popover
   * opens and focus moves to this row's `Turn on…` button, where it would be
   * after clicking it by hand. */
  openRequested?: boolean;
  /** Called once the request above has been acted on. */
  onOpenHandled?: () => void;
}

/**
 * The trust notice's row inside `NoticesOverflowChip`'s list popover
 * (2026-09-29, docs/design.md §7 "一覧の行の操作"): its text,
 * `LSP_TRUST_ROW_DESCRIPTION`, and a `Turn on…` icon button (the power
 * symbol) on the right that opens `LspTrustPopover`. The row itself isn't a
 * button; the popover is placed under, and returns focus to, that button.
 * Same shape as `LspSetupNotice.tsx`'s own `LspSetupNoticeRow`.
 */
export function LspTrustNoticeRow({
  languages,
  sessionId,
  headSha,
  author,
  onKeepOff,
  tone,
  listCloseRef,
  openRequested = false,
  onOpenHandled,
}: RowProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const chipText = useLspTrustRowText(languages, sessionId);

  // Render-time (like `NoticesOverflowChip`'s own session-switch close): the
  // popover is already mounted in the same commit as the row on a fresh list.
  if (openRequested && !open) setOpen(true);
  useEffect(() => {
    if (!openRequested) return;
    anchorRef.current?.focus();
    onOpenHandled?.();
  }, [openRequested, onOpenHandled]);

  return (
    <NoticeRow tone={tone} text={chipText} description={lspTrustRowDescription(t)}>
      <NoticeRowButton
        ref={anchorRef}
        label={t('lsp.trust.turnOn')}
        icon={<PowerIcon size={13} />}
        onClick={() => setOpen((o) => !o)}
        expanded={open}
      />
      {open && (
        <LspTrustPopover
          anchorRef={anchorRef}
          listCloseRef={listCloseRef}
          languages={languages}
          sessionId={sessionId}
          headSha={headSha}
          author={author}
          onClose={() => setOpen(false)}
          onKeepOff={onKeepOff}
        />
      )}
    </NoticeRow>
  );
}

interface PopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  listCloseRef: RefObject<HTMLButtonElement | null>;
  languages: LspTrustNoticeLanguage[];
  sessionId: number;
  headSha: string;
  author: string | null;
  onClose: () => void;
  onKeepOff: () => void;
}

/**
 * Closes on Escape or an outside pointerdown through `Popover`
 * (`usePopoverDismiss`, docs/design.md §49). × and an
 * outside click/Esc only CLOSE this popover — they never keep the language
 * off (that's the separate "Keep off" button) or trust it (docs/design.md
 * §8: "×・外クリック・Esc は閉じるだけ").
 */
function LspTrustPopover({ anchorRef, listCloseRef, languages, sessionId, headSha, author, onClose, onKeepOff }: PopoverProps) {
  const t = useT();
  const uiLang = useAppStore((s) => s.language);
  const panelRef = useRef<HTMLDivElement>(null);
  // Same "button scrolled out of the list's view" close as
  // `LspSetupNotice.tsx`'s own popover.
  const bodyRef = useRef<HTMLDivElement>(null);
  function onAnchorScrolledOut() {
    const focusInside = panelRef.current?.contains(document.activeElement) ?? false;
    onClose();
    if (focusInside) listCloseRef.current?.focus();
  }
  const qc = useQueryClient();
  const rawTrustState = useAppStore((s) => s.lspTrust[sessionId]);
  // See `useLspTrustRowText`'s own doc on `effectiveLspTrustState` (review
  // "c2", generalized to "every covered language failed" in Issue #245
  // stage 3 review "m2") — same derivation, applied here too so the
  // popover goes idle (closes/disappears via `DiffView.tsx`'s own effect)
  // once EVERY language it was tracking has failed, rather than the moment
  // just one has — a single failed language among several instead gets its
  // own `✕ <server> couldn't start.` row below (review "m3"), while any
  // still-starting sibling keeps its own progress row.
  const trustState = effectiveLspTrustState(rawTrustState, (id) => languages.find((l) => l.id === id)?.state);

  // Issue #278: the pressed Trust button turns `disabled` and then vanishes
  // (`started` swaps the body), which would drop focus to <body> — so move
  // it to × (always present) BEFORE starting the trust.
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const trustRef = useRef<HTMLButtonElement>(null);
  function trust() {
    armRefocus();
    closeButtonRef.current?.focus();
    void runLspTrust(qc, sessionId, languages.map((l) => l.id));
  }

  // Issue #278: a failed trust re-enables Trust; hand focus back to it, but
  // only if focus is still on × (where `trust` put it).
  const armRefocus = useRefocusOnError(trustState?.status, closeButtonRef, trustRef);

  if (languages.length === 0) return null;

  const heading = lspTrustStatusOverride(languages, trustState, uiLang) ?? lspTrustHeading(languages, uiLang);
  const posting = trustState?.status === 'posting';
  const started = trustState?.status === 'started';
  // Issue #245 stage 3: a single language never shows its own bold name
  // heading (the popover's own heading above already names it) — same
  // convention `LspSetupNotice.tsx`'s `LanguageSection`'s `showHeading` uses
  // for the install popover, reusing that component's OWN `.languageHeading`
  // class (`sharedStyles`) rather than adding a second copy of it here.
  const showLanguageHeadings = languages.length > 1;

  return (
    <Popover
      anchorRef={anchorRef}
      bodyRef={bodyRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('lsp.trust.popover', { names: formatList(languages.map((l) => l.name), uiLang) })}
      onClose={onClose}
      onAnchorScrolledOut={onAnchorScrolledOut}
    >
      {(close) => (
        <>
          <div className={sharedStyles.header}>
            <span className={sharedStyles.heading} aria-live="polite">
              {heading}
            </span>
            <CloseButton size={20} ref={closeButtonRef} onClick={close} />
          </div>
          {/* Scrolls once the popover reaches the viewport's bottom margin
              (`usePopoverPlacement`); the header above stays put. */}
          <div className={sharedStyles.body} ref={bodyRef}>
            {started ? null : showLanguageHeadings ? (
              // docs/design.md §8: "本文は言語ごとの説明を順に" — each language's
              // own sentence, in the same order as the heading names them
              // (`languages` is sorted by id). Same `sharedStyles.section`
              // wrapping as the `started` rows in the live region below (review
              // "m1"), so a 2-language popover's heading + sentence get the same
              // 6px gap a single language's own description always had.
              <>
                {languages.map((lang, i) => (
                  <div key={lang.id}>
                    {i > 0 && <div className={sharedStyles.divider} />}
                    <div className={sharedStyles.section}>
                      <div className={sharedStyles.languageHeading}>{lang.name}</div>
                      <div className={sharedStyles.description}>{lspTrustDescription(lang, t)}</div>
                    </div>
                  </div>
                ))}
                <div className={sharedStyles.section}>
                  <dl className={styles.meta}>
                    {author !== null && (
                      <>
                        <dt>{t('lsp.trust.author')}</dt>
                        <dd>{author}</dd>
                      </>
                    )}
                    <dt>{t('lsp.trust.head')}</dt>
                    <dd>{headSha.slice(0, 7)}</dd>
                  </dl>
                  <div className={styles.caution}>{t('lsp.trust.caution')}</div>
                  <ButtonRow>
                    <Button focusRing="inside" tone="muted" size="sm" disabled={posting} onClick={onKeepOff}>
                      {t('lsp.trust.keepOff')}
                    </Button>
                    <Button focusRing="inside" variant="primary" tone="warn" size="sm" ref={trustRef} disabled={posting} onClick={trust}>
                      {t('lsp.trust.trust')}
                    </Button>
                  </ButtonRow>
                </div>
              </>
            ) : (
              // Issue #245 stage 3 review "d2": a SINGLE language keeps the
              // exact stage 2 structure — description, Author/Head, the
              // caution line, and the button row all inside the SAME
              // `sharedStyles.section`, not split into two sibling `.section`s
              // (which would give the description its own 8px `Popover` gap
              // above Author/Head instead of the original 6px).
              <div className={sharedStyles.section}>
                <div className={sharedStyles.description}>{lspTrustDescription(languages[0], t)}</div>
                <dl className={styles.meta}>
                  {author !== null && (
                    <>
                      <dt>{t('lsp.trust.author')}</dt>
                      <dd>{author}</dd>
                    </>
                  )}
                  <dt>{t('lsp.trust.head')}</dt>
                  <dd>{headSha.slice(0, 7)}</dd>
                </dl>
                <div className={styles.caution}>{t('lsp.trust.caution')}</div>
                <ButtonRow>
                  <Button focusRing="inside" tone="muted" size="sm" disabled={posting} onClick={onKeepOff}>
                    {t('lsp.trust.keepOff')}
                  </Button>
                  <Button focusRing="inside" variant="primary" tone="warn" size="sm" ref={trustRef} disabled={posting} onClick={trust}>
                    {t('lsp.trust.trust')}
                  </Button>
                </ButtonRow>
              </div>
            )}
            {/* Issue #278: always mounted so screen readers announce changes
                (content inserted together with its live region is often missed);
                only the contents change. Sits after the form in the SAME slot in
                both states. `.live` keeps the 8px body gap; see its CSS. */}
            <div className={`${styles.live} ${started ? '' : styles.liveBelowForm}`} aria-live="polite">
              {started
                ? // Issue #164 review "c1" (generalized to 2+ languages in Issue
                  // #245 stage 3, review "m1"/"m3"): one row per language, EACH in
                  // its own `sharedStyles.section` — same shell
                  // `LspSetupNotice.tsx`'s own `LanguageSection` uses for its
                  // per-language block, needed here too so the row's own internal
                  // 6px gap (e.g. between the spinner line and
                  // `styles.startingNote`) actually applies — a per-language
                  // wrapper `<div>` with no layout class of its own left those two
                  // as plain block children with no gap between them at all
                  // (review "m1"). Tells apart "still coming up" (spinner + its own
                  // progress verb), "already ready" (a check, mirroring
                  // `LspInstallStep.tsx`'s own install-success body), and "gave up"
                  // (a danger ✕, review "m3" — same treatment as a failed
                  // `POST .../trust` below, not a spinner: nothing is "in progress"
                  // for a language that already failed) — the fade-out itself
                  // (`LSP_INSTALL_SUCCESS_FADE_MS`, `DiffView.tsx`'s own effect)
                  // only fires once EVERY language is settled, ready or failed
                  // (`lspTrustClearDelay`), so a still-starting language never has
                  // its row yanked out from under it by a sibling finishing first —
                  // and the heading above names only whichever of these each
                  // language currently is (`lspTrustStatusOverride`'s own doc).
                  languages.map((lang, i) => (
                    <div key={lang.id}>
                      {i > 0 && <div className={sharedStyles.divider} />}
                      <div className={sharedStyles.section}>
                        {showLanguageHeadings && <div className={sharedStyles.languageHeading}>{lang.name}</div>}
                        {lang.state === 'ready' ? (
                          <div className={styles.resultRow}>
                            <span className={styles.successMark}>
                              <CheckIcon size={13} />
                            </span>
                            <span>{t('lsp.trust.featuresReady', { name: lang.name })}</span>
                          </div>
                        ) : lang.state === 'failed' ? (
                          <div className={styles.errorRow}>
                            <span className={styles.dangerMark}>
                              <CloseIcon size={12} />
                            </span>
                            <span>{t('lsp.trust.couldNotStart', { server: lang.server })}</span>
                          </div>
                        ) : (
                          <>
                            <div className={styles.resultRow}>
                              <RefreshIcon size={13} className={styles.spinner} />
                              <span>{lspTrustProgressVerb(lang, t)}…</span>
                            </div>
                            <div className={styles.startingNote}>{t('lsp.trust.willAppear')}</div>
                          </>
                        )}
                      </div>
                    </div>
                  ))
                : trustState?.status === 'error' && (
                    <div className={styles.errorRow}>
                      <span className={styles.dangerMark}>
                        <CloseIcon size={12} />
                      </span>
                      <span>{trustState.lostConnection ? t('lsp.trust.lostConnection') : trustState.message}</span>
                    </div>
                  )}
            </div>
          </div>
        </>
      )}
    </Popover>
  );
}
