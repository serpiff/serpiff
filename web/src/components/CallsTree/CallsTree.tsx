// M3 段階 4 (docs/design.md §12, "Calls"): "what does the
// declaration I'm reading call?" — a tree of the language server's own
// `outgoingCalls` (Go's gopls or TypeScript's `tsc --lsp --stdio`, Issue #40
// stage 1), or, for the sidebar's Usages panel (internal id `callers`; `direction="incoming"`,
// Issue #55, #917), "what calls it?" — its `incomingCalls` (`lsp/callers`) — or, for a
// type / constant / variable, "where is it used?" (`lsp/usages`) — rooted at
// the cursor (`selection.decl`) or, if pinned, at the panel's own pin
// (`callsPin` / `callersPin`). Every
// rendered node that CAN be queried at all fetches its own children
// EAGERLY (since 57cc152 — a chevron only shows once the answer is
// known to be non-empty, which needs the answer first), not lazily on
// first expand the way this tree originally worked; `expanded` (below)
// only ever controls whether an ALREADY-fetched child list is currently
// shown. The pure parts (node id, recursion detection, the empty-state
// message) live in `lib/callsTree.ts`; this component owns the fetching,
// the expand `Set`, and the row rendering.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { ApiError } from '../../api/client';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import { useDiffSource } from '../../lib/diffSource';
import { useFlash } from '../../lib/useFlash';
import { errorPreparing, isLspNotReadyError, lspStartingText } from '../../lib/lspStartingText';
import { useCallers, useCalls, useFileDiff, useFiles, useLspStatus, useSetup, useUsages } from '../../api/queries';
import type { CallRef, DeclStatus, LspLanguageStatus } from '../../api/types';
import {
  callLabel,
  callLineOf,
  callsEmptyMessage,
  callsOf,
  callsSourceOf,
  declDisplayName,
  isRecursive,
  lspLanguageForPath,
  nodeId,
  noCallsMessage,
  peekRequestForClick,
  peekRequestForIncomingClick,
  shownCalls,
  untrustedLspMessage,
  type CallsDirection,
  type CallsIdentity,
} from '../../lib/callsTree';
import { couldShowLspTrustChipFor } from '../../lib/lspTrustNotice';
import { fullFileOpenOf } from '../../lib/fullFile';
import { lastSegments } from '../../lib/paths';
import { useJumpTo } from '../../lib/useJumpTo';
import { useAppStore } from '../../store';
import { Chevron } from '../Chevron/Chevron';
import { DeclStatusBadge } from '../DeclStatusBadge/DeclStatusBadge';
import { CheckIcon } from '../Icons/CheckIcon';
import { ExclamationIcon } from '../Icons/ExclamationIcon';
import { PinIcon } from '../Icons/PinIcon';
import { EmptyMark } from '../Sidebar/EmptyMark';
import { IconButton } from '../IconButton/IconButton';
import { errorReason, failedReasonText } from '../../lib/lspUnavailableText';
import type { UnavailableReason } from '../../lib/lspUnavailableText';
import styles from './CallsTree.module.css';

/** The ✓ / ! slot at a row's right end, shared by the root row and the node rows. */
function DeclMark({
  status,
  viewed,
  changedSinceViewed,
}: {
  status: DeclStatus | null;
  viewed: boolean | null;
  changedSinceViewed: boolean | null;
}) {
  const t = useT();
  return (
    <span className={styles.markSlot}>
      {/* No `!` and no ✓ for an unchanged declaration (docs/design.md §6, #580 / #606): the
          server keeps its `changed_since_viewed` for a later modification and a file-level
          check sets its `viewed`, but it is out of Viewed's scope. */}
      {status === 'unchanged' ? null : changedSinceViewed ? (
        <span className={styles.changedMark} title={t('common.changedSinceViewed')}>
          <ExclamationIcon size={12} />
        </span>
      ) : (
        viewed && (
          <span className={styles.viewedMark} title={t('common.viewed')}>
            <CheckIcon size={12} />
          </span>
        )
      )}
    </span>
  );
}

/** A REFETCH failure notice for a NESTED node's own children, shown ABOVE
 * whatever children list is still cached from before — a plain one-line
 * status, unlike the root-level `CallsRootStatus` below. Review fix
 * (2026-09-20): this used to also have an `isPending` ("Loading…") branch,
 * but this component only ever renders `<CallsStatusLine query=
 * {childrenQuery} />` inside `isOpen && (…)`, and `isOpen` (`hasCalls &&
 * expanded.has(id)`) requires `childrenQuery.data` to already be defined —
 * so the "no data yet, still fetching" pending state can never reach this
 * call site at all (dead code, confirmed by working through `useCalls`'s
 * own config: `staleTime: Infinity` and `retry: false` mean a query that's
 * ALREADY succeeded once never goes back to pending on its own). What CAN
 * still happen once there's data: `keys.lspCalls` is nested under
 * `keys.session(id)` (api/queries.ts), so the head reconcile
 * (on a moved head) refetches this query too, and that refetch
 * can fail — 503 (`ApiError.state` set) reads as "still starting", anything
 * else as a generic failure; neither is a toast (docs/design.md §12:
 * エラーはサイドバーの中で完結). */
function CallsStatusLine({
  query,
  preparing,
  language,
  incoming,
  installMissing,
  onTurnOn,
}: {
  query: { isError: boolean; error: unknown };
  /** The commit's `lsp/status` says its worktree is being prepared. */
  preparing: boolean;
  /** This node's own LSP language id (`lspLanguageForPath`'s result), for
   * `untrustedLspMessage`'s per-language wording (Issue #245 stage 3,
   * review fix b5: keyed by id, not a display name) — `null` reads as
   * `'rust'` (that function's own default), same as every caller here
   * already had before this parameter existed. */
  language: string | null;
  /** The Usages panel (`incoming`): its failure reads `Failed to load usages`. */
  incoming: boolean;
  /** Issue #164 review "n1" (broadened in Issue #245 stage 3 review "m4"):
   * threaded down from `CallsTree`'s own `couldShowTrustChipLanguageIds`
   * so this reaches the exact same `untrustedLspMessage` decision
   * `callsEmptyMessage` itself does — see that function's own doc for why
   * (`b6`: this is a STALE-cache fallback, not `callsEmptyMessage`'s own
   * code path). */
  installMissing: boolean;
  /** `Turn on…` (Issue #293): asks the header to open the trust popover. */
  onTurnOn: () => void;
}) {
  const t = useT();
  if (!query.isError) return null;
  const err = query.error;
  // Issue #164 review "b6": checked before the generic "any other named
  // state reads as starting" fallback below — `canQuery` already stops a
  // node with a known-`untrusted` language from ever firing this query,
  // but a query that started just before `lsp/status` itself revealed
  // `untrusted` can still be sitting on a stale error result (react-query
  // keeps the last result once fetched, even after `enabled` flips to
  // `false`), and that must not read as "starting" either.
  if (err instanceof ApiError && err.state === 'untrusted') {
    const message = untrustedLspMessage(installMissing, language ?? 'rust', t);
    return (
      <div className={styles.status}>
        {message.text}
        {message.turnOnLink && (
          <button type="button" className={styles.statusAction} onClick={onTurnOn}>
            {t('lsp.trust.turnOn')}
          </button>
        )}
      </div>
    );
  }
  const reason = unavailableReason(err, language, t);
  if (reason) {
    return (
      <div className={styles.status} title={reason.title}>
        {reason.text}
      </div>
    );
  }
  const text =
    err instanceof ApiError && err.state === 'failed'
      ? language
        ? failedReasonText(language, t)
        : t('diff.calls.serverFailed')
      : err instanceof ApiError && err.state !== undefined
        ? lspStartingText(preparing || errorPreparing(err), t)
        : t(incoming ? 'diff.calls.loadFailedUsages' : 'diff.calls.loadFailed');
  // The title is the detail of the failure — the `reason` of a 503, else the error's message —
  // as on the root's mark.
  const title = err instanceof ApiError && err.reason ? err.reason : err instanceof Error ? err.message : undefined;
  return (
    <div className={styles.status} title={title}>
      {text}
    </div>
  );
}

/** The reason a Calls / Callers failure gives that the older branches here do not cover
 * (docs/design.md §8 「出ない理由を見せる」, Issue #281): a file outside the Swift package the
 * language server opened (422 `not_served`), a 504, or a `ready` server that errored (503
 * `state: ready` — nothing is restarting, so nothing polls it; it used to read as "starting…"), or a
 * Head session with no worktree (503 `state: unassigned`, §42: `No worktree`).
 * `null` for everything else. The wording is `lib/lspUnavailableText.ts`'s. */
function unavailableReason(err: unknown, language: string | null, t: T): UnavailableReason | null {
  if (!(err instanceof ApiError)) return null;
  const covered = err.code === 'not_served' || err.status === 504 || (err.status === 503 && (err.state === 'ready' || err.state === 'unassigned'));
  return covered ? errorReason(err, language ?? '', t) : null;
}

/** The ROOT-level equivalent of `CallsStatusLine` above — docs/design.md
 * §12, "息をする蛇": the same `EmptyMark` assembly the tree's own empty
 * states use, with `busy` set for the two states that are actually still
 * WAITING on something (pending, or a 503 "still starting") rather than
 * genuinely stuck — `Failed to load calls` gets a static (non-`busy`)
 * mark instead, the error's own message as `title` (a tooltip), same as
 * `EmptyMark`'s other static failure states elsewhere. Same wording as
 * before — only the presentation (plain text line → full `EmptyMark`)
 * and the breathing favicon are new. */
function CallsRootStatus({
  query,
  preparing,
  language,
  incoming,
  installMissing,
  onTurnOn,
}: {
  query: { isPending: boolean; isError: boolean; error: unknown };
  /** The commit's `lsp/status` says its worktree is being prepared. */
  preparing: boolean;
  /** See `CallsStatusLine`'s own doc — this is its root-level twin
   * (Issue #245 stage 3). */
  language: string | null;
  /** See `CallsStatusLine`'s own doc. */
  incoming: boolean;
  /** Issue #164 review "n1" — see `CallsStatusLine`'s own doc on these
   * same two; this is its root-level twin. */
  installMissing: boolean;
  onTurnOn: () => void;
}) {
  const t = useT();
  if (query.isPending) return <EmptyMark busy text={t('common.loading')} />;
  if (query.isError) {
    const err = query.error;
    // Issue #164 review "b6": same reasoning as `CallsStatusLine`'s own
    // `untrusted` branch — `callsEmptyMessage` already intercepts the
    // ORDINARY case (this component isn't even rendered once `lsp/status`
    // has revealed `untrusted`; see `CallsTree`'s own `message` ternary),
    // but a query that fired just before that happened can still be
    // sitting on a stale `untrusted` error, which must not wear the
    // breathing "starting…" mark either — untrusted is a deliberate
    // policy, not something to wait out. Checked before `failed` below
    // purely for locality with `CallsStatusLine`'s own ordering; the two
    // conditions are mutually exclusive on `err.state` either way.
    if (err instanceof ApiError && err.state === 'untrusted') {
      const message = untrustedLspMessage(installMissing, language ?? 'rust', t);
      return (
        <EmptyMark
          text={message.text}
          action={
            message.turnOnLink ? { label: t('lsp.trust.turnOn'), onClick: onTurnOn } : undefined
          }
        />
      );
    }
    // A 503 names the server's state. `failed` is final (only a head
    // update restarts that language's server) and nothing is polling it, so it must not
    // wear the breathing "starting…" mark — that read as "wait" for
    // something that never comes (2026-09-20, from the real app). The
    // reason is the tooltip, same as the header bar's `!`.
    if (err instanceof ApiError && err.state === 'failed') {
      return <EmptyMark text={language ? failedReasonText(language, t) : t('diff.calls.serverFailed')} title={err.reason} />;
    }
    const unavailable = unavailableReason(err, language, t);
    if (unavailable) return <EmptyMark text={unavailable.text} title={unavailable.title} />;
    if (err instanceof ApiError && err.state !== undefined) {
      return <EmptyMark busy text={lspStartingText(preparing || errorPreparing(err), t)} />;
    }
    const reason = err instanceof Error ? err.message : undefined;
    return <EmptyMark text={t(incoming ? 'diff.calls.loadFailedUsages' : 'diff.calls.loadFailed')} title={reason} />;
  }
  return null;
}

interface CallsNodeProps {
  sessionId: number;
  /** M3 段階 4 (docs/design.md §12): the WHOLE `CallRef` the language server
   * reported for this node — `decl` and `name` as before, plus `from_ranges`, which
   * `onClickNode`'s caller needs to anchor a peek at the real call site. */
  call: CallRef;
  /** Root-first ancestors, NOT including `call` itself — used for this
   * node's id and its "same as an ancestor" recursion check. Unchanged
   * (`nodeId`/`isRecursive` still only need identity,
   * not the full `CallRef`). */
  ancestors: CallsIdentity[];
  /** Root-first ancestor `CallRef`s, NOT including `root` (which has no
   * `CallRef` of its own) and NOT including `call` itself — passed to
   * `onClickNode` as `[...ancestorCalls, call]` so it can walk the WHOLE
   * path back to the deepest in-diff ancestor (`lib/callsTree.ts`'s
   * `peekRequestForClick`) without `CallsTree` needing to reconstruct it
   * from `ancestors`' bare identities. */
  ancestorCalls: CallRef[];
  /** Which way the tree reads (docs/design.md §12): this node's children are
   * its callees (`lsp/calls`) or its callers (`lsp/callers`). */
  direction: CallsDirection;
  /** Whether the panel is open: a collapsed panel stays mounted (expansion state survives) but
   * asks the language server for nothing new; cached answers still show when it reopens. */
  active: boolean;
  /** `lsp/status`'s own `languages` table (docs/design.md §8) — threaded
   * down so every node, not just the root, can tell whether ITS OWN
   * `decl.path` is one a language server understands at all
   * (`lspLanguageForPath`, Issue #40 stage 2's replacement for the old,
   * Go-only `isGoPath` gate). `undefined` while `lsp/status` hasn't loaded
   * yet — `lspLanguageForPath` already treats that the same as "no
   * language matches". */
  languages: Record<string, LspLanguageStatus> | undefined;
  /** `lsp/status`'s top-level `enabled` (the global `[lsp].enabled`
   * switch) — threaded down alongside `languages` so `canQuery` (below)
   * can apply the SAME three-part check the root does (docs/design.md §8:
   * language match + that language's own `enabled` + `state !== 'failed'`),
   * review fix r2, 2026-09-26: a child node used to check only the
   * language match, so a child in a language whose OWN `enabled` was
   * `false` (or whose server had already given up) would still fire
   * `useCalls`, get a 503, and poll forever via that hook's own
   * `starting`/`off` retry. */
  globalEnabled: boolean;
  /** Issue #164 review "n1"/"n2", broadened in Issue #245 stage 3 review
   * "m4", then corrected in review "c1": every language id the header
   * bar's trust chip could ACTUALLY show right now —
   * `CallsTree`'s own `couldShowTrustChipLanguageIds`
   * (`lib/lspTrustNotice.ts`'s `couldShowLspTrustChipFor`, called once per
   * language and collected into this set) — threaded down so
   * `CallsStatusLine`'s own stale-`untrusted`-error fallback reaches the
   * same decision the root's own `message` computation already does. Each
   * node computes its OWN `installMissing` (below) from THIS node's own
   * `declLanguage`'s membership — per-node, not session-wide: a language
   * whose OWN server is missing/too_old never belongs here (review "n2"'s
   * original case); another language's install suggestion no longer
   * matters (Issue #246 stage 3 review "m1" — both chips show side by
   * side). */
  couldShowTrustChipLanguageIds: ReadonlySet<string>;
  /** `lsp/status` says the commit's worktree is being prepared (root twin: `CallsRootStatus`). */
  preparing: boolean;
  expanded: Set<string>;
  toggleExpanded: (id: string) => void;
  onClickNode: (path: CallRef[]) => void;
  selection: { path: string | null; decl: string | null };
}

/** One row of the Calls tree, plus (while expanded) its own children —
 * already fetched EAGERLY (see this file's own module doc), whether or not
 * this node has ever been expanded; `expanded` just gates whether they're
 * currently shown. Recursive: a child is just another `CallsNode` one
 * `ancestors` entry deeper. */
function CallsNode({
  sessionId,
  call,
  ancestors,
  ancestorCalls,
  direction,
  active,
  languages,
  globalEnabled,
  couldShowTrustChipLanguageIds,
  preparing,
  expanded,
  toggleExpanded,
  onClickNode,
  selection,
}: CallsNodeProps) {
  const t = useT();
  const requestLspTrustPopover = useAppStore((s) => s.requestLspTrustPopover);
  const { decl } = call;
  const id = nodeId(ancestors, decl);
  const recursive = isRecursive(ancestors, decl);
  // docs/design.md §12: `canQuery` — "there's something the language server
  // can be asked about this node at all" (a stable key so a request
  // position exists, a name span since `prepareCallHierarchy` only answers
  // over a declaration's own name, and not a recursive call back to an
  // ancestor, which would expand forever) — is downgraded from "may show a
  // chevron" to just "may be QUERIED": every rendered node this is true for
  // fetches its own calls immediately, whether or not it's ever been
  // expanded (a 503 while the language server starts is re-asked by
  // `useCalls` itself, see its `refetchInterval`), so a leaf with nothing
  // to call doesn't show a ▸ that leads nowhere (previously undetectable
  // without asking the language server first).
  // docs/design.md §12, "関数でない宣言に Calls を聞かない":
  // `kind === 'func' || 'method'` — `prepareCallHierarchy`
  // only makes sense on something callable; asking it about a `type`/
  // `const`/`var`/the file header comes back as a JSON-RPC error ("X is
  // not a function"), which briefly showed as a 503 (see `crates/lsp`'s
  // own `Error::Rejected` addition) before that. This checks `decl.kind` —
  // the COVERING declaration's own kind, not necessarily the callee's own
  // (review fix r4, 2026-09-26: "every element of a `to` list IS a
  // `func`/`method`" stopped being true once Issue #40 stage 3 started
  // resolving callees by their own name rather than the enclosing unit's —
  // see `decl.is_definition_site`/`resolved_line`/`resolved_char` below). A
  // callee nested inside a bigger unit `serpiff_lang` doesn't split any
  // further (a `.d.ts` `namespace`'s member, an object literal method
  // assigned to a top-level `const`, ...) inherits THAT unit's `kind`
  // (`namespace`/`const`/...), which fails this check and makes the node
  // permanently unexpandable — kept as-is (docs/design.md §12): such a
  // callee has no declaration unit of its own to query
  // `prepareCallHierarchy` at in the first place (there's no name span
  // narrower than the enclosing unit's), so there is nothing this check
  // could let through anyway. Still spelled out explicitly here rather than
  // relying on it, for the ROOT case (`CallsTree`'s own `rootEntry` — see
  // `callsEmptyMessage`'s `rootKind` check), which this same expression
  // mirrors.
  //
  // docs/design.md §12, Issue #40 stage 2: `lspLanguageForPath` (not the
  // old, Go-only `isGoPath`) — any language in `lsp/status`'s `languages`
  // table is fair game, but a node whose `decl.path` matches NONE of them
  // (say, a call into a vendored non-Go/TypeScript file) must never reach
  // a language server even though its `kind` passes the check above — same
  // gate hover/peek already apply (`SplitDiff.tsx`/`PeekPanel.tsx`'s own
  // `hoverAllowed`). And, once a language IS matched, the SAME three-part
  // check the root uses (docs/design.md §8: global `enabled` + that
  // language's own `enabled` + `state !== 'failed'` — review fix r2,
  // 2026-09-26): without this, a child node in a language whose own
  // `enabled` is `false` (or whose server already gave up) would still
  // fire `useCalls`, land a 503, and poll forever — `useCalls`'s own
  // `refetchInterval` retries exactly `starting`/`off`, and a
  // language-disabled 503 reports `state: 'off'` (`require_language_enabled`,
  // `crates/server/src/routes/lsp.rs`).
  const declLanguage = lspLanguageForPath(decl.path, languages);
  const declLanguageStatus = declLanguage ? languages?.[declLanguage] : undefined;
  // Issue #245 stage 3 review "c1": THIS node's own install-missing check —
  // `CallsStatusLine`'s stale-`untrusted`-error fallback needs it, not
  // `canQuery` (which never even reaches an install-missing distinction:
  // `declLanguageStatus.state !== 'untrusted'` below already stops the
  // query regardless of why it's untrusted).
  const declInstallMissing = declLanguage === null || !couldShowTrustChipLanguageIds.has(declLanguage);
  const source = callsSourceOf(direction, decl.kind);
  const canQuery =
    decl.key !== null &&
    decl.name_span !== null &&
    // Which request this row's children come from: callers / usages by the row's own kind
    // (docs/design.md §12 "使用箇所"), `null` (kinds neither can be asked about) never queries.
    source !== null &&
    globalEnabled &&
    declLanguageStatus?.enabled === true &&
    declLanguageStatus.state !== 'failed' &&
    // docs/design.md §8 "信頼", Issue #164: an untrusted Rust session's
    // entry never gets queried either — no process is ever spawned for
    // it, same reasoning as `failed` above.
    declLanguageStatus.state !== 'untrusted' &&
    !recursive;
  // docs/design.md §12, Issue #40 stage 3: `decl.resolved_line`/
  // `resolved_char` — THIS node's own position, as the language server
  // resolved it (`CallTarget.selection`) — not `decl.name_span`, which
  // names the COVERING DECLARATION UNIT's own name span: the wrong position
  // for a callee nested inside a bigger unit (`decl.is_definition_site ===
  // false` — a `.d.ts` `namespace`'s member, say). Querying `outgoingCalls`
  // from `name_span` there would ask the language server about the
  // ENCLOSING unit (`namespace React`)'s own outgoing calls, not this
  // node's (`useRef`'s). `resolved_line`/`resolved_char` are always the
  // callee's own position regardless of `is_definition_site`, so using them
  // unconditionally is both simpler and strictly more correct — for an
  // ordinary (non-nested) node the two already coincide.
  // All three hooks are always called (hooks can't be conditional); only the one this row's
  // own kind selects (`source`) is enabled. Docs/design.md §12 "呼び出し元" / "使用箇所": incoming
  // asks `lsp/callers` (func / method) or `lsp/usages` (types, constants, ...) at the same
  // position, with the same `canQuery` conditions.
  const incoming = direction === 'incoming';
  const calleesQuery = useCalls(sessionId, decl.path, decl.resolved_line, decl.resolved_char, canQuery && active && source === 'calls');
  const callersQuery = useCallers(sessionId, decl.path, decl.resolved_line, decl.resolved_char, canQuery && active && source === 'callers');
  const usagesQuery = useUsages(sessionId, decl.path, decl.resolved_line, decl.resolved_char, canQuery && active && source === 'usages');
  const childrenQuery = source === 'usages' ? usagesQuery : source === 'callers' ? callersQuery : calleesQuery;
  // The chevron itself only appears once there's actually something to
  // expand INTO — loading, an error, and a genuinely empty `to` all render
  // the same blank `chevronSlot` as a node this can't be asked about at
  // all (`!canQuery`).
  const children = childrenQuery.data !== undefined ? shownCalls(callsOf(childrenQuery.data)) : undefined;
  const hasCalls = canQuery && children !== undefined && children.length > 0;
  const isOpen = hasCalls && expanded.has(id);

  // docs/design.md §12, Issue #40 stage 3, review fix r4: `!decl.is_definition_site`
  // excludes a NESTED node — an inner function declared inside the root
  // component, say — from the highlight even when it shares `selection`'s
  // exact `(path, key)`: a nested node's `decl.key` is the ENCLOSING unit's
  // own key (there's no finer one), so without this check EVERY nested
  // callee inside the currently-selected declaration would highlight as if
  // it were itself selected, not just the one the cursor is actually on.
  const current =
    decl.key !== null &&
    decl.is_definition_site &&
    selection.path === decl.path &&
    selection.decl === decl.key;
  // docs/design.md §12, Issue #40 stage 3 (2026-09-27 design change):
  // `decl.name` is always trustworthy as a display name now — for a callee
  // nested inside a bigger unit (`decl.is_definition_site === false`, e.g.
  // a `.d.ts` `namespace`'s member), `core::refs` overwrites it with the
  // callee's OWN name (same as `name` below) rather than leaving the
  // ENCLOSING unit's (`decl.narrowed` is always `true` for a nested
  // `CallRef.decl` — the `calls` route always supplies a distinguishable
  // full range, unlike an ordinary `definition`/hover target — see
  // `DeclRef.narrowed`'s own doc) — so this needs no special-casing on
  // `is_definition_site` any more. `name` (the language server's own bare
  // `to.name`) is only the fallback for a callee with `key === null` (a
  // location `lang::outline`
  // doesn't recognize as a declaration at all, where `decl.name` is `null`).
  //
  // Issue #55: `callLabel` — a caller that is a file's header unit (a TypeScript
  // top-level import line calling the root) has an empty name, so it reads as the
  // file's name instead.
  const label = callLabel(call);
  // Issue #55: the line a click on this row goes to, shown after the path.
  const line = callLineOf(call, incoming ? 'incoming' : 'outgoing');

  // `ancestors.length` IS this node's nesting depth (root-first, not
  // including itself) — no separate `depth` prop needed just to indent.
  const depth = ancestors.length;

  return (
    <div>
      <div className={`${styles.node} ${current ? styles.current : ''}`} style={{ paddingLeft: 8 + depth * 14 }}>
        {hasCalls ? (
          <button
            type="button"
            className={styles.chevronButton}
            onClick={() => toggleExpanded(id)}
            aria-label={isOpen ? t('diff.collapse') : t('diff.expand')}
          >
            <Chevron open={isOpen} size={10} />
          </button>
        ) : (
          <span className={styles.chevronSlot} aria-hidden />
        )}
        {/* Always in the repository — `shownCalls` drops external targets before they get here. */}
        <button
          type="button"
          className={styles.nodeMain}
          onClick={() => onClickNode([...ancestorCalls, call])}
          title={decl.path}
        >
          <DeclStatusBadge status={decl.status ?? 'unchanged'} size="tree" />
          <span className={styles.nodeName}>
            {label}
            {recursive && <span className={styles.recursiveMark}> ↺</span>}
          </span>
          <span className={styles.nodePath}>
            {lastSegments(decl.path, 2)}
            {line !== null && `:${line}`}
          </span>
          <DeclMark status={decl.status} viewed={decl.viewed} changedSinceViewed={decl.changed_since_viewed} />
        </button>
      </div>
      {isOpen && (
        <div className={styles.children}>
          <CallsStatusLine
            query={childrenQuery}
            preparing={preparing}
            language={declLanguage}
            incoming={incoming}
            installMissing={declInstallMissing}
            onTurnOn={() => requestLspTrustPopover(sessionId)}
          />
          {children?.map((c) => (
            <CallsNode
              key={nodeId([...ancestors, decl], c.decl)}
              sessionId={sessionId}
              call={c}
              ancestors={[...ancestors, decl]}
              ancestorCalls={[...ancestorCalls, call]}
              direction={direction}
              active={active}
              languages={languages}
              globalEnabled={globalEnabled}
              couldShowTrustChipLanguageIds={couldShowTrustChipLanguageIds}
              preparing={preparing}
              expanded={expanded}
              toggleExpanded={toggleExpanded}
              onClickNode={onClickNode}
              selection={selection}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface Props {
  sessionId: number;
  /** `'outgoing'`: the Calls panel; `'incoming'`: the Usages panel (internal id `callers`; docs/design.md §12, §13). */
  direction?: CallsDirection;
  /** See `CallsNodeProps.active`. */
  active?: boolean;
  /** Reports the number of rows directly under the root (the panel header's count), or `null`
   * while there is none to show (loading, error, an empty state, no root). */
  onCount?: (count: number | null) => void;
}

export function CallsTree({ sessionId, direction = 'outgoing', active = true, onCount }: Props) {
  // `path`/`decl` selected as two separate primitives, not the whole
  // `selection` object (which also carries `scroll`/`nonce`) — re-clicking
  // the SAME target elsewhere (bumping `nonce` alone) must not re-render
  // this whole tree, especially while a `callsPin` means the root doesn't
  // even track the cursor at all.
  const t = useT();
  const lang = useAppStore((s) => s.language);
  const selectionPath = useAppStore((s) => s.selection.path);
  const selectionDecl = useAppStore((s) => s.selection.decl);
  // Each panel pins on its own (docs/design.md §12): `callsPin` for Calls, `callersPin` for Usages.
  const storedCallsPin = useAppStore((s) => s.callsPin);
  const storedCallersPin = useAppStore((s) => s.callersPin);
  const setStoredCallsPin = useAppStore((s) => s.setCallsPin);
  const setStoredCallersPin = useAppStore((s) => s.setCallersPin);
  const storedPin = direction === 'incoming' ? storedCallersPin : storedCallsPin;
  const setStoredPin = direction === 'incoming' ? setStoredCallersPin : setStoredCallsPin;
  // docs/design.md §28: a pin belongs to the scope it was made in (`null` =
  // the session's head, a SHA = a commit). One of another scope is ignored,
  // so head's and a commit's call trees never mix (the store also parks /
  // drops pins when the view or the commit changes).
  const scopeCommit = useDiffSource().commit;
  const scopedPin = storedPin !== null && storedPin.commit === scopeCommit ? storedPin : null;
  // The Usages panel can also be pinned to a position (an Option+click, docs/design.md §12): then
  // there is no declaration root, the tree is rooted at that position.
  const positionPin = scopedPin !== null && scopedPin.kind === 'position' ? scopedPin : null;
  const callsPin = scopedPin !== null && scopedPin.kind !== 'position' ? scopedPin : null;
  // The position root flashes once per Option+click (`pinUsagesAt`'s nonce), so a reader can tell the
  // panel updated, also for the same identifier again and when the panel opens because of the click
  // (the row mounts then). `scope` keeps a remount from flashing a nonce twice.
  const usagesPinNonce = useAppStore((s) => s.usagesPinNonce);
  const rootFlash = useFlash(direction === 'incoming' && positionPin !== null, usagesPinNonce, 'usages-root');
  const setCallsPin = (pin: { path: string; key: string } | null) =>
    setStoredPin(pin === null ? null : { ...pin, commit: scopeCommit });
  const selectDecl = useAppStore((s) => s.selectDecl);
  const openFullFile = useAppStore((s) => s.openFullFile);
  const requestPeek = useAppStore((s) => s.requestPeek);
  const { jumpTo, reveal } = useJumpTo(sessionId);
  const lspStatusQuery = useLspStatus(sessionId);
  // Issue #164 review "n1"/"n2": reads the SAME cache `DiffView.tsx`'s own
  // `useSetup()`/`useFiles()` calls do (TanStack Query dedupes by key), so
  // none of this adds a second network request — needed here only for
  // `couldShowTrustChipLanguageIds` (below).
  const setupQuery = useSetup();
  const filesQuery = useFiles(sessionId);
  const filePaths = useMemo(() => (filesQuery.data ?? []).map((f) => f.path), [filesQuery.data]);
  // Issue #245 stage 3 review "c1": which languages the footer's trust chip
  // could ACTUALLY show right now — `lib/lspTrustNotice.ts`'s
  // `couldShowLspTrustChipFor`, called once per
  // language (`lsp/status`'s own table) rather than per node, since neither
  // input it needs (`setupQuery.data`/`lspStatusQuery.data`/`filePaths`) is
  // node-specific. A language whose OWN server is missing/too_old never has
  // a trust chip (`untrustedLspLanguages`'s own "c4" gate, dismissed install
  // suggestion or not — Issue #164 review "n2"); ANOTHER language's install
  // suggestion no longer hides it (Issue #246 stage 3 review "m1": the
  // header shows an install chip and a trust chip side by side, so the
  // review "m4" session-wide check is gone). Every node below reads its OWN
  // `declLanguage`'s membership in this set, same per-node granularity the
  // pre-"m4" `isInstallMissing(setup, declLanguage)` had.
  const couldShowTrustChipLanguageIds = useMemo(() => {
    const languageIds = Object.keys(lspStatusQuery.data?.languages ?? {});
    return new Set(
      languageIds.filter((id) =>
        couldShowLspTrustChipFor(setupQuery.data, lspStatusQuery.data, filePaths, id),
      ),
    );
  }, [setupQuery.data, lspStatusQuery.data, filePaths]);

  // The root: the pin if set, else the cursor's own selected declaration
  // (docs/design.md §12).
  const root =
    positionPin !== null
      ? null
      : (callsPin ??
        (selectionPath !== null && selectionDecl !== null ? { path: selectionPath, key: selectionDecl } : null));
  const rootKey = positionPin
    ? `pos\u0000${positionPin.path}\u0000${positionPin.line}\u0000${positionPin.character}`
    : root
      ? `${root.path}\u0000${root.key}`
      : null;
  // The root row is highlighted like a node row when the cursor is on it (always, while unpinned).
  const rootCurrent = root !== null && selectionPath === root.path && selectionDecl === root.key;

  // The root's own live `DeclEntry` (viewed/status/name_span), from the
  // SAME `useFileDiff` cache the main diff and peeks read — see the
  // contract's own reasoning (same as `PeekPanel`'s header).
  const rootDiffQuery = useFileDiff(sessionId, root?.path);
  const rootEntry = root ? rootDiffQuery.data?.decls?.find((d) => d.key === root.key) : undefined;

  // Expand state is keyed by node id, reset whenever the ROOT changes
  // (docs/design.md §12: 根が変わったら空にする。ピン中は根が変わらない
  // ので残る) — adjusted during render, this codebase's
  // usual pattern for resetting local state off a derived value's identity
  // (e.g. SplitDiff.tsx's `prevRows`).
  // Issue #55: each panel (direction) keeps its own expansion — this component instance is
  // one panel, so the key is just the root.
  const treeKey = rootKey;
  const [prevTreeKey, setPrevTreeKey] = useState(treeKey);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  if (prevTreeKey !== treeKey) {
    setPrevTreeKey(treeKey);
    setExpanded(new Set());
  }
  function toggleExpanded(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // A node's click (the row minus its chevron — see `CallsNode`'s own
  // markup) always opens a peek chain, whether the declaration is in the diff
  // or not (2026-10-21: one rule instead of "jump in, peek out"), anchored at
  // the REAL call site inside the deepest in-diff ANCESTOR's body — never the
  // clicked row itself — docs/design.md §12 (`path`, root-first INCLUDING
  // the clicked node, is the whole route `CallsNode` walked to get here —
  // see `lib/callsTree.ts`'s `peekRequestForClick` for how it turns into
  // a chain). `!in_repo` never reaches the tree (`shownCalls`,
  // lib/callsTree.ts).
  function onClickNode(path: CallRef[]) {
    const clicked = path[path.length - 1].decl;
    if (!root && !positionPin) return;
    // Incoming (docs/design.md §12 "呼び出し元"): one card for the clicked caller,
    // anchored at the deepest in-diff node's name line — no call line to open from.
    const request =
      direction === 'incoming'
        ? // The rows are only rendered while `rootIdentity` is set (`rootIdentity && (...)` in the JSX below), so
          // a click always has it; the `null` is defensive. `resolved_line` is the root's name line.
          rootIdentity
          ? peekRequestForIncomingClick(
              root ? { ...root, line: rootIdentity.resolved_line } : positionRootAnchor,
              path,
            )
          : null
        : root
          ? peekRequestForClick(root, path)
          : null;
    if (!request) {
      // A position root whose declaration is not in the diff, with no in-diff ancestor on the
      // route, has no row to anchor a peek at: show the clicked place in the full-file pane
      // instead (the card's own range lit up, landing on the call line, as §36 does).
      if (positionPin) {
        const callLine = path[path.length - 1].from_ranges[0]?.start_line;
        const open = fullFileOpenOf(clicked, scopeCommit);
        openFullFile(callLine === undefined ? open : { ...open, line: callLine });
      }
      return; // Otherwise defensive only — see `peekRequestForClick`'s own doc.
    }
    // Review fix (2026-09-20, docs/design.md §12: 差分内の祖先 A が根でな
    // いなら selectDecl(A) の前に今の根を自動で 📌 する): when the deepest in-diff
    // ancestor A ISN'T the root, `selectDecl(A)` below moves the cursor to
    // A — and while the root is unpinned, `root` itself is DERIVED from the
    // cursor (`root = callsPin ?? {path: selectionPath, key: selectionDecl}`
    // above), so that same `selectDecl` call would re-root the tree at A,
    // collapsing the very subtree the reader just clicked into (everything
    // between the old root and A vanishes, since it's no longer an
    // ancestor of the new root at all). Pinning the CURRENT root first
    // keeps it in place — `root` stops tracking the cursor the instant this
    // runs, so `selectDecl(A)` right after only moves the durable cursor
    // bar, not the tree's own shape. The pin button lights up as a visible
    // side effect (reasonable: the reader's now relying on it to keep the
    // tree from following the cursor around) and can be undone with a
    // click, same as pinning it by hand. Already-pinned, or A being the
    // root itself (an ordinary within-the-window click), needs none of
    // this — `root` isn't going anywhere either way.
    if (root && !callsPin && (request.anchor.path !== root.path || request.anchor.key !== root.key)) {
      setCallsPin(root);
    }
    // `reveal`, not `jumpTo` — this only brings the anchor's own
    // `SplitDiff` into view (unhidden, uncollapsed) for the peek to appear
    // in; it doesn't belong in the jump history (docs/design.md §12:
    // selectDecl(A) は履歴に積まない), so this deliberately calls `selectDecl` itself afterward
    // rather than going through `jumpTo`. Anchors at `request.anchor`
    // (the deepest in-diff ancestor), not necessarily `root` itself.
    reveal(request.anchor.path, request.anchor.key);
    selectDecl(request.anchor.path, request.anchor.key);
    requestPeek(request.anchor, request.chain);
  }

  // `undefined` (not yet loaded) is its own state, distinct from `false` —
  // treated as "unknown", not "disabled", so the tree doesn't flash
  // "<Lang> language server is disabled" for the ordinary moment before
  // `lsp/status` has answered even once (the `enabled: false` condition is
  // about a REAL answer, not about the request still being in flight).
  // Belt and braces on top of `useCalls`'s own polling (queries.ts): the
  // moment ANY language in `lsp/status` says `ready` (Issue #40 stage 2:
  // there's no single top-level `state` any more, so this checks the whole
  // `languages` table, not just Go's), every calls / callers query that is sitting on
  // an error is asked again. Covers whatever the per-query interval can't
  // see — a 503 whose state was read before that language's server came
  // up, a request that fell into the server's own restart — without
  // depending on catching a transition (the previous, transition-only
  // version missed a `ready` that was already cached from before a
  // restart).
  const queryClient = useQueryClient();
  const languages = lspStatusQuery.data?.languages;
  // A STABLE key of every `ready` language's id, sorted and joined — not a
  // plain `.some(...)` boolean (review fix r1, 2026-09-26): a second
  // language becoming `ready` while another already is doesn't change a
  // boolean at all, so an effect keyed on that boolean alone would never
  // re-fire for it and that language's own still-erroring `calls` queries
  // would sit unretried until something else nudges them. Joining with a
  // separator no language id can contain (`,`) keeps this a proper
  // dependency: any change in WHICH languages are ready — including a
  // second one joining an already-ready first — changes the string.
  const readyLanguagesKey = Object.entries(languages ?? {})
    .filter(([, l]) => l.state === 'ready')
    .map(([id]) => id)
    .sort()
    .join(',');
  useEffect(() => {
    if (!readyLanguagesKey) return;
    // Only this panel's own kind (Calls and Callers are separate components now).
    // The Usages panel also asks `lsp/usages`.
    for (const kind of direction === 'incoming' ? ['callers', 'usages'] : ['calls']) {
      void queryClient.invalidateQueries({
        // Head's entries, or the commit's own (`keys.commitLsp*`, §28).
        queryKey:
          scopeCommit === null
            ? ['session', sessionId, 'lsp', kind]
            : ['commit', sessionId, scopeCommit, 'lsp', kind],
        predicate: (q) => q.state.status === 'error',
      });
    }
  }, [readyLanguagesKey, queryClient, sessionId, direction, scopeCommit]);
  const lspKnown = lspStatusQuery.data !== undefined;
  // Whether the root's own diff has actually loaded — while it hasn't (or
  // the root was found but has since dropped out of the diff entirely,
  // already explained by the root row's own "no longer in the diff" text
  // below), there's nothing yet to say about `name_span` either way, so
  // this skips `callsEmptyMessage`'s `nameSpanPresent` branch rather than
  // guessing `false` and showing "No calls for a deleted declaration" for
  // what might just be a still-loading root.
  const rootKnown = root !== null && rootDiffQuery.data !== undefined && rootEntry !== undefined;

  // The LSP language the ROOT's own path belongs to (docs/design.md §12,
  // Issue #40 stage 2) — `null` if none does, which `callsEmptyMessage`
  // turns into the "Calls are shown for <languages> declarations" message.
  // Every language `lsp/status` reports (sorted for stable wording) backs
  // that same message's copy.
  const rootLanguage = positionPin
    ? lspLanguageForPath(positionPin.path, languages)
    : root
      ? lspLanguageForPath(root.path, languages)
      : null;
  const rootLanguageStatus = rootLanguage ? languages?.[rootLanguage] : undefined;
  const supportedLanguages = Object.keys(languages ?? {});
  // Issue #293: `Turn on…` on the untrusted empty states (this one and the
  // two stale-error fallbacks) — clears Keep off and asks the header to open
  // the trust popover (`store.ts`'s `requestLspTrustPopover`).
  const requestLspTrustPopover = useAppStore((s) => s.requestLspTrustPopover);
  // Issue #245 stage 3 review "c1": the ROOT's own install-missing check —
  // see `CallsNodeProps.couldShowTrustChipLanguageIds`'s own doc for why
  // this needs to be per-language (keyed on `rootLanguage`).
  const rootInstallMissing = rootLanguage === null || !couldShowTrustChipLanguageIds.has(rootLanguage);

  const message =
    positionPin !== null
      ? !lspKnown
        ? null
        : callsEmptyMessage({
            hasRoot: true,
            nameSpanPresent: true,
            rootLanguage,
            supportedLanguages,
            // Any kind `lsp/usages` can be asked about: a position root is always asked that way.
            rootKind: 'var',
            direction,
            lspEnabled: (lspStatusQuery.data?.enabled ?? false) && (rootLanguageStatus?.enabled ?? false),
            lspState: rootLanguageStatus?.state ?? 'off',
            lspReason: rootLanguageStatus?.reason ?? null,
            installMissing: rootInstallMissing,
            lang,
            t,
          })
      : root === null
      ? callsEmptyMessage({
          hasRoot: false,
          nameSpanPresent: false,
          rootLanguage: null, // Never actually read — `hasRoot: false` returns first.
          supportedLanguages: [], // Never actually read — `hasRoot: false` returns first.
          rootKind: 'header', // Never actually read — `hasRoot: false` returns first.
          lspEnabled: false,
          lspState: 'off',
          lspReason: null,
          lang,
          t,
        })
      : !rootKnown || !lspKnown
        ? null // Root's diff, or the language server's own status, hasn't loaded yet — nothing to show yet either way.
        : callsEmptyMessage({
            hasRoot: true,
            nameSpanPresent: rootEntry.name_span !== null,
            rootLanguage,
            supportedLanguages,
            rootKind: rootEntry.kind,
            direction,
            // Both the global switch AND this language's own — either
            // being off means a request for this root would 503
            // (docs/design.md §8's `require_enabled`/`require_language_enabled`).
            lspEnabled: (lspStatusQuery.data?.enabled ?? false) && (rootLanguageStatus?.enabled ?? false),
            lspState: rootLanguageStatus?.state ?? 'off',
            lspReason: rootLanguageStatus?.reason ?? null,
            installMissing: rootInstallMissing,
            lang,
            t,
          });

  const rootIdentity: CallsIdentity | null = positionPin
    ? {
        path: positionPin.path,
        key: null,
        start_line: positionPin.line,
        is_definition_site: false,
        resolved_line: positionPin.line,
        resolved_char: positionPin.character,
      }
    : root && rootEntry?.name_span
      ? {
          path: root.path,
          key: root.key,
          // Never actually read: `nodeId`/`isRecursive` only fall back to
          // `start_line` for a KEY-LESS identity, and the root always has
          // a `key` (it's built from `selection.decl`/`callsPin`, both
          // always a real key). Just a placeholder to satisfy
          // `CallsIdentity`'s shape.
          start_line: 0,
          // The root is always a real declaration the reader selected
          // (never a nested callee `Calls` itself resolved) — `true`.
          is_definition_site: true,
          // The root's OWN name position (review fix r6, 2026-09-26: this
          // used to be a `0`/`0` placeholder — never actually WRONG, since
          // `isRecursive`'s position comparison only ever runs when the
          // OTHER side is nested, and a real nested descendant's
          // `resolved_line` is always a genuine 1-based line that could
          // never coincide with `0` — but using the root's real position
          // here is more direct and doesn't lean on that "0 never matches"
          // reasoning holding elsewhere: e.g. a top-level function `outer`
          // with an unsplit nested closure `helper` inside it — Calls
          // resolves a call INTO `helper` to the SAME covering unit
          // `outer` (`crates/lang` doesn't split nested functions, §4), so
          // a `helper` node can share `outer`'s own `key` with
          // `is_definition_site: false` and a real `resolved_line`/`char`
          // of its own — recursion detection against the root now compares
          // that against the root's ACTUAL name position, not a value that
          // merely happens to never collide.
          resolved_line: rootEntry.name_span.line,
          resolved_char: rootEntry.name_span.start_char,
        }
      : null;
  // The root's request (docs/design.md §12 "使用箇所"): by the root's kind, like each row's.
  // A position root is always asked `lsp/usages`, whatever kind the declaration there has.
  const rootSource = positionPin ? 'usages' : rootEntry ? callsSourceOf(direction, rootEntry.kind) : null;
  const queryPath = positionPin ? positionPin.path : root?.path;
  const queryLine = positionPin ? positionPin.line : rootEntry?.name_span?.line;
  const queryChar = positionPin ? positionPin.character : rootEntry?.name_span?.start_char;
  const rootCalleesQuery = useCalls(
    sessionId,
    queryPath,
    queryLine,
    queryChar,
    message === null && rootIdentity !== null && active && rootSource === 'calls',
  );
  const rootCallersQuery = useCallers(
    sessionId,
    queryPath,
    queryLine,
    queryChar,
    message === null && rootIdentity !== null && active && rootSource === 'callers',
  );
  const rootUsagesQuery = useUsages(
    sessionId,
    queryPath,
    queryLine,
    queryChar,
    message === null && rootIdentity !== null && active && rootSource === 'usages',
  );
  // An Option+click's pending mark ends when the Usages root answers (docs/design.md §10 "待っている間の印"):
  // the tree, the error, or a message in its place. `awaitUsagesRoot` set the mark after pinning.
  const awaitingUsagesSeq = useAppStore((s) => (s.pendingMark?.waitingUsages ? s.pendingMark.seq : null));
  // A root still preparing (503 starting / preparing) keeps waiting; the store gives it up after
  // `PENDING_PREPARING_TIMEOUT_MS` (`awaitUsagesRoot`).
  const usagesRootSettled =
    rootUsagesQuery.isSuccess || (rootUsagesQuery.isError && !isLspNotReadyError(rootUsagesQuery.error)) || message !== null;
  // A panel that is not shown (`active` false: the reader closed the sidebar or switched panels while the click waited) never asks the root, so it
  // would never answer: the mark ends at once instead of waiting out the insurance timer.
  useEffect(() => {
    if (awaitingUsagesSeq === null || direction !== 'incoming' || positionPin === null) return;
    if (active && !usagesRootSettled) return;
    useAppStore.getState().clearPendingMark(awaitingUsagesSeq);
  }, [awaitingUsagesSeq, direction, positionPin, usagesRootSettled, active]);
  const rootCallsQuery =
    rootSource === 'usages' ? rootUsagesQuery : rootSource === 'callers' ? rootCallersQuery : rootCalleesQuery;
  // The position root's resolved declaration (`target`): where a
  // click on the root row goes.
  const positionTarget = positionPin ? (rootUsagesQuery.data?.target ?? null) : null;
  // The declaration a peek from a position root anchors at, when that declaration is in the diff.
  const positionRootAnchor =
    positionPin && positionTarget && positionTarget.in_diff && positionTarget.key !== null
      ? { path: positionTarget.path, key: positionTarget.key, line: positionPin.line }
      : null;
  function onClickPositionRoot() {
    // Nothing to go by until the response names the declaration at the position.
    if (!positionPin || rootUsagesQuery.data === undefined) return;
    if (positionTarget && positionTarget.in_diff && positionTarget.key !== null) {
      jumpTo(positionTarget.path, positionTarget.key);
      return;
    }
    // Not in the diff: nothing to jump to or anchor a peek at, so show the place in the pane.
    openFullFile({ path: positionPin.path, line: positionPin.line, start: positionPin.line, end: positionPin.line, scope: scopeCommit });
  }
  const rootChildren = rootCallsQuery.data ? shownCalls(callsOf(rootCallsQuery.data)) : undefined;

  const shownCount = message === null && rootChildren !== undefined ? rootChildren.length : null;
  useEffect(() => {
    onCount?.(shownCount);
    return () => onCount?.(null);
  }, [shownCount, onCount]);

  return (
    <div className={styles.root}>
      <div className={styles.tree}>
        {positionPin && (
          // docs/design.md §12 「Option+クリックで根を指定する」: the root is a position, not a
          // declaration. Its name is the clicked text (`lsp/usages`' `target` is the unit around the
          // position, never narrowed to the name); `path:line` is the clicked place. No status badge
          // or ✓ / ! mark: they belong to the covering declaration, not to the clicked name. The
          // empty slot of the status badge is not kept, the name just starts at the chevron slot.
          <div
            className={`${styles.node} ${styles.positionRoot} ${rootFlash ? styles.rootFlash : ''}`}
            style={{ paddingLeft: 8 }}
          >
            <span className={styles.chevronSlot} aria-hidden />
            <button type="button" className={styles.nodeMain} onClick={onClickPositionRoot} title={positionPin.path}>
              <span className={styles.nodeName}>{positionPin.text}</span>
              <span className={styles.nodePath}>
                {lastSegments(positionPin.path, 2)}:{positionPin.line}
              </span>
            </button>
            <IconButton size={20} pressed stateInIcon label={t('diff.calls.unpinRoot')} onClick={() => setCallsPin(null)}>
              <PinIcon size={12} filled />
            </IconButton>
          </div>
        )}
        {root && (
          // Issue #56: the root is the tree's depth-0 row (no chevron: always expanded), shaped
          // like a child row; the pin button sits at its right end (a state, so always visible).
          <div
            className={`${styles.node} ${rootEntry && rootCurrent ? styles.current : ''}`}
            style={{ paddingLeft: 8 }}
          >
            <span className={styles.chevronSlot} aria-hidden />
            {rootEntry ? (
              <button
                type="button"
                className={styles.nodeMain}
                onClick={() => jumpTo(root.path, root.key)}
                title={root.path}
              >
                <DeclStatusBadge status={rootEntry.status} size="tree" />
                <span className={styles.nodeName}>{declDisplayName(rootEntry.name, rootEntry.kind, root.path)}</span>
                <span className={styles.nodePath}>
                  {lastSegments(root.path, 2)}
                  {rootEntry.name_span !== null && `:${rootEntry.name_span.line}`}
                </span>
                <DeclMark
                  status={rootEntry.status}
                  viewed={rootEntry.viewed}
                  changedSinceViewed={rootEntry.changed_since_viewed}
                />
              </button>
            ) : (
              // Only once the root's diff has loaded; while it is loading there is just the pin.
              <span className={styles.rootMissing}>
                {rootDiffQuery.data !== undefined && t('diff.peek.declGone')}
              </span>
            )}
            <IconButton
              size={20}
              pressed={callsPin !== null}
              stateInIcon
              label={callsPin ? t('diff.calls.unpinRoot') : t('diff.calls.pinRoot')}
              onClick={() => setCallsPin(callsPin ? null : { path: root.path, key: root.key })}
            >
              <PinIcon size={12} filled={callsPin !== null} />
            </IconButton>
          </div>
        )}
        {message ? (
          <EmptyMark
            text={message.text}
            title={message.title ?? undefined}
            icon={message.icon}
            action={
              message.turnOnLink
                ? { label: t('lsp.trust.turnOn'), onClick: () => requestLspTrustPopover(sessionId) }
                : undefined
            }
          />
        ) : (
          rootIdentity && (
            <>
              <CallsRootStatus
                query={rootCallsQuery}
                preparing={lspStatusQuery.data?.preparing === true}
                language={rootLanguage}
                incoming={direction === 'incoming'}
                installMissing={rootInstallMissing}
                onTurnOn={() => requestLspTrustPopover(sessionId)}
              />
              {/* A root that calls nothing in the repository (external
                  calls are dropped by `shownCalls`) gets the same mark as
                  the other empty states, not a blank panel (2026-09-20,
                  from the real app). */}
              {rootChildren?.length === 0 && <EmptyMark text={noCallsMessage(direction, t, rootSource)} />}
              {rootChildren?.map((c) => (
                <CallsNode
                  key={nodeId([rootIdentity], c.decl)}
                  sessionId={sessionId}
                  call={c}
                  ancestors={[rootIdentity]}
                  ancestorCalls={[]}
                  direction={direction}
                  active={active}
                  languages={languages}
                  globalEnabled={lspStatusQuery.data?.enabled === true}
                  couldShowTrustChipLanguageIds={couldShowTrustChipLanguageIds}
                  preparing={lspStatusQuery.data?.preparing === true}
                  expanded={expanded}
                  toggleExpanded={toggleExpanded}
                  onClickNode={onClickNode}
                  selection={{ path: selectionPath, decl: selectionDecl }}
                />
              ))}
            </>
          )
        )}
      </div>
    </div>
  );
}
