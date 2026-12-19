// Drawing the pending mark (docs/design.md §10 "待っている間の印"): each line asks the store
// whether the visible mark is its own and, only then, gets the clicked identifier's range added to
// its `TokenizedText` matches. The match is by value — surface, path, line, side, commit, and for
// a peek card its `cardKey` — never by DOM node, so a virtual list reusing rows cannot misplace it.

import { useMemo } from 'react';

import { useAppStore, type PendingMark, type PendingMarkSurface } from '../store';
import { useLspScope } from '../api/queries';
import type { LineSearchMatches } from './search';

/** `base` plus the pending mark's range, minus any search / ref piece that overlaps it (marks must
 * not overlap, `markTokens`; the mark is short-lived, so it wins). */
export function withPendingMatch(base: LineSearchMatches | undefined, mark: { start: number; end: number }): LineSearchMatches {
  const kept = (base ?? []).filter((m) => !(m.start < mark.end && mark.start < m.end));
  return [...kept, { start: mark.start, end: mark.end, current: false, pending: true }];
}

/**
 * `base` with the pending mark added when it is the visible mark of this line, else `base` itself.
 * `line` is `undefined` for a line that does not exist on this side (no mark then). The selector
 * returns the store's own object or `null`, so only the line the mark sits on re-renders when it
 * appears or goes.
 */
export function usePendingMarkMatches(
  base: LineSearchMatches | undefined,
  where: { surface: PendingMarkSurface; path: string | undefined; line: number | undefined; side: 'left' | 'right'; cardKey?: string },
): LineSearchMatches | undefined {
  const { commit } = useLspScope();
  const { surface, path, line, side, cardKey } = where;
  const mark = useAppStore((s): PendingMark | null => {
    const m = s.pendingMark;
    if (!m || !m.visible || m.surface !== surface || m.line !== line || m.side !== side || m.path !== path || m.commit !== commit) return null;
    return m.cardKey === cardKey ? m : null;
  });
  return useMemo(() => (mark ? withPendingMatch(base, mark) : base), [base, mark]);
}
