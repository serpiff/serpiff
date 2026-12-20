// The wording and the predicates for "the language server is not ready yet"
// (docs/design.md §28 "LSP"): a commit's first request also checks its
// worktree out, which is what the server reports as `preparing`
// (`lsp/status?commit=` → `preparing: true`, or a 503 carrying
// `preparing: "worktree"`); a 503 `starting` is a server still coming up (or C#
// loading one file). The pending-click names below say "preparing" but cover both.
// A 503 carrying `preparing: "setup"` (docs/design.md §39「言語サーバーとの順序」) is the Head
// scope waiting for the repository's setup script to finish: the same "wait and ask again", with
// its own words.

import { ApiError } from '../api/client';
import type { T } from '../i18n';

/** Whether a failed LSP request says the commit's worktree is being prepared
 * (a 503 carrying `preparing`) — the predicate for the wording and the status
 * nudge. Asking again and the pending click use {@link isLspNotReadyError}. */
export function isPreparingError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 503 && err.preparing !== undefined;
}

/** What a language server is waiting for before it can start: `false` nothing (it is starting),
 * `true` a commit's worktree to be checked out (§28), `'setup'` the setup script to finish (§39). */
export type Preparing = boolean | 'setup';

/** The {@link Preparing} a failed LSP request says (`false` when it carries no `preparing`). */
export function errorPreparing(err: unknown): Preparing {
  if (!(err instanceof ApiError) || !isPreparingError(err)) return false;
  return err.preparing === 'setup' ? 'setup' : true;
}

/** Whether a failed LSP request says the server is not ready for this request
 * yet: a 503 `starting` (a language server coming up, or C# without a project
 * still loading this one file — docs/design.md §8), a 503 `off` (the connection
 * dropped mid-request and the server went back to off, to start again on the next
 * request — a language really disabled in config is stopped by the status gate
 * before any request, and by the next status poll) or one that is preparing a
 * commit's worktree. The predicate for asking again (hover / definition) and
 * for a pending Ctrl/Cmd+click to keep waiting. */
export function isLspNotReadyError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 503 && (err.state === 'starting' || err.state === 'off' || err.preparing !== undefined);
}

/** How long a Ctrl/Cmd+click waits for the language server (or a commit's
 * worktree) before it is dropped silently (it must not yank the view long after the click). */
export const PENDING_PREPARING_TIMEOUT_MS = 15_000;

let latestDefinitionClick = 0;
/** Marks a new identifier click (any of the four: Cmd+click peek, Cmd+Option+click implementation,
 * Shift jump, Option+click Usages root; in any file / peek card) and returns its sequence number: a
 * pending click that is no longer the latest is dropped when its answer arrives, so two files never
 * both act. The name is from when only the definition clicks were numbered. */
export function nextDefinitionClick(): number {
  latestDefinitionClick += 1;
  return latestDefinitionClick;
}
/** Whether `seq` is still the newest identifier click's number. */
export function isLatestDefinitionClick(seq: number): boolean {
  return seq === latestDefinitionClick;
}
export function pendingPreparingExpired(at: number, now: number = Date.now()): boolean {
  return now - at > PENDING_PREPARING_TIMEOUT_MS;
}

/** The short text for a language server coming up; the worktree note comes
 * first because the server only starts after the checkout. */
export function lspStartingText(preparing: Preparing, t: T): string {
  if (preparing === 'setup') return t('lsp.starting.setup');
  return preparing ? t('lsp.starting.worktree') : t('lsp.starting.server');
}

/** The `aria-label` twin of {@link lspStartingText} (no ellipsis). */
export function lspStartingLabel(preparing: Preparing, t: T): string {
  if (preparing === 'setup') return t('lsp.starting.setupLabel');
  return preparing ? t('lsp.starting.worktreeLabel') : t('lsp.starting.serverLabel');
}
