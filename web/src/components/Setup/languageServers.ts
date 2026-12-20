// Pure logic behind `LanguageServerList` (docs/design.md §22 「初回起動の案内」 ④; the Setup dialog's
// "Language servers" section uses the same list): which rows, in which order, in which of the two columns,
// and the words the rows use.

import type { T } from '../../i18n';
import type { LspMissingReason, LspSetupLanguageStatus, SetupInfo } from '../../api/types';

export interface LanguageServerRow {
  /** `LspLanguage::id`, the key of `SetupInfo.languages`. */
  id: string;
  /** The language: `"Go"`, `"C/C++"`. */
  name: string;
  /** The server's own name: `"gopls"`. */
  server: string;
  /** `config.toml`'s `command` (`LspSetupLanguageStatus.command`). */
  command: string;
  state: LspSetupLanguageStatus['state'];
  version: string | null;
  /** Why a `missing` row is missing (docs/design.md §8 "C#"): `dotnet_runtime` shows the .NET guidance in place of Install…. */
  missingReason: LspMissingReason | null;
  installCommand: string;
  /** `LspLanguage::install_tool` exists: serpiff can run the install (`Install…`). */
  installSupported: boolean;
  /** Kotlin: the probe answers but this build already failed to start because it has expired (Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ"). */
  expired: boolean;
  /** Which config switch turned a `disabled` language off (docs/design.md §18): the global `[lsp]` one, else the language's own. */
  disabledBy: string;
}

/** One row per language the server reports, by language name (code point order, so it does not depend on the locale). */
export function languageServerRows(info: SetupInfo): LanguageServerRow[] {
  return Object.entries(info.languages)
    .map(([id, s]) => ({
      id,
      name: s.name,
      server: s.server,
      command: s.command,
      state: s.state,
      version: s.version,
      missingReason: s.missing_reason,
      installCommand: s.install_command,
      installSupported: s.install_supported,
      expired: s.expired,
      disabledBy: info.lsp_enabled ? `[lsp.servers.${id}] enabled = false in config.toml` : '[lsp] enabled = false in config.toml',
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
}

/**
 * Every language server is `ok` (the first-run guide leaves ④ out then: nothing to install).
 * An empty map is not "all OK" - no answer about the languages yet is not a reason to skip the screen.
 */
export function allLanguageServersOk(info: SetupInfo): boolean {
  const states = Object.values(info.languages);
  return states.length > 0 && states.every((l) => l.state === 'ok');
}

/** The first half (rounded up) and the rest: the two columns, read down the left one and then down the right one. */
export function splitInTwoColumns<T>(rows: readonly T[]): [T[], T[]] {
  const half = Math.ceil(rows.length / 2);
  return [rows.slice(0, half), rows.slice(half)];
}

/**
 * The words `LanguageServerList` draws, in the UI language (the dictionary's `setup.lsp.*`,
 * docs/design.md §44).
 */
export interface LanguageServerLabels {
  /** Screen-reader text beside ✓. */
  installed: string;
  disabled: string;
  /** A server below the version floor, with its version when the probe got one (it did not on Windows when the npm shim could not be resolved). */
  outdated: (version: string | null) => string;
  /** A build that has expired (Kotlin, Issue #1639), with its version when the probe got one. */
  expired: (version: string | null) => string;
  /** The button that starts the install flow, and the one that tries it again after a failure. */
  install: string;
  retry: string;
  /** Its accessible name. */
  installAria: (server: string) => string;
  /** A newer version of an installed server (Issue #1033, docs/design.md §8 「入っている言語サーバーの更新」): `→ v0.24.0 available`, the button that starts the update, and its accessible name. */
  updateAvailable: (version: string) => string;
  update: string;
  updateAria: (server: string) => string;
  /** The link to an install page (`install_command` is a URL), and its accessible name. */
  howTo: string;
  /** The link on an expired build's row (Kotlin, Issue #1639), and its accessible name. */
  downloadNewBuild: string;
  downloadNewBuildAria: (server: string) => string;
  howToAria: (server: string) => string;
  /** C# `missing` with `dotnet_runtime` (docs/design.md §8 "C#"): the state beside the link, the link's accessible name (the SDK, not the server), and the line under the row. */
  dotnetNeeded: string;
  dotnetHowToAria: string;
  dotnetHint: (server: string) => string;
  /** `install_command` to run by oneself, around the command. */
  commandBefore: string;
  commandAfter: string;
  /** `<tool>` not on PATH (Issue #1656): between the tool's name and `install_command`; `{target}` is what to install. */
  noToolMid: (target: string) => string;
  /** Appended to the command of a language that needs Node.js to install (`npm`) when the install plan could not be fetched (with the plan's answer, `noToolMid` already names Node.js). */
  nodeRequired: string;
  /** TypeScript `too_old` with no version (the shim was not resolved): around `[lsp.servers.typescript].command`. */
  shimHintBefore: string;
  shimHintAfter: string;
}

export function languageServerLabels(t: T): LanguageServerLabels {
  return {
    installed: t('setup.lsp.installed'),
    disabled: t('setup.lsp.disabled'),
    outdated: (version) => (version === null ? t('setup.lsp.outdated') : t('setup.lsp.outdatedVersion', { version })),
    expired: (version) => (version === null ? t('setup.lsp.expired') : t('setup.lsp.expiredVersion', { version })),
    install: t('setup.lsp.install'),
    retry: t('setup.lsp.retry'),
    installAria: (server) => t('setup.lsp.installAria', { server }),
    updateAvailable: (version) => t('setup.lsp.updateAvailable', { version }),
    update: t('setup.lsp.update'),
    updateAria: (server) => t('setup.lsp.updateAria', { server }),
    howTo: t('setup.lsp.howTo'),
    downloadNewBuild: t('setup.lsp.downloadNewBuild'),
    downloadNewBuildAria: (server) => t('setup.lsp.downloadNewBuildAria', { server }),
    howToAria: (server) => t('setup.lsp.howToAria', { server }),
    dotnetNeeded: t('setup.lsp.dotnetNeeded'),
    dotnetHowToAria: t('setup.lsp.dotnetHowToAria'),
    dotnetHint: (server) => t('setup.lsp.dotnetHint', { server }),
    commandBefore: t('setup.lsp.commandBefore'),
    commandAfter: t('setup.lsp.commandAfter'),
    noToolMid: (target) => t('setup.lsp.noToolMid', { target }),
    nodeRequired: t('setup.lsp.nodeRequired'),
    shimHintBefore: t('setup.lsp.shimHintBefore'),
    shimHintAfter: t('setup.lsp.shimHintAfter'),
  };
}
