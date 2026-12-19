// A "reveal, then jump" wrapper around `store.ts`'s pure `jumpTo`/
// `historyBack`/`historyForward` (docs/design.md §11, "ジャンプと履歴"
// and "ジャンプ先が畳まれていたら展開する"): the store
// itself is plain client state with no access to a session's
// `FileEntry`/`DeclEntry` data, so it can't know whether a jump target is
// currently hidden by `h` or sitting inside a collapsed FILE — the two
// things this hook's own `reveal` fixes before landing ("ジャンプ先が `h`
// で隠れているとき: `hideViewed` を false にしてから飛ぶ", and "ファイルが
// `collapsed` なら開く", for BOTH a decl-level and a plain file-level
// jump). A folded DECLARATION (Viewed → server `collapsed`, or manually
// folded via ▾) is a separate mechanism this hook does NOT handle directly
// — `store.ts`'s `Selection.unfold` (`true` from `jumpTo`/`historyBack`/
// `historyForward`, via `selectDecl`'s own `{ unfold: true }`) carries that
// intent to `SplitDiff`'s scroll-to-declaration effect instead, which is
// the one place with the `declFolds` override state to act on it. This
// hook is what every M3 段階 4 jump site (`FileTree`, `SplitDiff`,
// `PeekPanel`, `CallsTree`) should call instead of reaching into the store
// directly.

import { useCallback } from 'react';

import { useFiles, useSetFileState } from '../api/queries';
import { isTargetHidden } from './hideViewed';
import type { HistoryEntry } from './history';
import { useAppStore } from '../store';

export interface JumpTo {
  /** Reveals `(path, decl)` (see the module doc) and then performs the
   * store's own `jumpTo` — pushes history and selects, scrolling to it.
   * `opts.origin`, unchanged from `store.ts`'s own `jumpTo`, lets a caller
   * (a Ctrl+Shift+click, a peek's "Go") record exactly where the jump was
   * made FROM instead of the default (the current `selection`) — see
   * `lib/history.ts`'s `ScrollAnchor`. */
  jumpTo: (path: string, decl: string | null, opts?: { origin?: HistoryEntry }) => void;
  /** Reveals, then selects (with `{ unfold: true, anchor: entry.anchor ??
   * null }` — see `Selection.unfold`/`Selection.anchor`'s own docs), the
   * entry `store.ts`'s `historyBack` moved the history cursor to — a
   * no-op if already at the start. Does NOT push a new history entry
   * (`selectDecl`, not `jumpTo` — moving through history is not itself a
   * jump). Returns whether it actually moved (`false` at the start) —
   * `store.ts`'s own `historyBack` is what actually decides this; this
   * return value is a convenience for a caller that wants to know too. */
  historyBack: () => boolean;
  /** See `historyBack`; moves forward instead. */
  historyForward: () => boolean;
  /** The reveal step alone, exposed for a caller that needs to bring a
   * target into view WITHOUT pushing history or moving the selection's
   * `nonce` on its own — `CallsTree`'s "open as peek" click reveals the
   * ROOT (so its `SplitDiff` is mounted for the peek to appear in) and
   * then calls `selectDecl` itself, which docs/design.md §12 says doesn't
   * push history (it's just bringing the peek into view). */
  reveal: (path: string, decl: string | null) => void;
}

/** `sessionId` mirrors every other session-scoped hook in this app
 * (`useFiles`, `useSetFileState`, ...) — `undefined` while none is
 * selected, in which case `reveal` is simply a no-op (there is nothing to
 * look up yet, and no jump site calls this hook without a session). */
export function useJumpTo(sessionId: number | undefined): JumpTo {
  const filesQuery = useFiles(sessionId);
  const hideViewed = useAppStore((s) => s.hideViewed);
  const setHideViewed = useAppStore((s) => s.setHideViewed);
  const { mutate: setFileState } = useSetFileState(sessionId ?? -1);
  const storeJumpTo = useAppStore((s) => s.jumpTo);
  const storeHistoryBack = useAppStore((s) => s.historyBack);
  const storeHistoryForward = useAppStore((s) => s.historyForward);
  const selectDecl = useAppStore((s) => s.selectDecl);

  const reveal = useCallback(
    (path: string, decl: string | null) => {
      const file = filesQuery.data?.find((f) => f.path === path);
      if (!file) return; // Unknown path (a stale history entry, or the session's files haven't loaded yet) — nothing to reveal.
      const declEntry = decl !== null ? file.decls?.find((d) => d.key === decl) : undefined;
      if (isTargetHidden(file, declEntry, hideViewed)) setHideViewed(false);
      // Expands a collapsed file for EITHER a decl-level target or a plain
      // FILE-level one (`decl === null`) — docs/design.md §11, "ジャンプ
      // 先が畳まれていたら展開する": ファイルが `collapsed` なら開く
      // （ファイル単位のジャンプでも）. `j`/`k` themselves
      // are unaffected — they call the store's `selectPath` directly, not
      // this hook, so a collapsed file stays collapsed for those, same as
      // before.
      if (file.collapsed) {
        setFileState({ path, patch: { collapsed: false } });
      }
    },
    [filesQuery.data, hideViewed, setHideViewed, setFileState],
  );

  const jumpTo = useCallback(
    (path: string, decl: string | null, opts?: { origin?: HistoryEntry }) => {
      reveal(path, decl);
      storeJumpTo(path, decl, opts);
    },
    [reveal, storeJumpTo],
  );

  const historyBack = useCallback(() => {
    const target = storeHistoryBack();
    if (!target) return false;
    reveal(target.path, target.decl);
    // `{ unfold: true }` — `[`/`]` are an explicit jump too (landing back
    // on a folded declaration must unfold it, same as a fresh `jumpTo`;
    // see `Selection.unfold`'s own doc). `anchor: target.anchor ?? null`
    // carries the entry's own precise landing spot, if it was pushed as
    // one (`Selection.anchor`'s own doc).
    selectDecl(target.path, target.decl, { unfold: true, anchor: target.anchor ?? null });
    return true;
  }, [storeHistoryBack, reveal, selectDecl]);

  const historyForward = useCallback(() => {
    const target = storeHistoryForward();
    if (!target) return false;
    reveal(target.path, target.decl);
    selectDecl(target.path, target.decl, { unfold: true, anchor: target.anchor ?? null });
    return true;
  }, [storeHistoryForward, reveal, selectDecl]);

  return { jumpTo, historyBack, historyForward, reveal };
}
