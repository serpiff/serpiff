// Which LSP languages the reader has dismissed from the header bar's
// missing-language chip (Issue #130 stage 1, docs/design.md §8's "Language
// Server が無いときの提案") — "Don't show for <Lang>" in the chip's own
// popover. Kept in a standalone `localStorage` key, not folded into
// `store.ts`'s zustand-`persist`ed blob: this is a lightweight, per-browser
// "stop nagging me about this" preference, independent of `store.ts`'s own
// app/session state. `SetupPanel` always shows every language regardless of
// it (docs/design.md §18), so there was never a need to share it there.
//
// This module only owns the plain `localStorage` read/write/reducer —
// `store.ts`'s `dismissedLspLanguages`/`dismissLspLanguage` (Issue #245
// stage 3 review "d1") seed from and call straight into these, the same
// split `lib/lspTrustDismissed.ts` already uses for "Keep off". Two readers
// now, `DiffView.tsx`'s header bar and
// `components/CallsTree/CallsTree.tsx` (added so its own Calls empty-state
// wording can reach the exact same `missingLspLanguages` verdict the header
// does — review "m4") — SIBLINGS, not parent/child, which is exactly why
// this lives in the shared store slice rather than a component-local
// `useState` (a dismissal from one would otherwise not reach the other
// until it happened to re-render for some unrelated reason).

export const DISMISSED_LSP_LANGUAGES_KEY = 'serpiff-dismissed-lsp-languages';
const STORAGE_KEY = DISMISSED_LSP_LANGUAGES_KEY;

/**
 * The set of language ids (`core::lsp::LspLanguage::id`, e.g.
 * `"go"`/`"typescript"`) the reader has dismissed. Never throws: a missing
 * key, a value that isn't a JSON array of strings, or `localStorage` being
 * unavailable at all (a private window, blocked site data, ...) all read as
 * "nothing dismissed" rather than surfacing an error to the caller.
 */
export function loadDismissedLspLanguages(): Set<string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string'));
  } catch {
    return new Set();
  }
}

/**
 * Best-effort write-through of `next` to `localStorage` — never throws: a
 * write failure (storage disabled/full, a private window, ...) is
 * swallowed, so a dismissal still works for the rest of this page load (the
 * in-memory state `store.ts`'s `dismissedLspLanguages` holds), just isn't
 * remembered next time. The one place this module touches
 * `localStorage.setItem`, so every writer (currently just
 * {@link addDismissedLspLanguage}) shares it.
 */
export function persistDismissedLspLanguages(next: ReadonlySet<string>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // Best-effort persistence only — see this function's own doc.
  }
}

/**
 * Pure reducer — `prev` (the CALLER's own in-memory set, i.e. `store.ts`'s
 * `dismissedLspLanguages`) with `id` added, persisted as a side effect.
 * Deliberately takes `prev` as an argument rather than re-reading
 * {@link loadDismissedLspLanguages} itself (review fix, Issue #130 stage
 * 1): re-reading from storage here would lose an earlier dismissal the
 * moment ONE write fails — dismiss "go" (write fails, swallowed), then
 * dismiss "typescript" would reload the (still-empty, on disk) stored set
 * and end up persisting `{typescript}` alone, silently un-dismissing "go"
 * even though it's still showing as dismissed in memory. Building the next
 * set from `prev` instead means the in-memory state (always correct, write
 * failures notwithstanding) is what every subsequent dismissal builds on —
 * `store.ts`'s `dismissLspLanguage` action is what supplies `prev` in
 * practice.
 */
export function addDismissedLspLanguage(prev: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(prev);
  next.add(id);
  persistDismissedLspLanguages(next);
  return next;
}
