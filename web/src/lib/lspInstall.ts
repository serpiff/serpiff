// Pure state + the actual install action behind "Install…" (Issue #130
// stage 2, docs/design.md §8's "Language Server が無いときの提案") — split out
// from `components/DiffView/LspSetupNotice.tsx`/`components/Setup/SetupPanel.tsx`
// (both of which use this) same convention as `lib/lspSetupNotice.ts`.
//
// The install itself has to survive the popover/Setup row that started it
// being unmounted (docs/design.md §8: "実行中にポップオーバーを閉じても実行は
// 続き" — the reader can close the popover, the header-bar chip must still
// read "Installing …", and reopening must show the SAME in-flight/settled
// state) — `runLspInstall` below is a plain async function, not a
// component-scoped `useMutation`, and writes every state transition
// straight into `store.ts`'s module-level `useAppStore` (outside React's
// render tree entirely), so it keeps running — and keeps updating state —
// regardless of which component (if any) is mounted when it settles. It
// ALSO owns the success-state fade-out timer itself (review fix "b3") for
// the exact same reason: a component-level `useEffect` only runs while
// something is actually mounted to own it, which a closed popover/an
// unmounted Setup row isn't.

import type { QueryClient } from '@tanstack/react-query';

import { ApiError, INSTALL_HEADER, apiPost } from '../api/client';
import { isLspStatusKey, keys } from '../api/queries';
import type { LspInstallResult } from '../api/types';
import type { T } from '../i18n';
import { useAppStore } from '../store';

/**
 * One language's install UI state (`store.ts`'s `lspInstall` map, keyed by
 * `LspLanguage::id`) — absent (no entry) means "idle": no confirmation
 * pending, nothing running, no result to show (the ordinary stage 1
 * chip/row, or nothing at all once a result has faded out — see
 * `LSP_INSTALL_SUCCESS_FADE_MS`).
 */
export type LspInstallUiState = LspInstallPhase & {
  /** Present when the run is an UPDATE of an installed server (Issue #1033, docs/design.md §8 「入っている
   * 言語サーバーの更新」) rather than an install: the same states and the same step, with the update's own
   * command and wording. Taken when `Update…` is pressed and carried through every state, so the step does not
   * depend on `GET /api/lsp/updates` (the server drops the language from it once the update succeeds). */
  update?: LspUpdateFlow;
};

/** What an update run needs to word itself (`LspInstallUiState.update`). Not the server's `UpdateInfo`
 * (`LspUpdate` here: `update_command`, `current`): this carries the command as `command`. */
export interface LspUpdateFlow {
  /** `LspUpdate.update_command`: the fixed command the update runs. */
  command: string;
  /** The version the update goes to (`LspUpdate.latest`). */
  latest: string;
  /** `LspUpdate.note`: a key the confirm step words (`rust_toolchain`), or `null`. */
  note: string | null;
}

type LspInstallPhase =
  /** "Install…" was pressed: showing the yellow confirm step, not yet run. */
  | { status: 'confirm' }
  /** `POST /api/lsp/{lang}/install` is in flight — including a request
   * that's really just waiting on THIS SAME install still running
   * server-side after the reader reloaded the page or opened a second tab
   * (`routes::lsp_install::install`'s own doc): the server shares one
   * result across every concurrent request for a language, so there's
   * still only ever one `running` state to show. */
  | { status: 'running' }
  /** It finished with `ok: true`. Carries nothing of its own — the section
   * re-renders off `useSetup()`'s own fresh `version`/`state` once its
   * post-success `invalidateQueries` lands, same data every other `ok`
   * row already reads. */
  | { status: 'success' }
  /** It finished with `ok: false` (a non-zero exit, a timeout, or the tool
   * never started at all), OR the request itself couldn't tell us either
   * way (a network failure — `ApiError.status === 0`) — everything the
   * popover/row's failure view needs, straight off `LspInstallResult` for
   * the former; `exitCode: null`/`timedOut: false`/`outputTail: ''` with
   * `lostConnection: true` for the latter, worded where it is drawn. */
  | { status: 'error'; exitCode: number | null; outputTail: string; timedOut: boolean; lostConnection?: boolean };

/** How long a success state stays visible before the section (or, for a
 * single missing language, the whole chip) auto-dismisses — docs/design.md
 * §8: "数秒後にその節（1 言語ならチップごと）が消える". Plain, made-up
 * duration, same convention `LspSetupNotice.tsx`'s own `COPIED_FLASH_MS`
 * already uses for a similarly transient confirmation. Owned by
 * `runLspInstall` itself (review fix "b3") — see this module's own doc. */
export const LSP_INSTALL_SUCCESS_FADE_MS = 4000;

/**
 * Runs `POST /api/lsp/{lang}/install` for `langId`, writing every state
 * transition into `useAppStore`'s `lspInstall` map as it happens (see this
 * module's own doc for why that — not a component-scoped mutation — is
 * what makes the install survive the popover/row closing). On success,
 * also invalidates `setup` (so `useSetup()` picks up the fresh
 * version/state) and every session's cached `lsp/status` (the server
 * already retried this language's `Failed` entries — same two
 * invalidations `useRecheckLanguageServers` already does after a plain
 * "Check again", reused here so a successful install behaves exactly like
 * one), and schedules clearing the `success` state again after
 * `LSP_INSTALL_SUCCESS_FADE_MS` (review fix "b3" — done HERE, not in a
 * component's `useEffect`, so it fires even if nothing is watching).
 * Sends `INSTALL_HEADER` on the request (review fix "s7" — see that
 * constant's own doc).
 *
 * Never throws. The server shares one running install's result across
 * every concurrent request for the same language (`routes::lsp_install::
 * install`'s own doc), so this call simply awaits the real outcome even
 * when another request (a page reload, a second tab) started the actual
 * run — there's no separate "already running" response to special-case
 * here. Any thrown error is a genuine failure to get an answer at all —
 * most notably a network-level one (`ApiError.status === 0`, `apiPost`
 * itself rejecting before ever hearing back from the server) — and
 * becomes an `error` state; a network failure gets its own wording
 * (`lostConnection`) rather than `go`/`npm`'s literal exit status, since the
 * request may well have reached the server and kept running anyway.
 */
export function runLspInstall(qc: QueryClient, langId: string): Promise<void> {
  return runLspAction(qc, langId, undefined);
}

/**
 * Runs `POST /api/lsp/{lang}/update` (Issue #1033, docs/design.md §8 「入っている言語サーバーの更新」) for an
 * installed server, through the same states and the same store slot as {@link runLspInstall}, with `update`
 * carried in each state. The server stops that language's servers in every session on success and sends
 * `lsp_updates_updated`; the `lspUpdates` and `setup` caches are refetched here too (the SSE may not be up,
 * e.g. in the Setup screen before any session).
 */
export function runLspUpdate(qc: QueryClient, langId: string, update: LspUpdateFlow): Promise<void> {
  return runLspAction(qc, langId, update);
}

async function runLspAction(qc: QueryClient, langId: string, update: LspUpdateFlow | undefined): Promise<void> {
  const carried = update === undefined ? {} : { update };
  useAppStore.getState().setLspInstallState(langId, { status: 'running', ...carried });
  let result: LspInstallResult;
  try {
    result = await apiPost<LspInstallResult>(
      `/api/lsp/${langId}/${update === undefined ? 'install' : 'update'}`,
      undefined,
      INSTALL_HEADER,
    );
  } catch (e) {
    const networkFailure = e instanceof ApiError && e.status === 0;
    useAppStore.getState().setLspInstallState(langId, {
      ...carried,
      status: 'error',
      exitCode: null,
      outputTail: networkFailure ? '' : e instanceof Error ? e.message : String(e),
      timedOut: false,
      // A mark, not the sentence: it is worded when drawn, in the language of that moment.
      ...(networkFailure ? { lostConnection: true } : {}),
    });
    return;
  }
  if (result.ok) {
    useAppStore.getState().setLspInstallState(langId, { status: 'success', ...carried });
    void qc.invalidateQueries({ queryKey: ['setup'] });
    if (update !== undefined) void qc.invalidateQueries({ queryKey: keys.lspUpdates() });
    void qc.invalidateQueries({ predicate: (query) => isLspStatusKey(query.queryKey) });
    setTimeout(() => {
      // Only clears a STILL-success state — if the reader somehow started
      // ANOTHER install for this same language in the meantime (only
      // possible once this one's own success already cleared itself, so
      // in practice this guard is just defensive), this must not clobber
      // that newer state.
      if (useAppStore.getState().lspInstall[langId]?.status === 'success') {
        useAppStore.getState().setLspInstallState(langId, undefined);
      }
    }, LSP_INSTALL_SUCCESS_FADE_MS);
  } else {
    useAppStore.getState().setLspInstallState(langId, {
      ...carried,
      status: 'error',
      exitCode: result.exit_code,
      outputTail: result.output_tail,
      timedOut: result.timed_out,
    });
  }
}

/**
 * The heading/chip text override for a single missing language's own
 * `LspInstallUiState` (Issue #130 stage 2) — `LspSetupNotice.tsx`'s
 * popover heading and its chip text (`lspNoticeHeading`/`lspNoticeChipText`,
 * `lib/lspSetupNotice.ts`) both use this SAME override (review fix "n3" —
 * they used to be two separate, identically-shaped functions; the two
 * texts have never actually differed for any of these three states, unlike
 * every OTHER state those two base functions distinguish). `null` (fall
 * back to the base function) for `undefined`/`confirm` — the confirm step
 * keeps the ordinary heading/chip above its own yellow block.
 *
 * `success` needs its own override (review fix "b2"): without one, both
 * base functions fall back to their `too_old`-shaped wording for any
 * `state` other than `'missing'` — including the transient `'ok'`
 * `lib/lspSetupNotice.ts`'s `missingLspLanguages` produces (via its own
 * `keepActive` parameter) while a success is still fading out, which used
 * to surface as a nonsensical "Go 7+ required" right after a SUCCESSFUL Go
 * install (Go has no version floor at all).
 */
export function lspInstallStatusOverride(server: string, state: LspInstallUiState | undefined, t: T): string | null {
  const update = state?.update !== undefined;
  switch (state?.status) {
    case 'running':
      return t(update ? 'lsp.update.running' : 'lsp.install.running', { server });
    case 'success':
      return t(update ? 'lsp.update.updated' : 'lsp.install.installed', { server });
    case 'error':
      return t(update ? 'lsp.update.couldNotUpdate' : 'lsp.install.couldNotInstall', { server });
    default:
      return null;
  }
}

/** The one-line failure summary `components/LspInstall/LspInstallStep.tsx`
 * shows above the output tail — `command`'s own first word (the program
 * actually run, `"go"`/`"npm"`, never the language SERVER's name, which
 * isn't what exited) followed by why. `timedOut` wins over `exitCode` (an
 * install that's still running when the timeout fires never gets a real
 * exit code anyway — `routes::lsp_install::install`'s own contract). */
export function lspInstallFailureLine(command: string, exitCode: number | null, timedOut: boolean, t: T): string {
  const program = command.split(' ')[0] ?? command;
  if (timedOut) return t('lsp.install.timedOut', { program });
  if (exitCode !== null) return t('lsp.install.exited', { program, code: exitCode });
  return t('lsp.install.couldNotStart', { program });
}

/** `config.toml`'s `command` when it is an absolute path (starts with `/`), else `null`: what an update's
 * confirm step shows (Issue #1033). */
export function configuredAbsoluteCommand(command: string | null | undefined): string | null {
  return command != null && command.startsWith('/') ? command : null;
}

/** The confirm step's extra line for an update's `note` key (`LspUpdate.note`), worded here (docs/design.md
 * §44). `null` for no note, and for a key this web does not know (a newer server): nothing is shown rather
 * than the raw key. */
export function lspUpdateNoteText(note: string | null | undefined, t: T): string | null {
  switch (note) {
    case 'rust_toolchain':
      return t('lsp.update.note.rustToolchain');
    default:
      return null;
  }
}
