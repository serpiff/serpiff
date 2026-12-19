// Pure logic behind the footer's "a newer language server is available" rows (Issue #1033,
// docs/design.md §8 「入っている言語サーバーの更新」 → 画面): which languages get a row. Split from the
// component (`components/DiffView/LspUpdateNotice.tsx`) like `lspSetupNotice.ts`, so the judgment is plain data.

import type { LspStatusResponse, LspUpdates, SetupInfo } from '../api/types';
import type { T } from '../i18n';
import type { Notice } from './headerNotices';
import { configuredAbsoluteCommand, lspInstallStatusOverride } from './lspInstall';
import type { LspInstallUiState, LspUpdateFlow } from './lspInstall';

/** One language that gets an update row. */
export interface LspUpdateNoticeLanguage {
  id: string;
  /** `LspSetupLanguageStatus.name`: `"Go"`. */
  name: string;
  /** `LspSetupLanguageStatus.server`: `"gopls"`. */
  server: string;
  /** The installed version, as `GET /api/lsp/updates` read it; `null` once the language left that answer (a finished update). */
  current: string | null;
  /** The newer version; from the update flow when the answer no longer has the language. */
  latest: string;
  /** `config.toml`'s `command` when it is an absolute path, else `null` (shown in the confirm step). */
  configuredCommand: string | null;
  /** What `Update…` starts: the fixed command, the version it goes to and the note's key. */
  update: LspUpdateFlow;
}

/**
 * The languages that get a `'lspUpdate'` row: a newer version in `updates` for a language that is enabled
 * (globally and on its own) and has a changed file in this diff (the same narrowing as the missing-server
 * rows), minus the ones the reader put off with `Later` for exactly that version (`later`: language id ->
 * version; a still newer version shows again). `active` are the languages with an update flow in the store
 * (`lspInstall[id].update`): they stay through confirm / running / success / error even after the server
 * dropped them from `updates` on success, and `Later` does not hide a flow that is under way.
 * Sorted by id (`updates.languages` is a map).
 */
export function lspUpdateNoticeLanguages(
  updates: LspUpdates | undefined,
  setup: SetupInfo | undefined,
  lspStatus: LspStatusResponse | undefined,
  filePaths: readonly string[],
  later: Readonly<Record<string, string>>,
  active: Readonly<Record<string, LspUpdateFlow>>,
  /** Languages whose update is running (`runningUpdateIds`): their row stays whatever setup reads meanwhile. */
  updating: ReadonlySet<string> = NO_IDS,
): LspUpdateNoticeLanguage[] {
  if (!setup || !lspStatus) return [];
  const ids = new Set([...Object.keys(updates?.languages ?? {}), ...Object.keys(active)]);
  const result: LspUpdateNoticeLanguage[] = [];
  for (const id of [...ids].sort()) {
    const setupStatus = setup.languages[id];
    const status = lspStatus.languages[id];
    // Installed and working, like the Setup row: a language that went missing (or too old) is the install
    // row's, whatever an update's leftover state says.
    // A run that is going keeps its row even if setup reads the server as missing for a moment (the binary
    // is being replaced).
    if (!setupStatus || (setupStatus.state !== 'ok' && !updating.has(id)) || !status?.enabled) continue;
    const hasFile = filePaths.some((path) => status.extensions.some((ext) => path.endsWith(`.${ext}`)));
    if (!hasFile) continue;
    const flow = active[id];
    const found = updates?.languages[id];
    if (flow === undefined && found === undefined) continue;
    if (flow === undefined && found !== undefined && later[id] === found.latest) continue;
    const update: LspUpdateFlow =
      flow ?? { command: found!.update_command, latest: found!.latest, note: found!.note ?? null };
    result.push({
      id,
      name: setupStatus.name,
      server: setupStatus.server,
      current: found?.current ?? null,
      latest: update.latest,
      configuredCommand: configuredAbsoluteCommand(setupStatus.command),
      update,
    });
  }
  return result;
}

const NO_IDS: ReadonlySet<string> = new Set();

/** The languages whose UPDATE is running now: their row is kept ({@link lspUpdateNoticeLanguages}) and no
 * "not installed" row is made for them (they are passed to `missingLspLanguages` as excluded). */
export function runningUpdateIds(lspInstall: Readonly<Record<string, LspInstallUiState | undefined>>): Set<string> {
  return new Set(
    Object.entries(lspInstall)
      .filter(([, state]) => state?.update !== undefined && state.status === 'running')
      .map(([id]) => id),
  );
}

/** The languages with an install flow in the store that is NOT an update: what `missingLspLanguages` takes as
 * `keepActive`. An update flow (Issue #1033) is left out, so an update under way never makes a "not
 * installed" row appear for a language that is installed. */
export function activeInstallIds(lspInstall: Readonly<Record<string, LspInstallUiState | undefined>>): Set<string> {
  return new Set(
    Object.entries(lspInstall)
      .filter(([, state]) => state !== undefined && state.update === undefined)
      .map(([id]) => id),
  );
}

/** The update flows in the store, by language id: what `lspUpdateNoticeLanguages` takes as `active`. */
export function activeUpdates(lspInstall: Readonly<Record<string, LspInstallUiState | undefined>>): Record<string, LspUpdateFlow> {
  const out: Record<string, LspUpdateFlow> = {};
  for (const [id, state] of Object.entries(lspInstall)) if (state?.update !== undefined) out[id] = state.update;
  return out;
}

/**
 * Words the `'lspUpdate'` notices by their language's update flow: a running / finished / failed update
 * replaces the text (`Updating gopls`, `gopls updated`, `Couldn't update gopls`), and a failure turns the
 * row `danger`. A flow that is not an update (an install of the same language, its success fading out) does
 * not touch the row. Every other notice is returned as it is.
 */
export function applyLspUpdateOverrides(
  notices: readonly Notice[],
  languages: readonly LspUpdateNoticeLanguage[],
  lspInstall: Readonly<Record<string, LspInstallUiState | undefined>>,
  t: T,
): Notice[] {
  return notices.map((n): Notice => {
    if (n.key !== 'lspUpdate') return n;
    const language = languages.find((l) => l.id === n.lang);
    const state = lspInstall[n.lang];
    const override = language && state?.update !== undefined ? lspInstallStatusOverride(language.server, state, t) : null;
    return override === null ? n : { ...n, text: override, tone: state?.status === 'error' ? 'danger' : n.tone };
  });
}
