// Pure logic behind the header bar's "a language server is missing" chip
// and its popover (Issue #130 stage 1, docs/design.md §8's "Language
// Server が無いときの提案") — split out from the component
// (`components/DiffView/LspSetupNotice.tsx`) so the judgment calls (which
// languages count as missing, what the chip/popover say) are plain,
// unit-testable data, same convention as `headerNotices.ts`.

import type { T } from '../i18n';
import type { LspInstallUiState } from './lspInstall';
import type { LspMissingReason, LspStatusResponse, SetupInfo } from '../api/types';

/** One language the header bar should offer to install/upgrade — a merge
 * of `SetupInfo.languages[id]` (state, name, server, version, the install
 * command) filtered down by `missingLspLanguages` below.
 *
 * `state` also allows `'ok'` (Issue #130 stage 2) for the one case a
 * language can appear here despite no longer actually being missing: a
 * just-succeeded "Install…" whose popover/chip section is still fading out
 * (`lib/lspInstall.ts`'s `LSP_INSTALL_SUCCESS_FADE_MS`) — by the time that
 * install's `POST /api/lsp/{lang}/install` resolves and invalidates
 * `setup`, the refetch that actually flips this language's real state to
 * `'ok'` can land well before the fade timer does, and the section must
 * keep showing its success body regardless — see `missingLspLanguages`'s
 * own `keepActive` parameter below, which is what `'ok'` actually comes
 * from. Never produced without it.
 *
 * `lspLanguageDescription`/`lspLanguageStatusLine` are never called for an
 * `'ok'` entry — `LanguageSection` (`components/DiffView/LspSetupNotice.tsx`)
 * switches to `LspInstallStep` instead (reading only `name`/`server`/
 * `installCommand` off it) whenever an install is active, which an `'ok'`
 * entry always coincides with. `lspNoticeChipText`/`lspNoticeHeading`
 * DO still read `.state` directly and would mishandle `'ok'` on their own
 * (both only distinguish `'missing'` from everything else, which used to
 * mean `'ok'` fell into their `too_old`-shaped wording — review fix "b2",
 * e.g. a successful GO install once briefly showing "Go 7+ required",
 * even though Go has no version floor at all) — callers must check
 * `lib/lspInstall.ts`'s `lspInstallStatusOverride` FIRST and only fall
 * back to these two when it returns `null` (see `LspSetupNoticeRow`/
 * `LspSetupPopover`), which it never does while `state` is `'ok'` (that
 * only ever coincides with an active `success` install state, which the
 * override handles).
 */
export interface LspSetupNoticeLanguage {
  id: string;
  state: 'missing' | 'too_old' | 'ok';
  /** `LspSetupLanguageStatus.name` — `"Go"` / `"TypeScript"`. */
  name: string;
  /** `LspSetupLanguageStatus.server` — `"gopls"` / `"tsc"`. */
  server: string;
  version: string | null;
  installCommand: string;
  /** `LspSetupLanguageStatus.install_supported` (review fix m3, Issue
   * #245) — `false` for Kotlin and Swift. `components/DiffView/LspSetupNotice.tsx`'s
   * `noToolDescription` reads this BEFORE it ever looks at `install-plan`'s
   * own `tool`, so a language with no automated install story never shows
   * the "couldn't find `<tool>` on PATH" wording that field is for — and
   * (Issue #246 stage 3) picks the popover section with no Install… and no
   * `install-plan` fetch at all ({@link manualInstallSectionContent}). */
  installSupported: boolean;
  /** `LspSetupLanguageStatus.missing_reason` (docs/design.md §8 "C#" →
   * "Setup とインストール"): `dotnet_runtime` when the server is installed
   * but its .NET 10 runtime is not. Such a language is `missing`, but has no
   * Install… and no `install-plan` fetch ({@link canInstallFromNotice}):
   * installing the server again would not fix it. `null` otherwise (and
   * always for a `too_old` or `'ok'` entry). */
  missingReason: LspMissingReason | null;
}

/** Where to get the .NET SDK (docs/design.md §8 "C#"): what the
 * `dotnet_runtime` guidance points at, in the Setup rows and the header. */
export const DOTNET_DOWNLOAD_URL = 'https://dotnet.microsoft.com/download';

/** Whether serpiff can run an install for this language from the header
 * popover: it has an install tool AND the problem is the server, not the
 * .NET runtime it needs (`missingReason`). `LanguageSection` dispatches on
 * this; `false` picks {@link manualInstallSectionContent}'s layout. */
export function canInstallFromNotice(lang: LspSetupNoticeLanguage): boolean {
  return lang.installSupported && lang.missingReason === null;
}

/** The store's state for a language as the missing-server rows see it: an UPDATE flow (Issue #1033,
 * `state.update`) is not theirs, so it reads as none. A language that went missing while an update's
 * state was left in the store must not get update wording or an update's confirm step in its install row. */
export function installStateOnly(state: LspInstallUiState | undefined): LspInstallUiState | undefined {
  return state?.update === undefined ? state : undefined;
}

/** The install state in the store that applies to this language: all of it
 * for a language {@link canInstallFromNotice}, and only a run still in flight
 * for one with a `missingReason` (a leftover confirm / success / error there
 * would put Install wording over the .NET guidance). `undefined` when none
 * applies. The header's row text, popover heading and tone, and the Setup
 * row all go through this. */
export function effectiveLspInstallState(
  lang: Pick<LspSetupNoticeLanguage, 'missingReason'>,
  installState: LspInstallUiState | undefined,
): LspInstallUiState | undefined {
  return lang.missingReason === null || installState?.status === 'running' ? installState : undefined;
}

/** The languages whose server ships with the language's own toolchain
 * (Issue #246 stage 3: sourcekit-lsp comes with Swift / Xcode's Command
 * Line Tools) — there's no separate package to install, and the
 * explanation says so ({@link toolchainServerDescription}). */
const TOOLCHAIN_SERVER_LANGUAGES: ReadonlySet<string> = new Set(['swift']);

/** The explanation for a server that ships with its language's toolchain
 * (Issue #246 stage 3, sourcekit-lsp) — shared by the header popover
 * ({@link lspLanguageDescription}) and the popover's manual-install section. */
export function toolchainServerDescription(name: string, server: string, t: T): string {
  return t('lsp.setup.toolchain', { name, server });
}

/** `installCommand` itself when it's an install page's URL rather than a
 * command to run (Issue #246 stage 3: Swift's and Kotlin's
 * `install_command` outside macOS — `LspLanguage::install_command`), with
 * the text a link to it shows (`label`: the URL without scheme, `www.` and
 * trailing slash — `swift.org/install`); `null` for an ordinary command. */
export function installPageLink(installCommand: string): { url: string; label: string } | null {
  if (!/^https?:\/\//.test(installCommand)) return null;
  return {
    url: installCommand,
    label: installCommand.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''),
  };
}

/** What a no-install-tool language's popover section shows (Issue #246
 * stage 3, `components/DiffView/LspSetupNotice.tsx`'s
 * `ManualInstallLanguageSection` — Kotlin and Swift, and C# whose .NET
 * runtime is missing) — pulled out as plain
 * data so the layouts are testable without rendering:
 *
 * - `heading`: the language's own name heading, only with two or more
 *   languages in the popover (`showHeading`)
 * - `text`: the full sentence alone ({@link lspLanguageDescription}), or
 *   the terse status line ({@link lspLanguageStatusLine}) under a heading
 *   (a `missingReason` always gets the full sentence: it names the SDK and
 *   its page, which the status line does not)
 * - `intro`: `Install it, then check again:` above the command — alone only
 * - `command`: the server's `install_command` to copy, when it's a command
 * - `link`: otherwise, the install page it names ({@link installPageLink})
 *
 * With a `missingReason` (docs/design.md §8 "C#") there is only the text:
 * no intro, no command and no link.
 */
export interface ManualInstallSectionContent {
  heading: string | null;
  text: string;
  intro: string | null;
  command: string | null;
  link: { url: string; label: string } | null;
}

export function manualInstallSectionContent(
  lang: LspSetupNoticeLanguage,
  showHeading: boolean,
  t: T,
): ManualInstallSectionContent {
  // A missing .NET runtime: the full sentence names the SDK and its page
  // (even under a heading, where nothing else says them), and the server's
  // own install command would not help.
  if (lang.missingReason !== null) {
    return {
      heading: showHeading ? lang.name : null,
      text: lspLanguageDescription(lang, t),
      intro: null,
      command: null,
      link: null,
    };
  }
  const link = installPageLink(lang.installCommand);
  return {
    heading: showHeading ? lang.name : null,
    text: showHeading ? lspLanguageStatusLine(lang, t) : lspLanguageDescription(lang, t),
    intro: link === null && !showHeading ? t('lsp.setup.installIntro') : null,
    command: link === null ? lang.installCommand : null,
    link,
  };
}

/** Default for `missingLspLanguages`'s `keepActive` parameter — a plain
 * `new Set()` inline as the parameter default would be a fresh (but
 * always-empty, so harmless either way) object per call; named here purely
 * so it reads as "there's a real default" at the call site rather than an
 * easy-to-miss inline literal. */
const NO_KEPT_ACTIVE_LANGUAGES: ReadonlySet<string> = new Set();

/**
 * Which languages the header bar's chip/popover should offer right now —
 * every language whose `GET /api/setup` state is `missing`/`too_old` (OR
 * is in `keepActive` — see below), AND is `enabled` per `lsp/status` (a
 * language turned off in `config.toml` has nothing to install its way out
 * of), AND has at least one of its own extensions among `filePaths` (no
 * point nagging about TypeScript in an all-Go session), AND hasn't been
 * dismissed. `undefined` `setup`/`lspStatus` (still loading, or errored) is
 * treated as "nothing to show" — the chip simply doesn't appear until both
 * have answered, same as every other header-bar notice that depends on a
 * query's data.
 *
 * `keepActive` (Issue #130 stage 2, review fix "b4"): language ids to
 * include even when their OWN `GET /api/setup` state is no longer
 * `missing`/`too_old` — `DiffView.tsx` passes the ids that still have an
 * active `lib/lspInstall.ts` state, so a just-succeeded install's success
 * body keeps showing (as `state: 'ok'` — see {@link LspSetupNoticeLanguage}'s
 * own doc) for the rest of its fade-out (`LSP_INSTALL_SUCCESS_FADE_MS`)
 * even once `setup`'s own refetch has already flipped that language away
 * from "missing". Deliberately does NOT bypass the `dismissed`/`enabled`/
 * `hasFile` checks below — an install started from `SetupPanel` (unrelated
 * to whatever session/diff is open) must not make an irrelevant language's
 * chip/section appear in THIS session's header just because
 * `lib/lspInstall.ts`'s state happens to be truthy for it (the bug
 * `keepActive` fixes is narrower than "always keep showing an active
 * install everywhere" — only where it would have shown anyway).
 *
 * Sorted by `id` for a stable chip/popover order regardless of either
 * response's own (unordered, object-key) iteration order.
 */
export function missingLspLanguages(
  setup: SetupInfo | undefined,
  lspStatus: LspStatusResponse | undefined,
  filePaths: readonly string[],
  dismissed: ReadonlySet<string>,
  keepActive: ReadonlySet<string> = NO_KEPT_ACTIVE_LANGUAGES,
): LspSetupNoticeLanguage[] {
  if (!setup || !lspStatus) return [];
  const result: LspSetupNoticeLanguage[] = [];
  for (const id of Object.keys(setup.languages).sort()) {
    if (dismissed.has(id)) continue;
    const setupStatus = setup.languages[id];
    const stateQualifies = setupStatus.state === 'missing' || setupStatus.state === 'too_old';
    if (!stateQualifies && !keepActive.has(id)) continue;
    const status = lspStatus.languages[id];
    if (!status?.enabled) continue;
    const hasFile = filePaths.some((path) => status.extensions.some((ext) => path.endsWith(`.${ext}`)));
    if (!hasFile) continue;
    result.push({
      id,
      // `stateQualifies` is `false` only for a `keepActive` entry whose
      // real state has already moved on (past `missing`/`too_old`) — see
      // `LspSetupNoticeLanguage.state`'s own doc on `'ok'`.
      state: stateQualifies ? (setupStatus.state as 'missing' | 'too_old') : 'ok',
      name: setupStatus.name,
      server: setupStatus.server,
      version: setupStatus.version,
      installCommand: setupStatus.install_command,
      installSupported: setupStatus.install_supported,
      missingReason: stateQualifies && setupStatus.state === 'missing' ? setupStatus.missing_reason : null,
    });
  }
  return result;
}

/** The header bar's chip text — always exactly one chip regardless of how
 * many languages are missing (`components/DiffView/DiffView.tsx` renders
 * one `Notice` per `headerNotices()` entry; this is what makes the `'lsp'`
 * entry's own `text` collapse N languages into one line). */
export function lspNoticeChipText(languages: readonly LspSetupNoticeLanguage[], t: T): string {
  if (languages.length >= 2) return t('lsp.setup.chipMany', { n: languages.length });
  const lang = languages[0];
  if (!lang) return '';
  if (lang.missingReason === 'dotnet_runtime') return t('lsp.setup.chipDotnet', { name: lang.name });
  return lang.state === 'missing' ? t('lsp.setup.chipMissing', { server: lang.server }) : t('lsp.setup.chipTooOld', { name: lang.name });
}

/** The popover's own heading line — one language names it directly ("gopls
 * is not installed" / "TypeScript 7 or later is required"); two or more
 * fall back to a count, same as {@link lspNoticeChipText}'s own N+ case. */
export function lspNoticeHeading(languages: readonly LspSetupNoticeLanguage[], t: T): string {
  if (languages.length >= 2) return t('lsp.setup.headingMany', { n: languages.length });
  const lang = languages[0];
  if (!lang) return '';
  if (lang.missingReason === 'dotnet_runtime') return t('lsp.setup.headingDotnet');
  return lang.state === 'missing' ? t('lsp.setup.headingMissing', { server: lang.server }) : t('lsp.setup.headingTooOld', { name: lang.name });
}

/** The language as the "… files" sentences name it: clangd's entry covers C
 * and C++ (`C/C++` as a name, "C and C++" in running text — Issue #336,
 * docs/design.md §8 "C" → "文言"). */
function filesPhrase(lang: LspSetupNoticeLanguage, t: T): string {
  return lang.id === 'cpp' ? t('lsp.setup.cppFiles') : lang.name;
}

/** The one-sentence explanation shown under a SINGLE language's heading
 * (the popover shows this instead of {@link lspLanguageStatusLine} only
 * when there's exactly one language to talk about — see
 * `LspSetupNotice.tsx`). */
export function lspLanguageDescription(lang: LspSetupNoticeLanguage, t: T): string {
  // Issue #246 stage 3: a server that ships with its language's toolchain
  // (sourcekit-lsp) says so — there's no separate package to install.
  if (TOOLCHAIN_SERVER_LANGUAGES.has(lang.id)) return toolchainServerDescription(lang.name, lang.server, t);
  if (lang.missingReason === 'dotnet_runtime') {
    // docs/design.md §8 "C#": the server is there, its runtime is not.
    return t('lsp.setup.descDotnet', { server: lang.server, files: filesPhrase(lang, t), target: installTargetName('dotnet', t) });
  }
  if (lang.state === 'missing') {
    return t('lsp.setup.descMissing', { files: filesPhrase(lang, t), server: lang.server });
  }
  return lang.version
    ? t('lsp.setup.descTooOld', { server: lang.server, version: lang.version, files: filesPhrase(lang, t), name: lang.name })
    : t('lsp.setup.descNotFound', { files: filesPhrase(lang, t), name: lang.name });
}

/** The install row's muted description in the footer's "⚠ N" list
 * (2026-09-29, docs/design.md §7 "一覧の行の操作") — the same words its
 * popover's body opens with: one language gets
 * {@link lspLanguageDescription}'s sentence, two or more get each
 * language's {@link lspLanguageStatusLine}, one per line. A language whose
 * install already succeeded (`'ok'`, still shown through its fade-out) has
 * nothing left to explain and is left out; `''` when nothing is left. */
export function lspSetupRowDescription(languages: readonly LspSetupNoticeLanguage[], t: T): string {
  const pending = languages.filter((lang) => lang.state !== 'ok');
  if (pending.length === 0) return '';
  if (languages.length === 1) return lspLanguageDescription(pending[0], t);
  return pending.map((lang) => lspLanguageStatusLine(lang, t)).join('\n');
}

/** The muted status line shown under EACH language's own heading when
 * two or more languages are missing at once (single-language popovers use
 * {@link lspLanguageDescription}'s fuller sentence instead — there's room
 * for it, and only one language to explain). */
export function lspLanguageStatusLine(lang: LspSetupNoticeLanguage, t: T): string {
  if (lang.missingReason === 'dotnet_runtime') return t('lsp.setup.statusDotnet', { server: lang.server });
  if (lang.state === 'missing') return t('lsp.setup.chipMissing', { server: lang.server });
  return lang.version
    ? t('lsp.setup.statusTooOldVersion', { server: lang.server, version: lang.version })
    : t('lsp.setup.chipTooOld', { name: lang.name });
}

/** The line a finished Check again leaves next to a language that is still
 * not usable (Issue #274, docs/design.md §8 "Check again の表示"): "Still
 * not found." for `missing`, the found version (or "too old" alone) for
 * `too_old` — "not found" would be wrong there. Built from the language's
 * state AT RENDER time, not when the button was pressed: the re-check can
 * turn a missing language into a too_old one. `null` for `ok` (its section
 * is gone or showing the install result). */
export function lspRecheckResultLine(lang: LspSetupNoticeLanguage, t: T): string | null {
  // The server IS found; what is missing is the runtime (docs/design.md §8 "C#").
  if (lang.missingReason === 'dotnet_runtime') return t('lsp.setup.recheckDotnet');
  if (lang.state === 'missing') return t('lsp.setup.recheckMissing');
  if (lang.state === 'too_old') {
    return lang.version
      ? t('lsp.setup.recheckTooOldVersion', { server: lang.server, version: lang.version })
      : t('lsp.setup.recheckTooOld');
  }
  return null;
}

/** Where to read how to install each install tool (Issue #1656): the Setup row's `How to install` link. */
const INSTALL_TOOL_PAGES: Readonly<Record<string, string>> = {
  go: 'https://go.dev/doc/install',
  npm: 'https://nodejs.org/en/download',
  rustup: 'https://rustup.rs',
  cargo: 'https://rustup.rs',
  dotnet: DOTNET_DOWNLOAD_URL,
  uv: 'https://docs.astral.sh/uv/getting-started/installation/',
};

/** The tools whose notice wording also spells the page's URL out (plain text, like every URL there, §18). */
const NOTICE_NAMES_URL: ReadonlySet<string> = new Set(['dotnet', 'uv', 'cargo']);

/** What installing `toolName` itself (`go`/`npm`/`rustup`/`dotnet`/`uv`/`cargo`) actually gets a
 * reader (Issue #1656: the Setup row's wording and link too), without any URL: `go` ships as part of "Go",
 * `npm` as part of "Node.js", and `rustup` IS the thing to install, so it is named directly.
 * `url` is the page that says how, `null` for anything `LspLanguage::install_tool` might add later:
 * its name is then `toolName` itself rather than a guess. */
export function installTarget(toolName: string, t: T): { name: string; url: string | null } {
  const url = INSTALL_TOOL_PAGES[toolName] ?? null;
  switch (toolName) {
    case 'go':
      return { name: 'Go', url };
    case 'npm':
      return { name: 'Node.js', url };
    case 'rustup':
      return { name: 'rustup', url };
    // Issue #335: Roslyn needs the SDK (restore and project loading), not just a runtime.
    case 'dotnet':
      return { name: t('lsp.setup.targetDotnet'), url };
    // Issue #333: ty is installed with `uv tool install`; uv is a single binary and needs no Python.
    case 'uv':
      return { name: t('lsp.setup.targetUv'), url };
    // Issue #423: perl-lsp is built with `cargo install`; cargo comes with Rust, installed through rustup.
    case 'cargo':
      return { name: t('lsp.setup.targetCargo'), url };
    default:
      return { name: toolName, url };
  }
}

/** {@link installTarget}'s name, with the page's URL after it for the tools whose notice wording spells it out. */
export function installTargetName(toolName: string, t: T): string {
  const { name, url } = installTarget(toolName, t);
  return url !== null && NOTICE_NAMES_URL.has(toolName) ? `${name}${t('lsp.setup.targetUrl', { url })}` : name;
}

/** The tool an `install_command` runs: its first word (`go`, `npm`, `uv tool install ty@latest` -> `uv`). */
export function installCommandTool(installCommand: string): string {
  return installCommand.split(' ')[0] ?? installCommand;
}

/** The description shown (for one language, or in place of the status line under each heading with two or more) when `install-plan` has resolved
 * and confirmed there's no tool (`go`/`npm`) to run the install with —
 * replaces `lspLanguageDescription`'s stage 1 wording with one naming the
 * missing TOOL, not the language server itself (docs/design.md §8 stage
 * 2). `undefined` (falls back to `lspLanguageDescription`) while the plan
 * hasn't resolved yet, or once it has and a tool WAS found (that case just
 * shows `[Install…]` instead of `[Check again]`, same description as
 * before) — OR (review fix m3, Issue #245) when `lang.installSupported` is
 * `false`: a language with no automated install story at all (Kotlin) must
 * never show this "couldn't find `<tool>` on PATH" wording, which used to
 * be guessed from `lang.installCommand.split(' ')[0]` (`"brew"` for
 * Kotlin) regardless of whether `brew` itself was actually missing —
 * `installSupported` is checked FIRST, before `plan` is even looked at, so
 * this reads as the ordinary `lspLanguageDescription` immediately rather
 * than flashing the wrong guidance while `install-plan` is still loading.
 * Moved here from `components/DiffView/LspSetupNotice.tsx` (review fix m3)
 * so it's plain, unit-testable data, same convention every other function
 * in this file already follows. */
export function noToolDescription(
  lang: LspSetupNoticeLanguage,
  plan: { tool: { name: string } | null } | undefined,
  t: T,
): string | undefined {
  if (!canInstallFromNotice(lang)) return undefined;
  if (!plan || plan.tool !== null) return undefined;
  const toolName = installCommandTool(lang.installCommand);
  return t('lsp.setup.noTool', { tool: toolName, server: lang.server, target: installTargetName(toolName, t) });
}
