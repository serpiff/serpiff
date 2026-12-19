// Pure helpers for the Calls tab's tree (docs/design.md §12, "Calls"):
// node id generation, ancestor-recursion detection, and the empty-
// state message shown in place of the tree — kept framework-free (like
// `decls.ts`/`hideViewed.ts`) so they're unit-testable without React or a
// mounted query. `CallsTree.tsx` (the component) owns everything stateful:
// the expand `Set`, the `useCalls` fetches, and the actual row rendering.

import type { CallRef, DeclKind, LspCallersResponse, LspCallsResponse, LspState, LspUsagesResponse } from '../api/types';
import { formatList } from './list';
import { langDisplayName } from './langDisplayName';
import type { T } from '../i18n';
import { disabledReasonText, failedReasonText } from './lspUnavailableText';
import type { PeekChain } from './peekChain';
import { withChildOrigins } from './peekChain';

// Re-exported so `CallsTree.tsx`/this file's own tests can import it
// alongside `callsEmptyMessage` without a second import line — see its own
// doc in `langByExtension.ts` for why this must be exact-case, not
// `langByExtension(path) === id`.
export { lspLanguageForPath } from './langByExtension';

/** The bits of a `DeclRef` (or the pinned/followed root, which isn't one)
 * that node identity/recursion actually need — a plain shape rather than
 * `DeclRef` itself, so the root (which has no full `DeclRef` of its own,
 * just a `{ path, key }`) can be compared the same way as a real call
 * target. Field names deliberately match `DeclRef`'s own wire names
 * (snake_case) so a real `DeclRef`/`CallRef.decl` can be passed here
 * directly, unchanged — only the root (built by hand in `CallsTree.tsx`,
 * see `is_definition_site`'s own doc below) needs a literal. */
export interface CallsIdentity {
  path: string;
  /** `null` for a location the language server resolved that `lang::outline` doesn't
   * recognize as a declaration boundary — never expandable, and never
   * flagged as recursive either (there's no stable key to compare). */
  key: string | null;
  /** Only consulted when `key` is `null`, to make an id unique for a
   * key-less node at a given line (docs/design.md §12: "id = 祖先からの
   * (path, key ?? start_line)"). */
  start_line: number;
  /** Whether this identity's own position IS the covering declaration's own
   * name (`DeclRef.is_definition_site`) — `true` for the root (always a
   * real declaration the reader selected) and for an ordinary call target.
   * `false` for a callee nested inside a bigger declaration unit
   * `serpiff_lang` doesn't split any further (docs/design.md §12, Issue
   * #40 stage 3: a `.d.ts` `namespace`'s members, say) — several distinct
   * such callees share the exact same `key` (there is no finer one to
   * give them), so `key` alone can't tell them apart; see
   * `resolved_line`/`resolved_char`. */
  is_definition_site: boolean;
  /** The exact position this identity was resolved from
   * (`DeclRef.resolved_line`/`resolved_char`) — consulted only when either
   * side of a comparison has `is_definition_site: false`, to keep several
   * nested callees sharing the same enclosing `key` as distinct nodes that
   * expand independently (docs/design.md §12: three different callees in
   * the same unit stay three distinct nodes) rather than colliding into
   * one. For the root (always `is_definition_site: true`, so never itself
   * consulted this way — only ever read against a nested descendant that
   * happens to share its `key`), `CallsTree.tsx`'s own `rootIdentity` uses
   * `rootEntry.name_span`'s own line/char (review fix r6, 2026-09-26: this
   * used to be a `0`/`0` placeholder, which never actually produced a
   * wrong answer — a real nested descendant's `resolved_line` is always a
   * genuine 1-based line that could never coincide with `0` — but leaned on
   * that "0 never matches" reasoning holding elsewhere rather than just
   * using the root's real position, which is already at hand). */
  resolved_line: number;
  resolved_char: number;
}

/** One node's id-segment: `path` plus `key`, or `path` plus `start_line`
 * when there's no key — `\u0000` separates the two so a path/key pair can
 * never collide with a different path/line pair by string concatenation
 * alone (a path containing a literal `:` or `-`, say). A nested callee
 * (`!is_definition_site && key !== null` — docs/design.md §12, Issue #40
 * stage 3) additionally appends its own `resolved_line`/`resolved_char`:
 * without this, every callee sharing the same enclosing declaration unit
 * (`namespace React`'s `useRef`/`useState`/`useLayoutEffect`, say) would
 * collide on the SAME id — the same React key expand-state entry, and the
 * same React `key` prop on three separate rendered `<CallsNode>`s. */
function idSegment(decl: CallsIdentity): string {
  const nested = decl.key !== null && !decl.is_definition_site;
  const keyPart = decl.key ?? String(decl.start_line);
  const positionPart = nested ? `\u0000${decl.resolved_line}:${decl.resolved_char}` : '';
  return `${decl.path}\u0000${keyPart}${positionPart}`;
}

/**
 * A node's id, from every ancestor's own identity plus its own — the
 * `CallsTree` expand-state `Set<string>` key (docs/design.md §12: "id =
 * 祖先からの (path, key ?? start_line) を '/' で繋いだもの"). `ancestors` is
 * root-first, NOT including `decl` itself.
 */
export function nodeId(ancestors: CallsIdentity[], decl: CallsIdentity): string {
  return [...ancestors, decl].map(idSegment).join('/');
}

/**
 * Whether `decl` names the same declaration (`path` + `key`) as some
 * ancestor — a recursive call (docs/design.md §12: 祖先と同じ (path, key)。
 * 再帰。`↺` を添える), which renders with a
 * `↺` and no chevron rather than expand into a cycle. A key-less node (`key
 * === null`) is never flagged as recursive: there's no stable identity to
 * compare, and it's already unexpandable for that same reason (see
 * `CallsTree.tsx`'s own `canQuery`).
 *
 * A `path`/`key` match alone is NOT enough when either `decl` or the
 * matching ancestor is nested inside a bigger declaration unit (Issue #40
 * stage 3, same reasoning as `idSegment`): three different callees inside
 * `namespace React` all share the key `namespace:React`, but calling
 * `useState` from inside `useRef`'s own body (say) is not a cycle back to
 * `useRef` — so a match additionally requires `resolved_line`/
 * `resolved_char` to agree whenever either side isn't the declaration's own
 * definition site. An ordinary (non-nested) match, the common case, still
 * needs only `path`/`key`, exactly as before.
 */
export function isRecursive(ancestors: CallsIdentity[], decl: CallsIdentity): boolean {
  if (decl.key === null) return false;
  return ancestors.some((a) => {
    if (a.path !== decl.path || a.key !== decl.key) return false;
    if (a.is_definition_site && decl.is_definition_site) return true;
    return a.resolved_line === decl.resolved_line && a.resolved_char === decl.resolved_char;
  });
}

/** The message (and, for a failed language server, a tooltip) shown in
 * place of the tree — checked in docs/design.md §12's own order: no root at all,
 * then a root with nothing to query the language server about, then it
 * itself being unavailable. `null` means "show the tree" (none of the
 * above apply). */
export interface CallsTreeMessage {
  text: string;
  /** Tooltip text for a `failed` language server (`LspStatusResponse.reason`),
   * or `null`/`undefined` when there's nothing more to say. */
  title?: string | null;
  /** Issue #78: which of `EmptyMark`'s dedicated stills to show instead of the plain favicon — only
   * set for the no-root state (`sonar`, `docs/logo/generator/reactions.py`'s ping off the snout);
   * every other Calls empty/error state (`deleted` / header, non-callable kind, LSP disabled/failed,
   * "calls nothing in this repository") keeps the favicon, so `undefined` there. */
  icon?: 'sonar';
  /** Issue #293: `true` for the `untrusted` case when the header has a
   * trust row to open (everything except `installMissing`) —
   * `CallsTree.tsx` renders a small `Turn on…` link under `text` that
   * asks the footer to open the "⚠ N" list and its trust popover
   * (`store.ts`'s `requestLspTrustPopover`, docs/design.md §8 「Calls の
   * 空状態」). `undefined`/`false` for every other message. */
  turnOnLink?: boolean;
}

export { langDisplayName } from './langDisplayName';

/** `ids` (language ids, e.g. from `lsp/status`'s `languages` keys),
 * English-joined by display name ("Go and TypeScript", "Go, TypeScript,
 * and Rust") — `lib/list.ts`'s shared `formatList` (Issue
 * #245 stage 3 review "b3") so `callsEmptyMessage`'s copy scales to however
 * many languages the server reports without this file growing its own
 * list-grammar rules. `ids` is sorted first so the wording is stable
 * regardless of the server's own (unordered, `HashMap`-backed) key order. */
function formatLanguageList(ids: readonly string[], lang: string): string {
  return formatList([...ids].sort().map(langDisplayName), lang);
}

/** The `lspState === 'untrusted'` message — a plain `{ text, turnOnLink? }`
 * pair, structurally a `CallsTreeMessage` (no `title`/`icon`). Split out
 * from {@link callsEmptyMessage} (Issue #164 review "n1") so
 * `components/CallsTree/CallsTree.tsx`'s two STALE-cache error fallbacks
 * (`CallsStatusLine`/`CallsRootStatus`, review "b6") reach the exact same
 * decision `callsEmptyMessage` does when they hit a cached `untrusted`
 * error left over from just before a fresh `lsp/status` read revealed the
 * real reason — those two never call `callsEmptyMessage` itself (they
 * render from a `useCalls`/`useQuery` error, not from `lsp/status`
 * directly), so without this they'd silently drift from whatever
 * wording/action `callsEmptyMessage` settles on.
 *
 * Worded per language via `langDisplayName` (Issue #245 stage 3), keyed by
 * the language ID (review fix b5), not a display name.
 *
 * Issue #293 (docs/design.md §8 「Calls の空状態」): the text no longer
 * depends on Keep off — `Turn on…` clears it before opening the trust
 * popover, so both read the same. `installMissing` is the one exception:
 * the header then shows an install suggestion instead of a trust row
 * (`lib/headerNotices.ts`, review "n2"/"m4": the caller passes the SAME
 * session-wide condition the header itself checks), so there is nothing to
 * open and the message has no link. */
export function untrustedLspMessage(
  installMissing: boolean,
  languageId: string,
  t: T,
): { text: string; turnOnLink?: boolean } {
  const text = t('diff.calls.untrusted', { name: langDisplayName(languageId) });
  return installMissing ? { text } : { text, turnOnLink: true };
}

export function callsEmptyMessage(input: {
  /** Whether a root declaration is selected/pinned at all. */
  hasRoot: boolean;
  /** The root's own `name_span` being non-null — `false` for a `deleted`
   * declaration or the file header, neither of which the language server
   * can be asked about (docs/design.md §12: "`name_span` が `null` の
   * ノードは展開できない"). */
  nameSpanPresent: boolean;
  /** The LSP language `lspLanguageForPath` matched the root's own `path`
   * against (`lsp/status`'s `languages` key, e.g. `"go"`/`"typescript"`),
   * or `null` if none did — docs/design.md §12, Issue #40 stage 2: Calls
   * now follows the server's whole language table, not just Go. Checked
   * right after `nameSpanPresent` and before `rootKind`: a root whose
   * language isn't in the table at all (Markdown, Rust, ...) would
   * otherwise pass the `rootKind` check below and still get sent to a
   * language server that has nothing to say about it. */
  rootLanguage: string | null;
  /** Every language id `lsp/status` reports (`Object.keys(languages)`) —
   * used only to word `rootLanguage === null`'s message ("Calls are shown
   * for Go and TypeScript declarations"), so that copy always lists
   * whatever the server actually supports rather than a second hardcoded
   * list living here. */
  supportedLanguages: readonly string[];
  /** The root's own `kind` — docs/design.md §12, "関数でない宣言に Calls
   * を聞かない": `prepareCallHierarchy` only makes sense on something
   * callable (`'func'`/`'method'`); asking it about a `type`/`const`/`var`
   * came back as a JSON-RPC error (`"X is not a function"`, see
   * `crates/lsp`'s own `Error::Rejected`, docs/design.md §8).
   * Checked right after `nameSpanPresent`, not folded into it: a
   * `type`/`const`/`var` unit still HAS a real name span (it just isn't
   * callable), so it needs this separate check to be caught at all. */
  rootKind: DeclKind;
  /** Which tree this is (default `outgoing`): the incoming tree also shows the uses of a
   * type / constant / variable root (docs/design.md §12 "使用箇所"), with its own wording. */
  direction?: CallsDirection;
  lspEnabled: boolean;
  lspState: LspState;
  lspReason: string | null;
  /** Issue #164 review "n2", broadened in Issue #245 stage 3 review "m4":
   * whether the header bar is CURRENTLY showing an install suggestion chip
   * instead of a trust chip — SESSION-WIDE (`lib/lspSetupNotice.ts`'s
   * `missingLspLanguages(...).length > 0`, the same condition
   * `lib/headerNotices.ts` itself checks), not just whether `rootLanguage`'s
   * OWN server is missing/too_old — only consulted when `lspState ===
   * 'untrusted'`; ignored otherwise (see {@link untrustedLspMessage}'s own
   * doc). Defaults `false`. */
  installMissing?: boolean;
  /** The screen's language, for the wording and the list of languages. */
  lang: string;
  t: T;
}): CallsTreeMessage | null {
  const { t } = input;
  if (!input.hasRoot) return { text: t('diff.calls.selectDecl'), icon: 'sonar' };
  if (!input.nameSpanPresent) return { text: t('diff.calls.deleted') };
  if (input.rootLanguage === null) {
    return { text: t(input.direction === 'incoming' ? 'diff.calls.supportedUsages' : 'diff.calls.supported', { languages: formatLanguageList(input.supportedLanguages, input.lang) }) };
  }
  const direction = input.direction ?? 'outgoing';
  if (callsSourceOf(direction, input.rootKind) === null) {
    return { text: t(direction === 'incoming' ? 'diff.calls.usableOnly' : 'diff.calls.callableOnly') };
  }
  if (!input.lspEnabled) return { text: disabledReasonText(input.rootLanguage, t) };
  if (input.lspState === 'failed') return { text: failedReasonText(input.rootLanguage, t), title: input.lspReason };
  // docs/design.md §8 "信頼", Issue #164: an untrusted session never gets
  // queried at all (no process is ever spawned for it) — same "disable the
  // query" role `lspEnabled`/`failed` above already play. Issue #293: the
  // message offers `Turn on…`, which opens the header's trust popover.
  // Stage 3 (Issue #245): worded per language, not just Rust.
  if (input.lspState === 'untrusted') {
    // `rootLanguage` is never `null` here (the check above already
    // returned) — its own id picks this language's own wording
    // (see `untrustedLspMessage`'s own doc).
    return untrustedLspMessage(input.installMissing ?? false, input.rootLanguage, t);
  }
  return null;
}

/**
 * The calls the tree actually shows: only those into the repository.
 * `fmt.Println`, `sync.Mutex.Lock`, ... (`in_repo: false`) are left out
 * entirely (2026-09-20, from the real app: a row that can neither be
 * opened nor expanded said nothing a reviewer needed), and a declaration
 * whose every call is external counts as calling nothing, so it gets no
 * chevron either.
 */
export function shownCalls<T extends { decl: { in_repo: boolean } }>(to: readonly T[]): T[] {
  return to.filter((c) => c.decl.in_repo);
}

/**
 * Builds the `requestPeek` payload for a click on a Calls tree child
 * (in the diff or not: 2026-10-21) — docs/design.md §12: anchors the new peek chain at the
 * REAL call site inside the nearest in-diff ancestor's body, not just that
 * ancestor's first line (the earlier behavior, which always attached
 * one lone peek to the root's own first row).
 *
 * `path` is root-first, NOT including the root itself (`root` has no
 * `CallRef` of its own — it's just `{ path, key }`, see `CallsTree.tsx`'s
 * own `root`) but INCLUDING the clicked node as its last element —
 * `CallsTree.tsx` builds this as `[...ancestorCalls, call]` when a node is
 * clicked. Finds the deepest ancestor (searched root-to-leaf, so the LAST
 * match wins) that's `in_diff && key` — `root` itself always qualifies
 * (`CallsTree.tsx`'s own `root` is built from `selection.decl`/`callsPin`,
 * both already in this session's diff), so this always finds SOME anchor
 * — and turns everything from just after it through the clicked node into
 * a `PeekChain`: the first link opens directly at the anchor's own call
 * line (`fromLocalIndex: null` — same convention as a peek opened straight
 * from the main diff), and every link after that opens from its own
 * `from_ranges[0].start_line`, converted to a row index LOCAL to its
 * immediate parent's body (`PeekLink.fromLocalIndex`'s own meaning: the
 * parent's `decl.start_line` is line 0 of that body).
 *
 * Returns `null` only if `path` is empty, or some node's own `from_ranges`
 * is unexpectedly empty — the language server promises at least one per outgoing call
 * (`crates/lsp`'s own `CallTarget.from_ranges` doc), so this is a purely
 * defensive fallback, never expected to actually trigger.
 *
 * `fromLocalIndex` (`line - parent.start_line`) stays correct for a NESTED
 * parent too (docs/design.md §12, Issue #40 stage 3): the `calls` route
 * gives a nested callee's `decl.start_line`/`end_line` as ITS OWN full
 * declaration range (`CallTarget.location`, `crates/server/src/routes/lsp.rs`'s
 * `calls`), not the enclosing unit's — the same range `from_ranges[0]`'s own
 * call site is guaranteed to fall inside (an outgoing call's "from" range is
 * always somewhere inside the caller's own body), so this arithmetic needs
 * no special-casing for the nested case at all.
 */
export function peekRequestForClick(
  root: { path: string; key: string },
  path: CallRef[],
): { anchor: { path: string; key: string; line: number }; chain: PeekChain } | null {
  if (path.length === 0) return null;

  let anchor = root;
  let anchorPathIndex = -1; // `-1` means `anchor` is `root` itself; else an index into `path`.
  for (let i = 0; i < path.length - 1; i++) {
    const d = path[i].decl;
    if (d.in_diff && d.key !== null) {
      anchor = { path: d.path, key: d.key };
      anchorPathIndex = i;
    }
  }

  const firstLink = path[anchorPathIndex + 1];
  const callLine = firstLink.from_ranges[0]?.start_line;
  if (callLine === undefined) return null;

  const siteOf = (c: CallRef) => (c.from_ranges.length > 0 ? { siteMarks: c.from_ranges } : {});
  const chain: PeekChain = [{ decl: firstLink.decl, fromLocalIndex: null, ...siteOf(firstLink) }];
  for (let i = anchorPathIndex + 2; i < path.length; i++) {
    const parent = path[i - 1].decl;
    const line = path[i].from_ranges[0]?.start_line;
    if (line === undefined) return null;
    chain.push({ decl: path[i].decl, fromLocalIndex: line - parent.start_line, ...siteOf(path[i]) });
  }
  return { anchor: { path: anchor.path, key: anchor.key, line: callLine }, chain: withChildOrigins(chain) };
}

/** Which way a Calls-style tree reads (docs/design.md §12: the Calls and Callers panels): the
 * declarations the root calls (`outgoing`, `lsp/calls`) or the ones that call
 * it (`incoming`, `lsp/callers`). */
export type CallsDirection = 'outgoing' | 'incoming';

/** The `CallRef`s of either direction's response — `to` for `lsp/calls`,
 * `callers` for `lsp/callers` — so the tree builds children the same way for both. */
export function callsOf(data: LspCallsResponse | LspCallersResponse | LspUsagesResponse): CallRef[] {
  if ('callers' in data) return data.callers;
  if ('usages' in data) return data.usages;
  return data.to;
}

/** The kinds a Usages root (or row) is asked `lsp/usages` for (docs/design.md §12 "使用箇所"):
 * the declarations other code refers to by name but that are not called. `impl` / `extension`
 * (their name is another type) and the structural kinds (`header`, `use`, `mod`, ...) are left out. */
const USAGES_KINDS: ReadonlySet<DeclKind> = new Set<DeclKind>([
  'const',
  'var',
  'type',
  'class',
  'struct',
  'interface',
  'enum',
  'trait',
  'protocol',
  'actor',
  'union',
  'delegate',
  'property',
]);

/** What a tree asks the server for a declaration: see {@link callsSourceOf}. */
export type CallsSource = 'calls' | 'callers' | 'usages';

/** What a tree asks the server for a declaration of this kind: `calls` (outgoing tree, `func` /
 * `method`), `callers` (incoming tree, `func` / `method`), `usages` (incoming tree, a kind in
 * {@link USAGES_KINDS}), or `null` — nothing is asked and the row has no children. */
export function callsSourceOf(direction: CallsDirection, kind: DeclKind | null): CallsSource | null {
  if (kind === 'func' || kind === 'method') return direction === 'incoming' ? 'callers' : 'calls';
  if (direction === 'incoming' && kind !== null && USAGES_KINDS.has(kind)) return 'usages';
  return null;
}

/** The message under a root none of whose in-repo calls exist (external calls are
 * dropped by {@link shownCalls}), per direction. */
export function noCallsMessage(direction: CallsDirection, t: T, source?: CallsSource | null): string {
  if (source === 'usages') return t('diff.calls.noUsages');
  return t(direction === 'incoming' ? 'diff.calls.noCallers' : 'diff.calls.noCalls');
}

/** The row label of a node. `decl.name`, else the language server's own `name`;
 * and when neither is readable — the file's `header` unit, which the server
 * gives an empty name (a TypeScript file's top-level import line calling the
 * root, docs/design.md §12 "ヘッダー単位") — the file name (the path's last
 * segment), the only thing that says which file it is. */
export function callLabel(call: CallRef): string {
  return declDisplayName(call.decl.name || call.name, call.decl.kind, call.decl.path);
}

/** The shared rule behind a row's name (a node's and the root row's): `name` unless the
 * unit is a `header` or the name is empty, in which case the file's name (the path's last
 * segment). */
export function declDisplayName(name: string | null | undefined, kind: string | null, path: string): string {
  if (kind !== 'header' && name) return name;
  return path.split('/').pop() || path;
}

/**
 * The `requestPeek` payload for a click on a child node (in the diff or not) of the INCOMING
 * tree — docs/design.md §12 "呼び出し元（incoming）": ONE card, the clicked
 * caller (`chain` of length 1, `fromLocalIndex: null`). Unlike
 * {@link peekRequestForClick} there is no call line to open from: an ancestor
 * is what the child calls, so the anchor is the name line of the deepest node
 * on the route that is in the diff (`path` is root-first, NOT including
 * `root`, INCLUDING the clicked node; the clicked node itself is never the
 * anchor). `root.line` is the root's own name line, the anchor when no
 * ancestor is in the diff. `root` is `null` for a Usages root that is a position outside the diff
 * (docs/design.md §12 「Option+クリックで根を指定する」): then, with no in-diff ancestor either, there is
 * nothing to anchor at and the result is `null`, as it is for an empty `path`.
 */
export function peekRequestForIncomingClick(
  root: { path: string; key: string; line: number } | null,
  path: CallRef[],
): { anchor: { path: string; key: string; line: number }; chain: PeekChain } | null {
  if (path.length === 0) return null;
  let anchor: { path: string; key: string; line: number } | null = root && { path: root.path, key: root.key, line: root.line };
  for (let i = 0; i < path.length - 1; i++) {
    const d = path[i].decl;
    if (d.in_diff && d.key !== null) anchor = { path: d.path, key: d.key, line: d.name_span?.line ?? d.start_line };
  }
  if (anchor === null) return null;
  // `callLine`: where the card lands and what its header shows — the clicked caller's call line
  // (`from_ranges[0]`, a position in the caller's own file, i.e. inside the card).
  const clicked = path[path.length - 1];
  const callLine = clicked.from_ranges[0]?.start_line ?? null;
  // `marks`: the use sites inside the clicked caller's own card.
  const marks = clicked.from_ranges.length > 0 ? clicked.from_ranges : undefined;
  return { anchor, chain: [{ decl: clicked.decl, fromLocalIndex: null, callLine, ...(marks && { marks }) }] };
}

/**
 * The line a Calls tree row shows after its path (`:line`) — the line a click on the row goes
 * to (docs/design.md §12): incoming, the call line inside the caller (`from_ranges[0]`);
 * outgoing, the callee's name line (`resolved_line`). `null` when there is none: no call
 * range, or a `header` unit (no name line of its own).
 */
export function callLineOf(call: CallRef, direction: CallsDirection): number | null {
  if (direction === 'incoming') return call.from_ranges[0]?.start_line ?? null;
  const { decl } = call;
  return decl.kind !== 'header' && decl.resolved_line > 0 ? decl.resolved_line : null;
}
