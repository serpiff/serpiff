// Per-file CONTENT signatures for `DiffRow[]`/`RenderedRow[]` — 2026-09-26
// review (b3 rework v2, #131): `store.ts`'s `gapExpanded`/
// `renderedExpandedRows`/`renderedOpenPopover` need a "version" tag their
// entries are stamped with, so a reader can tell a stale one (recorded
// against rows a push has since replaced) apart from a current one — see
// that store's own doc for the full "why a version tag instead of eagerly
// clearing" reasoning. The FIRST attempt at this tag used `FileDiff.head_sha`
// (Opus review, 2026-09-26): simple, and carried identically by `/diff`,
// `/rendered`, and `/diffs` for the same file — but it turned out to be
// SESSION-wide, not per-file, so it invalidated every file's row-indexed UI
// state on ANY push, even one that never touched a given file's own content
// — regressing the very behavior the store lift was supposed to preserve (an
// UNCHANGED file, whose `rows` reference TanStack Query's structural sharing
// keeps stable across an unrelated push, used to keep its opened gaps/runs/
// popover too).
//
// A signature computed from the rows' own CONTENT fixes this: two arrays
// with identical content hash to the same string regardless of which fetch
// produced them (`/diff/{path}` vs `/diffs`, or a distinct object from
// TanStack Query's structural sharing splitting an unrelated field), and the
// signature only changes when the content itself genuinely does.
//
// Memoized per rows ARRAY (`rawRowsSignatureCache`/`renderedRowsSignatureCache`,
// both `WeakMap`s) — the same "hash once per array identity, not per call"
// convention `lib/search.ts`'s own `rawIndexCache`/`renderedIndexCache` and
// `lib/renderedComments.ts`'s `collapseMermaidRowsCache` already use: a
// caller can call this on every render/keystroke without re-hashing rows
// that haven't changed.

import type { DiffRow, RenderedBlock, RenderedRow } from '../api/types';

/** FNV-1a, 32-bit — fast and well-distributed enough for a cache-
 * invalidation signature (never a security boundary, so no need for
 * anything cryptographic). `seed` lets a caller fold several independent
 * strings into one running hash without concatenating them into one string
 * first — each row/field is fed in separately below. */
function fnv1a(str: string, seed: number): number {
  let hash = seed;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    // FNV prime (16777619) via `Math.imul` — plain `*` would lose precision
    // once the running hash exceeds 2**31, since JS numbers are floats.
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0; // Unsigned, so `.toString(36)` below never emits a `-`.
}

/** FNV's own recommended 32-bit offset basis — the seed for a fresh hash. */
const FNV_OFFSET_BASIS = 0x811c9dc5;

/** A single field separator byte that can't appear in any of the strings
 * hashed below (`Line.text`/`RenderedBlock.html`/`.text` are arbitrary
 * source text, but never contain a raw NUL) — folding it into the hash
 * between fields keeps `["ab", "c"]` from hashing the same as `["a", "bc"]`. */
const SEP = '\u0000';

/** A one-byte marker for "this side/block is absent" (`DiffRow.left/right`,
 * `RenderedRow.base/head`, all `| null`) — distinct from any real `SEP`-
 * joined field string, so a row with a null left side can never collide with
 * one whose left side happens to be empty text at line 0. */
const ABSENT = '\u0001';

const rawRowsSignatureCache = new WeakMap<DiffRow[], string>();

/**
 * A per-file content signature for raw `rows` — see this module's own top
 * doc. Two DIFFERENT `DiffRow[]` arrays with identical `kind`/`left`/`right`
 * content (both sides' line number AND text) yield the SAME string; a
 * changed line number, edited text, changed `kind`, or added/removed row
 * yields a different one. Memoized per array identity.
 */
export function rawRowsSignature(rows: DiffRow[]): string {
  const cached = rawRowsSignatureCache.get(rows);
  if (cached !== undefined) return cached;
  let hash = FNV_OFFSET_BASIS;
  for (const row of rows) {
    hash = fnv1a(row.kind, hash);
    hash = fnv1a(row.left ? `${row.left.number}${SEP}${row.left.text}` : ABSENT, hash);
    hash = fnv1a(row.right ? `${row.right.number}${SEP}${row.right.text}` : ABSENT, hash);
  }
  const signature = `${rows.length}:${hash.toString(36)}`;
  rawRowsSignatureCache.set(rows, signature);
  return signature;
}

/** The part of a `RenderedBlock` this module hashes — deliberately every
 * field EXCEPT `units`, the one field `lib/renderedComments.ts`'s
 * `collapseMermaidRows` ever replaces (a mermaid code block's own per-line
 * comment-anchoring ranges, collapsed into one for the whole block — that
 * function's own doc). Hashing only what it leaves untouched is what makes
 * {@link renderedRowsSignature} agree whether it's fed the RAW `/diffs`
 * response or a component's own SELECTED/collapsed rows — see that
 * function's own doc. */
function blockSignaturePart(block: RenderedBlock | null): string {
  if (!block) return ABSENT;
  if (block.type === 'html') return `html${SEP}${block.start_line}${SEP}${block.end_line}${SEP}${block.html}`;
  return `code${SEP}${block.start_line}${SEP}${block.end_line}${SEP}${block.first_line}${SEP}${block.lang ?? ''}${SEP}${block.text}`;
}

const renderedRowsSignatureCache = new WeakMap<RenderedRow[], string>();

/**
 * {@link rawRowsSignature}'s rendered-mode counterpart — hashes each row's
 * `status`/`added`/`removed` plus {@link blockSignaturePart} of its `base`/
 * `head`. Deliberately does NOT hash a block's `units` (see that function's
 * own doc): this is what lets a signature computed over the RAW `/diffs`
 * response (`lib/useSearch.ts`) and one computed over a component's own
 * SELECTED/collapsed rows (`RenderedDiff.tsx`'s `useRenderedDiff`, whose
 * `select` runs `collapseMermaidRows`) agree for the same underlying content,
 * despite being different array objects — `collapseMermaidRows` never
 * changes a row's `status`/length/order, or a block's own text/line range,
 * only `units` (that function's own doc; this module's own tests exercise
 * the "same signature before/after collapsing" property directly). Memoized
 * per array identity, same as {@link rawRowsSignature}.
 */
export function renderedRowsSignature(rows: RenderedRow[]): string {
  const cached = renderedRowsSignatureCache.get(rows);
  if (cached !== undefined) return cached;
  let hash = FNV_OFFSET_BASIS;
  for (const row of rows) {
    hash = fnv1a(row.status, hash);
    hash = fnv1a(`${row.added}${SEP}${row.removed}`, hash);
    hash = fnv1a(blockSignaturePart(row.base), hash);
    hash = fnv1a(blockSignaturePart(row.head), hash);
  }
  const signature = `${rows.length}:${hash.toString(36)}`;
  renderedRowsSignatureCache.set(rows, signature);
  return signature;
}
