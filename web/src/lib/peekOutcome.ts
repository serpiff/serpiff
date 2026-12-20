// What a Ctrl/Cmd+click's `lsp/definition` answer (or failure) means for the click, in one pure
// function shared by the diff (`SplitDiff`), a peek card (`PeekPanel`) and the full-file pane
// (`useFullFileLsp`) — docs/design.md §8 「出ない理由を見せる」 (Issue #281), "ピーク". The three
// callers keep what differs (what opening a target does for them) and share the rest: the wait
// while the server is not ready, the toast for each reason, and "the target is already on screen:
// flash its line instead of a toast".

import { ApiError } from '../api/client';
import type { DeclRef, LspDefinitionResponse } from '../api/types';
import { resolveDefinitionCandidates } from './definitionCandidates';
import { failureMessage, failureText } from './failureText';
import type { T } from '../i18n';
import { errorReason, startingReasonText } from './lspUnavailableText';
import { langDisplayName } from './langDisplayName';
import { modKeyName } from './platform';
import { errorPreparing, isLspNotReadyError } from './lspStartingText';
import type { Preparing } from './lspStartingText';
import type { ToastTone } from './toasts';

/** Which question a click asked: `lsp/definition` (Ctrl/Cmd+click) or `lsp/implementation`
 * (Ctrl/Cmd+Option+click, docs/design.md §10 「実装へのピークとジャンプ」). A Cmd+click asks `definition`
 * and, on an interface call, `implementation` as well (§10 「interface 越しの呼び出しでは Cmd+クリックで実装を開く」). Only the wording of
 * "found nothing" / "failed" / "outside the repository" differs. */
export type LspTargetKind = 'definition' | 'implementation';

/** The toast when every target is outside the repository (nothing to peek). */
export function outsideRepoToast(kind: LspTargetKind, t: T): string {
  return t(kind === 'implementation' ? 'diff.peek.outsideRepoImpl' : 'diff.peek.outsideRepo');
}

/** A toast to push. */
export interface PeekToast {
  text: string;
  tone: ToastTone;
}

/** What the caller does after one look at the pending click's query. */
export type DefinitionStep =
  /** Nothing yet (still in flight, or settled to neither an error nor data): leave it pending. */
  | { kind: 'idle' }
  /** The server is not ready: keep the click pending and ask again; `toast` is the one-time
   * "the peek opens when it's ready" (set on the first not-ready answer only). */
  | { kind: 'wait'; toast: PeekToast | null; preparing: Preparing }
  /** Settled with nothing to open: clear the click, with `toast` if any. */
  | { kind: 'drop'; toast: PeekToast | null }
  /** The target is already on screen: clear the click and flash `line` (no toast). */
  | { kind: 'flash'; line: number }
  /** A target to act on (open / jump / outside): the caller's own intent switch, then clear. */
  | { kind: 'target'; target: DeclRef }
  /** Two or more distinct definitions are left: the caller opens a `DefinitionPicker` over
   * `candidates` (docs/design.md §10 「定義が複数あるとき」) and clears the click. */
  | { kind: 'many'; candidates: DeclRef[] };

/** The toast when a click finds the server not ready. */
export function pendingStartToast(language: string, preparing: Preparing, t: T): PeekToast {
  return { text: t('diff.peek.opensWhenReady', { reason: startingReasonText(language, preparing, t) }), tone: 'info' };
}

/** The toast when a pending click gave up waiting (`PENDING_PREPARING_TIMEOUT_MS`). */
export function pendingGaveUpToast(language: string, t: T, preparing: Preparing = false): PeekToast {
  if (preparing === 'setup') return { text: t('diff.peek.setupStillRunning', { key: modKeyName }), tone: 'info' };
  return { text: t('diff.peek.serverStillStarting', { name: langDisplayName(language), key: modKeyName }), tone: 'info' };
}

/** The toast for a failed `lsp/definition` that is not "not ready": the reason when the server
 * gave one (a failed / untrusted server, an unserved Swift package, a server error);
 * else `Failed to resolve definition: <message>` (a 422 `Rejected`, a 504, anything else). */
export function definitionErrorToast(err: unknown, language: string, t: T, kind: LspTargetKind): PeekToast {
  const reason = err instanceof ApiError && err.status !== 504 ? errorReason(err, language, t) : null;
  if (reason) return { text: reason.text, tone: 'info' };
  const impl = kind === 'implementation';
  return {
    text: failureText(t, failureMessage(err), impl ? 'diff.peek.resolveFailedImpl' : 'diff.peek.resolveFailed', impl ? 'diff.peek.resolveFailedImplPlain' : 'diff.peek.resolveFailedPlain'),
    tone: 'danger',
  };
}

/** The note when the click landed on the declaration's own name (nothing else to show). */
export function clickSiteToast(kind: LspTargetKind, t: T): PeekToast {
  return { text: t(kind === 'implementation' ? 'diff.peek.thisIsImplementation' : 'diff.peek.thisIsDefinition'), tone: 'info' };
}

/** Whether `target` is the clicked word: same path and line, `resolved_char` in [start, end).
 * `start`/`end` are Unicode scalar indexes, the server's unit (`IdentAt.charStart`/`charEnd`). */
export function isClickedWord(target: DeclRef, click: { path: string; line: number; start: number; end: number }): boolean {
  const c = target.resolved_char;
  return target.path === click.path && target.resolved_line === click.line && c >= click.start && c < click.end;
}

export function definitionStep(input: {
  /** What the click asked: picks the wording of the toasts. */
  kind: LspTargetKind;
  /** The language of the clicked file (`lsp/status`'s `languages` key). */
  language: string;
  /** The query's error, `null` / `undefined` when it has none. */
  error: unknown;
  data: LspDefinitionResponse | undefined;
  /** Whether this click is still the newest one (`isLatestDefinitionClick`). */
  latest: boolean;
  /** Whether the click has waited past `PENDING_PREPARING_TIMEOUT_MS`. */
  expired: boolean;
  /** Whether an earlier answer to this click already said "not ready" (`false` if not; else what it
   * waited for: the caller keeps the `wait` step's `preparing`, so a late give-up names the same wait). */
  sawNotReady: Preparing;
  /** Whether the target is already on screen where the click is (the caller's own rule). */
  visible: (target: DeclRef) => boolean;
  /** Whether the target is the clicked word itself (the declaration's own name: same file and
   * line, `resolved_char` inside the word). Such a click gets a note, not a flash of the line. */
  isClickSite: (target: DeclRef) => boolean;
  t: T;
}): DefinitionStep {
  const kind = input.kind;
  const failed = input.error !== null && input.error !== undefined;
  if (failed && isLspNotReadyError(input.error)) {
    // Superseded by a newer click: dropped without a word.
    if (!input.latest) return { kind: 'drop', toast: null };
    if (input.expired) return { kind: 'drop', toast: pendingGaveUpToast(input.language, input.t, errorPreparing(input.error)) };
    const preparing = errorPreparing(input.error);
    return { kind: 'wait', toast: input.sawNotReady ? null : pendingStartToast(input.language, preparing, input.t), preparing };
  }
  // A superseded click is dropped without a word.
  if (!input.latest) return { kind: 'drop', toast: null };
  // A `remote_forbidden` (an external connection's route the listener does not serve, docs/design.md §91): nothing to say, no toast on top.
  if (failed && input.error instanceof ApiError && input.error.code === 'remote_forbidden') return { kind: 'drop', toast: null };
  // An answer (or another error) that arrives after the click has waited past the timeout: it
  // already said "the peek opens when it's ready", so it gives up out loud rather than going quiet
  // — unless it is a failure with a reason of its own (failed / untrusted / not served /
  // server error), which is said as it would have been in time.
  if (input.sawNotReady && input.expired) {
    const hasReason = failed && input.error instanceof ApiError && input.error.status !== 504 && errorReason(input.error, input.language, input.t) !== null;
    return { kind: 'drop', toast: hasReason ? definitionErrorToast(input.error, input.language, input.t, kind) : pendingGaveUpToast(input.language, input.t, input.sawNotReady === 'setup' ? 'setup' : false) };
  }
  if (failed) return { kind: 'drop', toast: definitionErrorToast(input.error, input.language, input.t, kind) };
  if (!input.data) return { kind: 'idle' };
  // docs/design.md §10 「定義が複数あるとき」: narrow the targets (`lib/definitionCandidates.ts`).
  const outcome = resolveDefinitionCandidates(input.data.targets, input.visible, kind !== 'implementation');
  switch (outcome.kind) {
    case 'not-found':
      return { kind: 'drop', toast: { text: input.t(kind === 'implementation' ? 'diff.peek.noImplementation' : 'diff.peek.noDefinition'), tone: 'info' } };
    case 'none': {
      // Every target is already on screen: flash the first one's line.
      const seen = input.data.targets.find(input.visible);
      if (seen && input.isClickSite(seen)) return { kind: 'drop', toast: clickSiteToast(kind, input.t) };
      return seen ? { kind: 'flash', line: seen.resolved_line } : { kind: 'drop', toast: null };
    }
    case 'outside': {
      // Only targets outside the repository are left. If (1) dropped one as already on screen,
      // nothing is left to open and the reader is looking at it: flash it (as for `none`).
      const seen = input.data.targets.find(input.visible);
      if (seen && input.isClickSite(seen)) return { kind: 'drop', toast: clickSiteToast(kind, input.t) };
      if (seen) return { kind: 'flash', line: seen.resolved_line };
      // Nothing visible, all outside: the caller's own "outside" handling (the toast).
      return { kind: 'target', target: input.data.targets[0] };
    }
    case 'one':
      return { kind: 'target', target: outcome.target };
    case 'many':
      return { kind: 'many', candidates: outcome.candidates };
  }
}
