import { describe, expect, it } from 'vitest';

import type { CallRef, DeclRef } from '../api/types';
import {
  callLabel,
  callsEmptyMessage as callsEmptyMessageIn,
  callsOf,
  callsSourceOf,
  declDisplayName,
  isRecursive,
  langDisplayName,
  nodeId,
  noCallsMessage,
  peekRequestForClick,
  callLineOf,
  peekRequestForIncomingClick,
  shownCalls,
  untrustedLspMessage,
  type CallsIdentity,
} from './callsTree';
import { sameChain, type PeekChain } from './peekChain';
import { translator } from '../i18n';

const tEn = translator('en');

/** `callsEmptyMessage` in English. */
const callsEmptyMessage = (input: Omit<Parameters<typeof callsEmptyMessageIn>[0], 'lang' | 't'>) =>
  callsEmptyMessageIn({ ...input, lang: 'en', t: tEn });

function ident(
  path: string,
  key: string | null,
  start_line = 1,
  overrides: Partial<Pick<CallsIdentity, 'is_definition_site' | 'resolved_line' | 'resolved_char'>> = {},
): CallsIdentity {
  return { path, key, start_line, is_definition_site: true, resolved_line: 0, resolved_char: 0, ...overrides };
}

describe('nodeId', () => {
  it('joins ancestor and own identities with /', () => {
    const root = ident('probe/uses.go', 'func:Uses');
    const child = ident('probe/decls.go', 'method:Talky.One');
    expect(nodeId([root], child)).toBe('probe/uses.go\u0000func:Uses/probe/decls.go\u0000method:Talky.One');
  });

  it('is just the own identity with no ancestors', () => {
    const root = ident('probe/uses.go', 'func:Uses');
    expect(nodeId([], root)).toBe('probe/uses.go\u0000func:Uses');
  });

  it('falls back to start_line for a key-less node', () => {
    const node = ident('probe/uses.go', null, 42);
    expect(nodeId([], node)).toBe('probe/uses.go\u000042');
  });

  it('two nodes at the same (path, key) under different ancestors get different ids', () => {
    const a = ident('a.go', 'func:A');
    const b = ident('b.go', 'func:B');
    const shared = ident('shared.go', 'func:Shared');
    expect(nodeId([a], shared)).not.toBe(nodeId([b], shared));
  });
});

describe('isRecursive', () => {
  it('is false with no ancestors', () => {
    expect(isRecursive([], ident('a.go', 'func:A'))).toBe(false);
  });

  it('is true when an ancestor shares the same (path, key)', () => {
    const a = ident('a.go', 'func:A');
    expect(isRecursive([a, ident('b.go', 'func:B')], ident('a.go', 'func:A'))).toBe(true);
  });

  it('is false for a same-named function in a different file', () => {
    const a = ident('a.go', 'func:A');
    expect(isRecursive([a], ident('other.go', 'func:A'))).toBe(false);
  });

  it('is always false for a key-less node, even at the exact same path/line', () => {
    const a = ident('a.go', null, 10);
    expect(isRecursive([a], ident('a.go', null, 10))).toBe(false);
  });

  // docs/design.md §12, Issue #40 stage 3 ("入れ子になった呼び出し先"):
  // several callees nested inside the same bigger declaration unit (a
  // `.d.ts` `namespace`'s members, say) share the SAME `key` — a plain
  // `(path, key)` match alone would wrongly flag one calling another as
  // recursive.
  it('is NOT recursive for two different nested callees sharing the same enclosing key', () => {
    const useRef = ident('react.d.ts', 'namespace:React', 1, {
      is_definition_site: false,
      resolved_line: 10,
      resolved_char: 2,
    });
    const useState = ident('react.d.ts', 'namespace:React', 1, {
      is_definition_site: false,
      resolved_line: 20,
      resolved_char: 2,
    });
    expect(isRecursive([useRef], useState)).toBe(false);
  });

  it('IS recursive for the exact same nested callee reappearing (same key AND same resolved position)', () => {
    const useRef = ident('react.d.ts', 'namespace:React', 1, {
      is_definition_site: false,
      resolved_line: 10,
      resolved_char: 2,
    });
    const sameUseRefAgain = ident('react.d.ts', 'namespace:React', 1, {
      is_definition_site: false,
      resolved_line: 10,
      resolved_char: 2,
    });
    expect(isRecursive([useRef], sameUseRefAgain)).toBe(true);
  });
});

describe('nodeId — Issue #40 stage 3, nested callees', () => {
  it('gives two different nested callees under the same enclosing key distinct ids', () => {
    const useRef = ident('react.d.ts', 'namespace:React', 1, {
      is_definition_site: false,
      resolved_line: 10,
      resolved_char: 2,
    });
    const useState = ident('react.d.ts', 'namespace:React', 1, {
      is_definition_site: false,
      resolved_line: 20,
      resolved_char: 2,
    });
    expect(nodeId([], useRef)).not.toBe(nodeId([], useState));
  });

  it('leaves an ORDINARY (non-nested) node id unaffected — no position suffix', () => {
    const node = ident('probe/uses.go', 'func:Uses');
    expect(nodeId([], node)).toBe('probe/uses.go\u0000func:Uses');
  });
});

describe('callsEmptyMessage', () => {
  const ready = { lspEnabled: true, lspState: 'ready' as const, lspReason: null };
  const supportedLanguages = ['go', 'typescript'];
  // `rootLanguage: 'rust'` (not 'go'): several tests below exercise the
  // `untrusted` state, whose wording is keyed on the ACTUAL language name
  // (Issue #245 stage 3, `untrustedLspMessage`'s own `languageId` param) —
  // Rust is the language those tests' expected Rust-specific copy makes
  // sense for; the dedicated `untrustedLspMessage` describe block below
  // covers Kotlin's own wording directly.
  const callable = { rootLanguage: 'rust', supportedLanguages, rootKind: 'func' as const };

  it('asks to select a declaration when there is no root, with the sonar icon (Issue #78)', () => {
    expect(callsEmptyMessage({ hasRoot: false, nameSpanPresent: true, ...callable, ...ready })).toEqual({
      text: 'Select a declaration (n / p)',
      icon: 'sonar',
    });
  });

  it('reports no calls for a deleted declaration (name_span null) before checking lsp state', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: false,
        ...callable,
        lspEnabled: false,
        lspState: 'failed',
        lspReason: 'x',
      }),
    ).toEqual({ text: 'No calls for a deleted declaration' });
  });

  // docs/design.md §12, Issue #40 stage 2: any language server understands
  // its own language, so a root whose path matches NO entry in `lsp/status`'s
  // `languages` table (Markdown, Rust, ...) is rejected, even when its own
  // `kind` happens to be `func`/`method`.
  it('reports the supported-languages message when the root matches no language, before checking rootKind, built from supportedLanguages', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: null,
        supportedLanguages,
        rootKind: 'func',
        ...ready,
      }),
    ).toEqual({ text: 'Calls are shown for Go and TypeScript declarations' });
  });

  it('lists supportedLanguages in a stable, sorted order regardless of input order', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: null,
        supportedLanguages: ['typescript', 'go'],
        rootKind: 'func',
        ...ready,
      }),
    ).toEqual({ text: 'Calls are shown for Go and TypeScript declarations' });
  });

  it('does not report the unsupported-language message for a Go root', () => {
    expect(callsEmptyMessage({ hasRoot: true, nameSpanPresent: true, ...callable, ...ready })).toBe(null);
  });

  it('does not report the unsupported-language message for a TypeScript root', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: 'typescript',
        supportedLanguages,
        rootKind: 'func',
        ...ready,
      }),
    ).toBe(null);
  });

  // docs/design.md §12, "関数でない宣言に Calls を聞かない".
  it('reports calls are shown for functions and methods when the root is a type/const/var/header', () => {
    for (const kind of ['type', 'const', 'var', 'header'] as const) {
      expect(
        callsEmptyMessage({ hasRoot: true, nameSpanPresent: true, rootLanguage: 'go', supportedLanguages, rootKind: kind, ...ready }),
      ).toEqual({
        text: 'Calls are shown for functions and methods',
      });
    }
  });

  it('does not report the non-callable message for func or method', () => {
    expect(
      callsEmptyMessage({ hasRoot: true, nameSpanPresent: true, rootLanguage: 'go', supportedLanguages, rootKind: 'func', ...ready }),
    ).toBe(null);
    expect(
      callsEmptyMessage({ hasRoot: true, nameSpanPresent: true, rootLanguage: 'go', supportedLanguages, rootKind: 'method', ...ready }),
    ).toBe(null);
  });

  it('checks nameSpanPresent before rootKind: a deleted declaration is reported even when rootKind would also disqualify it', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: false,
        rootLanguage: 'go',
        supportedLanguages,
        rootKind: 'type',
        ...ready,
      }),
    ).toEqual({ text: 'No calls for a deleted declaration' });
  });

  it('checks rootKind before the language server checks', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: 'go',
        supportedLanguages,
        rootKind: 'type',
        lspEnabled: false,
        lspState: 'off',
        lspReason: null,
      }),
    ).toEqual({ text: 'Calls are shown for functions and methods' });
  });

  it('reports the language server disabled', () => {
    expect(
      callsEmptyMessage({ hasRoot: true, nameSpanPresent: true, ...callable, lspEnabled: false, lspState: 'off', lspReason: null }),
    ).toEqual({
      text: 'Rust language server is disabled',
    });
  });

  it('reports the language server failed, with its reason as a tooltip', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        ...callable,
        lspEnabled: true,
        lspState: 'failed',
        lspReason: 'gopls not found',
      }),
    ).toEqual({ text: 'Rust language server failed', title: 'gopls not found' });
  });

  // docs/design.md §8 "信頼", Issue #164: an untrusted Rust session never
  // gets queried at all — same "disable the query" role as `failed`.
  // Issue #293: `Turn on…` replaces both the "trust this PR from the header"
  // wording and `Show trust options`, so Keep off no longer changes the text.
  it('offers `Turn on…` for an untrusted session', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        ...callable,
        lspEnabled: true,
        lspState: 'untrusted',
        lspReason: null,
      }),
    ).toEqual({ text: 'Rust features are off for this PR.', turnOnLink: true });
  });

  // Issue #164 review "n2": the header shows the INSTALL suggestion chip,
  // not any trust chip, while the language server itself is missing/too_old
  // (c4) — this message must not send the reader looking for a "trust"
  // control that isn't there.
  it('has no `Turn on…` when the language server is missing per setup', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        ...callable,
        lspEnabled: true,
        lspState: 'untrusted',
        lspReason: null,
        installMissing: true,
      }),
    ).toEqual({ text: 'Rust features are off for this PR.' });
  });

  // Issue #245 stage 3: Kotlin reaches `untrusted` with its OWN wording now
  // (the header chip/popover exist for it too), not Rust's copy.
  it('names Kotlin, not Rust, for an untrusted Kotlin root', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: 'kotlin',
        supportedLanguages,
        rootKind: 'func',
        lspEnabled: true,
        lspState: 'untrusted',
        lspReason: null,
      }),
    ).toEqual({ text: 'Kotlin features are off for this PR.', turnOnLink: true });
  });

  // Issue #269: Java's wording follows the same formula.
  it('names Java for an untrusted Java root', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: 'java',
        supportedLanguages,
        rootKind: 'method',
        lspEnabled: true,
        lspState: 'untrusted',
        lspReason: null,
      }),
    ).toEqual({ text: 'Java features are off for this PR.', turnOnLink: true });
  });

  // Issue #335: C#'s wording follows the same formula.
  it('names C# for an untrusted C# root', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: 'csharp',
        supportedLanguages,
        rootKind: 'method',
        lspEnabled: true,
        lspState: 'untrusted',
        lspReason: null,
      }),
    ).toEqual({ text: 'C# features are off for this PR.', turnOnLink: true });
  });

  // Issues #334 and #336: C/C++'s wording follows the same formula, with "C/C++" spelled out.
  it('names C/C++ for an untrusted C++ root', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: 'cpp',
        supportedLanguages,
        rootKind: 'method',
        lspEnabled: true,
        lspState: 'untrusted',
        lspReason: null,
      }),
    ).toEqual({ text: 'C/C++ features are off for this PR.', turnOnLink: true });
  });

  // Issue #245 stage 3 review "m4": `installMissing` is now the SESSION-WIDE
  // "is the header showing an install suggestion instead of any trust chip"
  // condition (`CallsTree.tsx`'s own `headerShowsInstallNotice`,
  // `lib/lspSetupNotice.ts`'s `missingLspLanguages(...).length > 0` — the
  // exact same check `headerNotices.ts` itself makes), not "is THIS root's
  // OWN language missing". A Kotlin root must read the plain, action-less
  // message here even though it's RUST whose install suggestion is what's
  // actually occupying the header (both untrusted, only Rust uninstalled) —
  // offering `Turn on…` would send the reader
  // looking for a Kotlin trust chip that was never shown at all (the header
  // shows at most one LSP chip, and Rust's install suggestion won).
  it('reads as plain/action-less for an untrusted Kotlin root when a DIFFERENT language (Rust) is what the header install chip is about', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        rootLanguage: 'kotlin',
        supportedLanguages,
        rootKind: 'func',
        lspEnabled: true,
        lspState: 'untrusted',
        lspReason: null,
        installMissing: true,
      }),
    ).toEqual({ text: 'Kotlin features are off for this PR.' });
  });

  it('ignores installMissing for every state other than untrusted', () => {
    expect(
      callsEmptyMessage({
        hasRoot: true,
        nameSpanPresent: true,
        ...callable,
        lspEnabled: true,
        lspState: 'failed',
        lspReason: 'gopls not found',
        installMissing: true,
      }),
    ).toEqual({ text: 'Rust language server failed', title: 'gopls not found' });
  });

  it('returns null (show the tree) once a root, name_span, a callable kind, and a usable language server all line up', () => {
    expect(callsEmptyMessage({ hasRoot: true, nameSpanPresent: true, ...callable, ...ready })).toBe(null);
    expect(
      callsEmptyMessage({ hasRoot: true, nameSpanPresent: true, ...callable, lspEnabled: true, lspState: 'starting', lspReason: null }),
    ).toBe(null);
  });
});

// Issue #164 review "n1"/"n2": exercised directly (not just through
// `callsEmptyMessage` above) since `components/CallsTree/CallsTree.tsx`'s
// two stale-cache fallbacks (`CallsStatusLine`/`CallsRootStatus`) call this
// themselves.
describe('langDisplayName', () => {
  it('names the languages of the LSP table (Issue #333: Python)', () => {
    expect(langDisplayName('go')).toBe('Go');
    expect(langDisplayName('csharp')).toBe('C#');
    expect(langDisplayName('python')).toBe('Python');
    expect(langDisplayName('perl')).toBe('Perl');
  });
});

describe('untrustedLspMessage', () => {
  it('offers `Turn on…` when the server is installed', () => {
    expect(untrustedLspMessage(false, 'rust', tEn)).toEqual({ text: 'Rust features are off for this PR.', turnOnLink: true });
  });

  it('drops the link when the server is missing/too_old (no trust row to open)', () => {
    expect(untrustedLspMessage(true, 'rust', tEn)).toEqual({ text: 'Rust features are off for this PR.' });
  });

  // Review fix b5: branches on the language ID (`'kotlin'`), not a display name.
  it('gives Kotlin the same wording as Rust, under its own name', () => {
    expect(untrustedLspMessage(false, 'kotlin', tEn)).toEqual({
      text: 'Kotlin features are off for this PR.',
      turnOnLink: true,
    });
    expect(untrustedLspMessage(true, 'kotlin', tEn)).toEqual({ text: 'Kotlin features are off for this PR.' });
  });
});

// `lspLanguageForPath` itself is now defined in (and tested by)
// `langByExtension.ts` / `langByExtension.test.ts` — re-exported here only
// for `CallsTree.tsx`'s convenience (see this file's own `callsTree.ts`
// import).

describe('shownCalls', () => {
  it('keeps only in-repo targets, in order', () => {
    const to = [
      { decl: { in_repo: false }, name: 'Println' },
      { decl: { in_repo: true }, name: 'One' },
      { decl: { in_repo: false }, name: 'Lock' },
      { decl: { in_repo: true }, name: 'Put' },
    ];
    expect(shownCalls(to).map((c) => c.name)).toEqual(['One', 'Put']);
  });

  it('is empty when every call is external', () => {
    expect(shownCalls([{ decl: { in_repo: false } }, { decl: { in_repo: false } }])).toEqual([]);
  });
});

function declRef(overrides: Partial<DeclRef> = {}): DeclRef {
  return {
    path: 'a.go',
    key: 'func:A',
    name: 'A',
    kind: 'func',
    start_line: 10,
    end_line: 20,
    in_repo: true,
    in_diff: false,
    status: null,
    viewed: null,
    changed_since_viewed: null,
    // `true` by default (an ORDINARY, non-nested declaration — the common
    // case every `peekRequestForClick` test below exercises); the Issue #40
    // stage 3 "nested callee" tests further down override this to `false`.
    is_definition_site: true,
    name_span: null,
    resolved_line: 10,
    resolved_char: 0,
    narrowed: false,
    head_end_line: null,
    ...overrides,
  };
}

/** A `CallRef` whose one call site is `line` — every test here only ever
 * needs `from_ranges[0].start_line`, so the other three `CharRange` fields
 * are filler. */
function callRef(decl: DeclRef, name: string, line: number): CallRef {
  return {
    decl,
    name,
    from_ranges: [{ start_line: line, start_character: 0, end_line: line, end_character: 1 }],
  };
}

/** `req` without the highlight marks (`PeekLink.marks` / `siteMarks`), which the tests of the
 * anchor and the chain's shape do not look at; the marks have their own tests below. */
function noMarks<R extends { chain: PeekChain } | null>(req: R): R {
  if (!req) return req;
  return { ...req, chain: req.chain.map(({ marks: _m, siteMarks: _h, ...rest }) => rest) };
}

describe('peekRequestForClick', () => {
  const root = { path: 'root.go', key: 'func:Root' };

  it('returns null for an empty path', () => {
    expect(peekRequestForClick(root, [])).toBe(null);
  });

  it('anchors directly at root when the clicked node is its immediate child', () => {
    const clicked = declRef({ path: 'b.go', key: null, in_diff: false });
    const path = [callRef(clicked, 'B', 42)];
    expect(noMarks(peekRequestForClick(root, path))).toEqual({
      anchor: { path: root.path, key: root.key, line: 42 },
      chain: [{ decl: clicked, fromLocalIndex: null }],
    });
  });

  it('anchors at the deepest in-diff ancestor, not the root, when one exists', () => {
    const mid = declRef({ path: 'mid.go', key: 'func:Mid', in_diff: true, start_line: 100 });
    const leaf = declRef({ path: 'leaf.go', key: null, in_diff: false });
    // root -> mid (in_diff, called at root's line 5) -> leaf (called at mid's line 107)
    const path = [callRef(mid, 'Mid', 5), callRef(leaf, 'Leaf', 107)];
    expect(noMarks(peekRequestForClick(root, path))).toEqual({
      anchor: { path: mid.path, key: mid.key, line: 107 },
      chain: [{ decl: leaf, fromLocalIndex: null }],
    });
  });

  it('picks the DEEPEST in-diff ancestor when more than one qualifies', () => {
    const mid1 = declRef({ path: 'mid1.go', key: 'func:Mid1', in_diff: true, start_line: 100 });
    const mid2 = declRef({ path: 'mid2.go', key: 'func:Mid2', in_diff: true, start_line: 200 });
    const leaf = declRef({ path: 'leaf.go', key: null, in_diff: false });
    const path = [callRef(mid1, 'Mid1', 5), callRef(mid2, 'Mid2', 105), callRef(leaf, 'Leaf', 207)];
    expect(noMarks(peekRequestForClick(root, path))).toEqual({
      anchor: { path: mid2.path, key: mid2.key, line: 207 },
      chain: [{ decl: leaf, fromLocalIndex: null }],
    });
  });

  it('builds a multi-link chain with each link fromLocalIndex relative to its own parent', () => {
    const n1 = declRef({ path: 'n1.go', key: null, in_diff: false, start_line: 50 });
    const n2 = declRef({ path: 'n2.go', key: null, in_diff: false, start_line: 300 });
    const n3 = declRef({ path: 'n3.go', key: null, in_diff: false });
    // root (no in-diff ancestor along the path) -> n1 (root's line 5) ->
    // n2 (n1's line 53, i.e. local index 3) -> n3 (n2's line 309, local 9).
    const path = [callRef(n1, 'N1', 5), callRef(n2, 'N2', 53), callRef(n3, 'N3', 309)];
    expect(noMarks(peekRequestForClick(root, path))).toEqual({
      anchor: { path: root.path, key: root.key, line: 5 },
      chain: [
        { decl: n1, fromLocalIndex: null, bodyInclude: { lo: 3, hi: 3 } },
        { decl: n2, fromLocalIndex: 3, bodyInclude: { lo: 9, hi: 9 } },
        { decl: n3, fromLocalIndex: 9 },
      ],
    });
  });

  it('does not treat the clicked node itself as a candidate anchor even when it is in_diff', () => {
    // Only reachable in practice via CallsTree's own jump-instead-of-peek
    // branch, but the pure function itself should still ignore the LAST
    // path entry as an anchor candidate — anchoring "at itself" would open
    // a peek with an empty chain, which makes no sense to show at all.
    const inDiffLeaf = declRef({ path: 'leaf.go', key: 'func:Leaf', in_diff: true, start_line: 900 });
    const path = [callRef(inDiffLeaf, 'Leaf', 7)];
    expect(noMarks(peekRequestForClick(root, path))).toEqual({
      anchor: { path: root.path, key: root.key, line: 7 },
      chain: [{ decl: inDiffLeaf, fromLocalIndex: null }],
    });
  });

  // 2026-09-20 review fix: defensive-only (gopls promises at least one call
  // site per outgoing call — `crates/lsp`'s own `CallTarget.from_ranges`
  // doc), but both places this reads `from_ranges[0]` should still fail
  // safe rather than throwing/mis-anchoring on an empty array.
  it('returns null when the anchor call line (the first link) has no from_ranges', () => {
    const clicked = declRef({ path: 'b.go', key: null, in_diff: false });
    const path = [{ ...callRef(clicked, 'B', 42), from_ranges: [] }];
    expect(peekRequestForClick(root, path)).toBe(null);
  });

  it('returns null when a LATER link has no from_ranges', () => {
    const n1 = declRef({ path: 'n1.go', key: null, in_diff: false, start_line: 50 });
    const n2 = declRef({ path: 'n2.go', key: null, in_diff: false, start_line: 300 });
    const path = [callRef(n1, 'N1', 5), { ...callRef(n2, 'N2', 53), from_ranges: [] }];
    expect(peekRequestForClick(root, path)).toBe(null);
  });

  // docs/design.md §12, Issue #40 stage 3 (2026-09-27 design change): the
  // `calls` route gives a NESTED callee's `decl.start_line`/`end_line` as
  // its OWN full declaration range (not the enclosing unit's, e.g. a
  // `.d.ts` `namespace` spanning thousands of lines) — `fromLocalIndex`
  // (`line - parent.start_line`) needs no special-casing for that: the call
  // site is still guaranteed to fall inside the (now correctly small)
  // parent range.
  it('computes fromLocalIndex correctly when the parent link is a nested callee', () => {
    const nestedParent = declRef({
      path: 'react.d.ts',
      key: 'namespace:React',
      name: 'useRef',
      in_diff: false,
      // The callee's OWN small range (react/index.d.ts:3120-3122), not the
      // enclosing `namespace React`'s 1..4400.
      start_line: 3120,
      end_line: 3122,
      is_definition_site: false,
      resolved_line: 3120,
      resolved_char: 17,
    });
    const child = declRef({ path: 'other.ts', key: 'func:Helper', start_line: 1, end_line: 3 });
    // nestedParent (opened from root's line 42) calls `child` from line
    // 3121 — inside nestedParent's own 3120..3122 range, local index 1.
    const path = [callRef(nestedParent, 'useRef', 42), callRef(child, 'Helper', 3121)];
    expect(noMarks(peekRequestForClick(root, path))).toEqual({
      anchor: { path: root.path, key: root.key, line: 42 },
      chain: [
        { decl: nestedParent, fromLocalIndex: null, bodyInclude: { lo: 1, hi: 1 } },
        { decl: child, fromLocalIndex: 1 },
      ],
    });
  });
});

describe('callsOf', () => {
  it('reads `to` of an outgoing response and `callers` of an incoming one', () => {
    const a = callRef(declRef({ path: 'a.go' }), 'A', 1);
    const b = callRef(declRef({ path: 'b.go' }), 'B', 2);
    expect(callsOf({ from: declRef(), to: [a] })).toEqual([a]);
    expect(callsOf({ target: declRef(), callers: [b] })).toEqual([b]);
  });
});

describe('noCallsMessage', () => {
  it('words the empty root per direction', () => {
    expect(noCallsMessage('outgoing', tEn)).toBe('Calls nothing in this repository');
    expect(noCallsMessage('incoming', tEn)).toBe('Called from nowhere in this repository');
  });
});

describe('callLabel', () => {
  it('is the declaration name, else the language server name', () => {
    expect(callLabel(callRef(declRef({ name: 'Foo' }), 'lsp-foo', 1))).toBe('Foo');
    expect(callLabel(callRef(declRef({ name: null }), 'lsp-foo', 1))).toBe('lsp-foo');
  });

  it('is the file name for a header unit, whose names are empty (null or "")', () => {
    const header = { kind: 'header' as const, key: 'header', name_span: null };
    expect(callLabel(callRef(declRef({ ...header, path: 'src/a/foo.test.ts', name: '' }), '', 1))).toBe('foo.test.ts');
    expect(callLabel(callRef(declRef({ ...header, path: 'foo.test.ts', name: null }), '', 1))).toBe('foo.test.ts');
  });

  it('is the file name whenever the label would be empty', () => {
    expect(callLabel(callRef(declRef({ path: 'x/y.ts', name: '' }), '', 1))).toBe('y.ts');
  });
});

describe('peekRequestForIncomingClick', () => {
  const root = { path: 'root.go', key: 'func:Root', line: 7 };

  it('returns null for an empty path', () => {
    expect(peekRequestForIncomingClick(root, [])).toBe(null);
  });

  it('opens one card for the clicked caller, anchored at the root name line', () => {
    const clicked = declRef({ path: 'b.go', in_diff: false });
    expect(noMarks(peekRequestForIncomingClick(root, [callRef(clicked, 'B', 42)]))).toEqual({
      anchor: { path: 'root.go', key: 'func:Root', line: 7 },
      chain: [{ decl: clicked, fromLocalIndex: null, callLine: 42 }],
    });
  });

  it('anchors at the deepest in-diff node on the route (its name line), never building a chain through it', () => {
    const near = declRef({
      path: 'near.go',
      key: 'func:Near',
      in_diff: true,
      start_line: 50,
      name_span: { line: 51, start_char: 5, end_char: 9 },
    });
    const deep = declRef({ path: 'deep.go', key: 'func:Deep', in_diff: true, start_line: 90, name_span: null });
    const outside = declRef({ path: 'out.go', key: 'func:Out', in_diff: false });
    const clicked = declRef({ path: 'c.go', key: 'func:C', in_diff: false });
    const path = [callRef(near, 'Near', 1), callRef(outside, 'Out', 2), callRef(clicked, 'C', 3)];
    expect(peekRequestForIncomingClick(root, path)?.anchor).toEqual({ path: 'near.go', key: 'func:Near', line: 51 });
    expect(noMarks(peekRequestForIncomingClick(root, path))?.chain).toEqual([{ decl: clicked, fromLocalIndex: null, callLine: 3 }]);
    // No name span (a header): the unit's first line.
    const path2 = [callRef(deep, 'Deep', 1), callRef(clicked, 'C', 3)];
    expect(peekRequestForIncomingClick(root, path2)?.anchor).toEqual({ path: 'deep.go', key: 'func:Deep', line: 90 });
  });
});

describe('peekRequestForIncomingClick call line (Issue #55)', () => {
  const root = { path: 'root.go', key: 'func:Root', line: 7 };
  it('carries the first call range line of the clicked caller, null without one', () => {
    const clicked = declRef({ path: 'b.go', in_diff: false });
    const two = { ...callRef(clicked, 'B', 42), from_ranges: [...callRef(clicked, 'B', 42).from_ranges, ...callRef(clicked, 'B', 50).from_ranges] };
    expect(peekRequestForIncomingClick(root, [two])?.chain[0].callLine).toBe(42);
    expect(peekRequestForIncomingClick(root, [{ ...callRef(clicked, 'B', 1), from_ranges: [] }])?.chain[0].callLine).toBe(null);
  });
});

describe('peekRequestForIncomingClick re-click (Issue #326)', () => {
  const root = { path: 'root.go', key: 'func:Root', line: 7 };
  const clicked = declRef({ path: 'b.go', in_diff: false });

  it('the same caller through another call line is a different chain; the same route again is the same', () => {
    const first = peekRequestForIncomingClick(root, [callRef(clicked, 'B', 42)])!;
    const other = peekRequestForIncomingClick(root, [callRef(clicked, 'B', 50)])!;
    const again = peekRequestForIncomingClick(root, [callRef(clicked, 'B', 42)])!;
    expect(sameChain(first.chain, other.chain)).toBe(false);
    expect(sameChain(first.chain, again.chain)).toBe(true);
  });
});

describe('peekRequestForClick re-click (outgoing, Issue #326)', () => {
  it('the same route twice is still the same chain, so a re-click closes as before', () => {
    const root = { path: 'root.go', key: 'func:Root' };
    const clicked = declRef({ path: 'b.go', in_diff: false });
    const first = peekRequestForClick(root, [callRef(clicked, 'B', 42)])!;
    const again = peekRequestForClick(root, [callRef(clicked, 'B', 42)])!;
    expect(sameChain(first.chain, again.chain)).toBe(true);
  });
});

describe('callLineOf', () => {
  it('is the call line for incoming and the name line for outgoing', () => {
    const call = callRef(declRef({ resolved_line: 11 }), 'A', 42);
    expect(callLineOf(call, 'incoming')).toBe(42);
    expect(callLineOf(call, 'outgoing')).toBe(11);
  });
  it('is null without a call range (incoming) or for a header unit (outgoing)', () => {
    expect(callLineOf({ ...callRef(declRef(), 'A', 1), from_ranges: [] }, 'incoming')).toBe(null);
    expect(callLineOf(callRef(declRef({ kind: 'header', resolved_line: 1 }), '', 1), 'outgoing')).toBe(null);
  });
});

describe('declDisplayName', () => {
  it('is the name for an ordinary declaration', () => {
    expect(declDisplayName('Foo', 'func', 'src/a/foo.ts')).toBe('Foo');
  });
  it('is the file name for a header unit, even with a name', () => {
    expect(declDisplayName('', 'header', 'src/a/foo.test.ts')).toBe('foo.test.ts');
    expect(declDisplayName('x', 'header', 'src/a/foo.test.ts')).toBe('foo.test.ts');
  });
  it('is the file name when the name is empty or missing', () => {
    expect(declDisplayName('', 'func', 'src/a/foo.ts')).toBe('foo.ts');
    expect(declDisplayName(null, 'func', 'src/a/foo.ts')).toBe('foo.ts');
  });
});

describe('callsSourceOf (Issue #917)', () => {
  it('picks the request by direction and kind', () => {
    expect(callsSourceOf('outgoing', 'func')).toBe('calls');
    expect(callsSourceOf('incoming', 'method')).toBe('callers');
    for (const k of ['const', 'var', 'type', 'class', 'struct', 'interface', 'enum', 'trait', 'protocol', 'actor', 'union', 'delegate', 'property'] as const) {
      expect(callsSourceOf('incoming', k)).toBe('usages');
      expect(callsSourceOf('outgoing', k)).toBeNull();
    }
    for (const k of ['impl', 'extension', 'header', 'use', 'mod', 'namespace', 'macro', 'define', 'assign', 'module', 'stmt', 'section'] as const) {
      expect(callsSourceOf('incoming', k)).toBeNull();
    }
    expect(callsSourceOf('incoming', null)).toBeNull();
  });

  it('words the empty states per direction', () => {
    const base = { hasRoot: true, nameSpanPresent: true, rootLanguage: 'rust', supportedLanguages: ['rust'], lspEnabled: true, lspState: 'ready' as const, lspReason: null };
    expect(callsEmptyMessage({ ...base, rootKind: 'namespace', direction: 'incoming' })?.text).toBe(
      'Usages are shown for functions, types, constants, and variables',
    );
    expect(callsEmptyMessage({ ...base, rootKind: 'const', direction: 'incoming' })).toBeNull();
    expect(callsEmptyMessage({ ...base, rootKind: 'const' })?.text).toBe('Calls are shown for functions and methods');
    expect(callsEmptyMessage({ ...base, rootLanguage: null, rootKind: 'const', direction: 'incoming' })?.text).toMatch(
      /^Usages are shown for .+ declarations$/,
    );
    expect(noCallsMessage('incoming', tEn, 'usages')).toBe('Used nowhere in this repository');
    expect(noCallsMessage('incoming', tEn, 'callers')).toBe('Called from nowhere in this repository');
  });
});

describe('highlight marks of a peek (call sites, docs/design.md §10 / §12)', () => {
  const two = [
    { start_line: 4, start_character: 2, end_line: 4, end_character: 5 },
    { start_line: 9, start_character: 0, end_line: 9, end_character: 3 },
  ];
  const withRanges = (c: CallRef, ranges = two): CallRef => ({ ...c, from_ranges: ranges });

  it('incoming: the clicked caller card marks all of its use sites', () => {
    const clicked = declRef({ path: 'b.go' });
    const req = peekRequestForIncomingClick({ path: 'r.go', key: 'func:R', line: 1 }, [withRanges(callRef(clicked, 'B', 4))]);
    expect(req?.chain[0].marks).toEqual(two);
    expect(req?.chain[0].siteMarks).toBeUndefined();
  });

  it('outgoing: each link carries where it is called, inside its parent (the anchor row for the first)', () => {
    const root = { path: 'r.go', key: 'func:R' };
    const a = declRef({ path: 'a.go', key: 'func:A', start_line: 2 });
    const b = declRef({ path: 'b.go', key: 'func:B', start_line: 3 });
    const aRanges = [{ start_line: 7, start_character: 1, end_line: 7, end_character: 2 }];
    const req = peekRequestForClick(root, [withRanges(callRef(a, 'A', 7), aRanges), withRanges(callRef(b, 'B', 5))]);
    expect(req?.chain[0].siteMarks).toEqual(aRanges);
    expect(req?.chain[1].siteMarks).toEqual(two);
    expect(req?.chain[0].marks).toBeUndefined();
    expect(req?.chain[1].marks).toBeUndefined();
  });

  it('marks do not change a chain identity (a re-click still closes)', () => {
    const clicked = declRef({ path: 'b.go' });
    const root = { path: 'r.go', key: 'func:R', line: 1 };
    const withMarks = peekRequestForIncomingClick(root, [withRanges(callRef(clicked, 'B', 4))])!;
    const plain = peekRequestForIncomingClick(root, [callRef(clicked, 'B', 4)])!;
    expect(sameChain(withMarks.chain, plain.chain)).toBe(true);
  });
});
