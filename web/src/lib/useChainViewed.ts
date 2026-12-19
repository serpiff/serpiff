// M3 stage 3, 2026-09-19: resolves every link of an open peek chain's live
// Viewed state in ONE place, for `viewedSuffixStart` (`peekChain.ts`) — the
// "the innermost link closes as soon as it is viewed, and the close
// cascades outward through links that are already viewed" behaviour (see
// `SplitDiff.tsx`'s own `PeekChainWatcher`).
//
// A chain's links can live in DIFFERENT files, and a band's link (outside
// `lib/peekChain.ts`'s `PEEK_WINDOW`) isn't mounted as a `PeekPanel` at
// all, so nothing already reads its declaration's live state — this has to
// subscribe on its own, at the level that owns the chain (`SplitDiff`), not
// borrow a mounted panel's own `useFileDiff`.

import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';

import { fileDiffQueryOptions, keys, readOnlyKey, useFiles } from '../api/queries';
import { chainLinkViewed, liveDeclState } from './decls';
import { diffScopeOf, useDiffSource } from './diffSource';
import type { ChainViewed, PeekChain } from './peekChain';

/**
 * One `useQueries` entry per DISTINCT path among `chain`'s links — not one
 * per link, since several links (or several chains) commonly peek into the
 * same file, and `useQueries`/TanStack Query already dedupe identical query
 * keys into one shared cache entry regardless; batching the *entries*
 * themselves here is just about not re-listing the same options object N
 * times. `React.useMemo`'s array length is allowed to vary between renders
 * for `useQueries` specifically — unlike calling `useFileDiff` directly in
 * a loop, this is exactly what the hook is for (see the module doc
 * comment).
 *
 * Returns one `viewed` per link, in the SAME order as `chain` (`null` for
 * an `unchanged` declaration too: out of Viewed's scope, docs/design.md
 * §6 / #606 — see `chainLinkViewed`) — a link
 * whose declaration isn't part of this session's diff at all
 * (`!decl.in_diff`) never needs a fetch (its `liveDeclState` falls back to
 * `decl`'s own frozen, always-`null`-for-that-case fields directly — see
 * `decls.ts`'s own doc), so only `in_diff` links' paths are ever queried.
 *
 * An `in_diff` link with a key reads its declaration's `FileDiff` entry
 * first, then the file list's `DeclSummary` (`useFiles`, the commit's own
 * list in Commits, §28), and is `'unknown'` when neither has it. It never
 * falls back to the `DeclRef`'s frozen `viewed`: that comes from the Calls
 * response, a long-lived cache, so it can be stale, and the real value
 * replacing it would read as a tick and close a card just opened
 * (docs/design.md §10「読み終えたら閉じる」, Issue #612).
 */
export function useChainViewed(sessionId: number, chain: PeekChain): ChainViewed[] {
  const distinctPaths = useMemo(() => {
    const set = new Set<string>();
    for (const link of chain) if (link.decl.in_diff) set.add(link.decl.path);
    return Array.from(set);
  }, [chain]);

  // The diff being read (docs/design.md §28): the commit's own in Commits.
  const source = useDiffSource();
  const { readOnly } = source;
  const commit = diffScopeOf(source);
  const results = useQueries({
    queries: distinctPaths.map((path) => ({
      ...fileDiffQueryOptions(sessionId, path, commit),
      // Commits with no commit chosen yet: not the session's cached diff either.
      ...(readOnly && !commit ? { queryKey: readOnlyKey(true, keys.fileDiff(sessionId, path)) } : {}),
      enabled: !readOnly || commit !== null,
    })),
  });

  // Only reads the cache: opening a chain must not refetch the whole file list (it fetches when there is no data yet).
  const files = useFiles(sessionId, { refetchOnMount: false }).data;
  const summariesByPath = useMemo(() => new Map(files?.map((f) => [f.path, f.decls])), [files]);

  return useMemo(() => {
    const declsByPath = new Map(distinctPaths.map((path, i) => [path, results[i]?.data?.decls]));
    return chain.map((link) => {
      const { decl } = link;
      // Outside the diff or no key: nothing to review, the frozen `null`s are the answer.
      if (!decl.in_diff || decl.key === null) return chainLinkViewed(liveDeclState(decl, undefined));
      const declEntry = declsByPath.get(decl.path)?.find((d) => d.key === decl.key);
      if (declEntry !== undefined) return chainLinkViewed(liveDeclState(decl, declEntry));
      const summary = summariesByPath.get(decl.path)?.find((d) => d.key === decl.key);
      if (summary !== undefined) {
        return chainLinkViewed({ status: summary.status, viewed: summary.viewed, changed: summary.changed_since_viewed });
      }
      return 'unknown';
    });
  }, [chain, distinctPaths, results, summariesByPath]);
}
