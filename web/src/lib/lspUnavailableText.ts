// Why hover, peek and Calls are not available (docs/design.md §8 「出ない理由を見せる」, Issue #281):
// one pure function from what `lsp/status` says about a language, or from a failed `lsp/*` request
// (`ApiError`), to the one line shown — a hover tooltip, a peek toast, a Calls status line. The
// wording is the design's table, word for word.

import { ApiError } from '../api/client';
import type { LspLanguageStatus, LspStatusResponse } from '../api/types';
import type { T } from '../i18n';
import { langDisplayName } from './langDisplayName';
import { errorPreparing, isLspNotReadyError } from './lspStartingText';
import type { Preparing } from './lspStartingText';

/** A reason to show. `busy`: the situation is expected to pass by itself (a server coming up), so
 * the line wears a spinning mark and the caller keeps asking. `title`: the longer detail for a
 * tooltip (`reason` of the server's error), `undefined` when there is none. */
export interface UnavailableReason {
  text: string;
  busy: boolean;
  title?: string;
}

/** The text of the table's "starting" row (`Preparing worktree…` while a commit's worktree is
 * being checked out, `Running setup script…` while the repository's setup script runs, §39). */
export function startingReasonText(language: string, preparing: Preparing, t: T): string {
  if (preparing === 'setup') return t('lsp.starting.setup');
  return preparing ? t('lsp.starting.worktree') : t('lsp.reason.starting', { name: langDisplayName(language) });
}

export function untrustedReasonText(language: string, t: T): string {
  return t('lsp.trust.heading', { names: langDisplayName(language) });
}

export function disabledReasonText(language: string, t: T): string {
  return t('lsp.reason.disabled', { name: langDisplayName(language) });
}

export function failedReasonText(language: string, t: T): string {
  return t('lsp.reason.failed', { name: langDisplayName(language) });
}

/** `Not in the Swift package the language server opened (<reason>)`: `reason` is the adopted
 * package's directory relative to the worktree (`.` for its root). */
export function notServedReasonText(reason: string | undefined, t: T): string {
  return t('lsp.reason.notServed', { reason: reason ?? '.' });
}

/** The Head scope of a session with no worktree and no assignment running (docs/design.md §42): a
 * 503 `state: "unassigned"` / `lsp/status`'s `worktree_unassigned`. Not busy: opening the session
 * (or `Prepare worktree`) starts the assignment, and the `session_updated` that ends it reads the
 * requests again, so nothing here asks again by itself. */
export function noWorktreeReasonText(t: T): string {
  return t('lsp.reason.noWorktree');
}

/**
 * The reason `lsp/status` alone gives for `language` (a key of `status.languages`): LSP off
 * globally or for that language, `untrusted`, `failed`, `starting`. `null` for `ready` / `off`
 * (`off` is the lazy start: the request itself starts the server) and for a language the status
 * does not know. The gate (`hoverAllowed` / `useLspGate`) stops the request for the first
 * four, so this is the only place that knows why; `starting` is not gated — the request is made
 * and its 503 carries the same words ({@link errorReason}).
 */
export function statusReason(
  status: Pick<LspStatusResponse, 'enabled' | 'preparing' | 'worktree_unassigned'> & { languages: Record<string, Pick<LspLanguageStatus, 'enabled' | 'state' | 'reason'>> },
  language: string,
  t: T,
): UnavailableReason | null {
  const l = status.languages[language];
  if (!l) return null;
  if (!status.enabled || !l.enabled) return { text: disabledReasonText(language, t), busy: false };
  if (status.worktree_unassigned === true) return { text: noWorktreeReasonText(t), busy: false };
  switch (l.state) {
    case 'untrusted':
      return { text: untrustedReasonText(language, t), busy: false };
    case 'failed':
      return { text: failedReasonText(language, t), busy: false, ...(l.reason ? { title: l.reason } : {}) };
    case 'starting':
      return { text: startingReasonText(language, status.preparing === true, t), busy: true };
    default:
      return null;
  }
}

/**
 * The reason a failed `lsp/*` request gives, `null` when it gives none worth showing: a 422
 * `Rejected` (not on an identifier, ...), a 404, a network error, anything that is not the
 * server's own answer about the language server. `language` is the language of the requested
 * path.
 */
export function errorReason(err: unknown, language: string, t: T): UnavailableReason | null {
  if (!(err instanceof ApiError)) return null;
  if (err.status === 422 && err.code === 'not_served') {
    return { text: notServedReasonText(err.reason, t), busy: false };
  }
  if (err.status === 504) return { text: t('lsp.reason.timedOut'), busy: false };
  if (err.status !== 503) return null;
  if (isLspNotReadyError(err)) {
    return { text: startingReasonText(language, errorPreparing(err), t), busy: true };
  }
  const title = err.reason ? { title: err.reason } : {};
  switch (err.state) {
    case 'ready':
      return { text: t('lsp.reason.error'), busy: false, ...title };
    case 'failed':
      return { text: failedReasonText(language, t), busy: false, ...title };
    case 'untrusted':
      return { text: untrustedReasonText(language, t), busy: false };
    case 'unassigned':
      return { text: noWorktreeReasonText(t), busy: false };
    default:
      return null;
  }
}

/** The hover tooltip's reason: the request's own error when it failed (a Rejected 422 gives
 * none: no tooltip), else the status's (the gate stopped the request, or the server is starting
 * and the answer has not come yet). The caller shows a real hover instead whenever there is one.
 * `null` shows no tooltip. */
export function hoverReason(
  status: Parameters<typeof statusReason>[0] | undefined,
  language: string | null,
  error: unknown,
  t: T,
): UnavailableReason | null {
  if (language === null) return null;
  if (error !== null && error !== undefined) return errorReason(error, language, t);
  return status ? statusReason(status, language, t) : null;
}
