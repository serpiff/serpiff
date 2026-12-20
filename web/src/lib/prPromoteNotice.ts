// Pure logic behind the header bar's "PR #N was opened for this branch"
// notice (Issue #47, docs/design.md §1「ブランチセッションの PR への昇格」の
// 「通知（web）」) — split out from the component
// (`components/DiffView/PrPromoteNotice.tsx`), same convention as
// `lspTrustNotice.ts`. Decides whether the notice exists, its wording, and
// what a failed Switch/Keep call means; the component only wires the
// results to buttons and queries.

import { ApiError } from '../api/client';
import type { PrCandidate, SessionId } from '../api/types';
import type { T } from '../i18n';

/** The muted line under the title: what Switch does not lose. */
export function prPromoteKeptNote(t: T): string {
  return t('diff.prPromote.keptNote');
}

/** The session to point "Open that session" at: the server's own answer
 * (`PrCandidate.existing_session_id`) or, when a Switch just failed with a
 * 409 `SessionAlreadyExists` before the session was refetched, the id that
 * 409 carried. `null` means the plain Keep/Switch pair. */
export function prPromoteExistingSessionId(candidate: PrCandidate, fromConflict: SessionId | null): SessionId | null {
  return candidate.existing_session_id ?? fromConflict;
}

/** The list row's text (and the notice's `Notice.text`). */
export function prPromoteHeading(candidate: PrCandidate, t: T, existingSessionId: SessionId | null = candidate.existing_session_id): string {
  return existingSessionId !== null
    ? t('diff.prPromote.alreadyOpen', { n: candidate.number })
    : t('diff.prPromote.opened', { n: candidate.number });
}

/** The notice's chip text, before the component knows about a 409. */
export function prPromoteChipText(candidate: PrCandidate, t: T): string {
  return prPromoteHeading(candidate, t);
}

/** What a failed Switch asks the caller to do. */
export type PromoteFailure =
  /** 409 `SessionAlreadyExists`: show "Open that session" right away. */
  | { kind: 'existing'; sessionId: SessionId }
  /** Any other 409 (except `clone_missing`, which is an `error`): the
   * candidate changed — refetch the session (and say why until the
   * refetched session drops the row). */
  | { kind: 'refetch'; message: string }
  /** Anything else (e.g. a 500 when the PR's base cannot be fetched): show
   * `message` in the notice and let the buttons be pressed again. */
  | { kind: 'error'; message: string };

export function classifyPromoteFailure(err: unknown, t: T): PromoteFailure {
  // 409 `clone_missing`: not "the candidate changed" — refetching would not help.
  if (err instanceof ApiError && err.code === 'clone_missing') {
    return { kind: 'error', message: err.message };
  }
  if (err instanceof ApiError && err.status === 409) {
    return err.existingSessionId !== undefined
      ? { kind: 'existing', sessionId: err.existingSessionId }
      : { kind: 'refetch', message: err.message };
  }
  return { kind: 'error', message: err instanceof Error ? err.message : t('diff.prPromote.switchFailed') };
}

/** The message a failed Keep shows. */
export function dismissFailureMessage(err: unknown, t: T): string {
  return err instanceof Error ? err.message : t('diff.prPromote.keepFailed');
}
