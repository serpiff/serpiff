import { useMemo } from 'react';
import type { ReactNode } from 'react';

import type { Sha } from '../../api/types';
import { DiffSourceContext, SESSION_SOURCE } from '../../lib/diffSource';
import type { DiffSource, Snapshot } from '../../lib/diffSource';

/** Puts the diff column's data source in context (docs/design.md §28, §69): the
 * session's own diff, or — `readOnly` — one commit's, or a Develop worktree snapshot's. */
export function DiffSourceProvider({
  commit,
  snapshot = null,
  readOnly,
  children,
}: {
  commit: Sha | null;
  /** The Develop worktree snapshot (§69); `null` while none is made yet (every diff query waits). */
  snapshot?: Snapshot | null;
  readOnly: boolean;
  children: ReactNode;
}) {
  const base = snapshot?.base ?? null;
  const tree = snapshot?.tree ?? null;
  const value = useMemo<DiffSource>(
    () => (readOnly ? { readOnly: true, commit, snapshot: base !== null && tree !== null ? { base, tree } : null } : SESSION_SOURCE),
    [readOnly, commit, base, tree],
  );
  return <DiffSourceContext.Provider value={value}>{children}</DiffSourceContext.Provider>;
}
