import type { SessionKind, SessionRecord } from '../api/types';

/** `#123` for a PR session, or the branch name for a local-branch session. */
export function sessionKindLabel(kind: SessionKind): string {
  return kind.type === 'pull_request' ? `#${kind.number}` : kind.name;
}

/**
 * The full one-line label for a session: `sessionKindLabel` followed by the
 * PR's title, when known (`#123 Fix the thing`); just `sessionKindLabel`
 * alone for a `local_branch` session, or a `pull_request` session whose
 * title hasn't been fetched from GitHub yet (`#123`).
 */
export function sessionTitle(record: SessionRecord): string {
  const kind = sessionKindLabel(record.kind);
  return record.kind.type === 'pull_request' && record.title ? `${kind} ${record.title}` : kind;
}
