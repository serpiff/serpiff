// One shared `Intl.ListFormat` join, used everywhere this app turns a
// handful of language names into prose in the screen's language ("Rust",
// "Rust and Kotlin", "Go, TypeScript, and Rust" in English) — split out (Issue #245 stage 3 review "b3")
// so `lib/lspTrust.ts` (the trust popover's "Starting rust-analyzer and
// kotlin-lsp"), `lib/lspTrustNotice.ts` (the chip/heading's "Rust and
// Kotlin features off") and `lib/callsTree.ts` (the "Calls are shown for Go
// and TypeScript declarations" empty state) don't each construct their own
// `new Intl.ListFormat(...)` with the same options repeated three times.

/**
 * Joins `items` with a long-form conjunction in `lang` (docs/design.md §44
 * "日付と数値") — in `en`, `formatList(['Rust'], 'en')` is just `'Rust'`,
 * `formatList(['Rust', 'Kotlin'], 'en')` is `'Rust and Kotlin'`,
 * `formatList(['Go', 'TypeScript', 'Rust'], 'en')` is `'Go, TypeScript, and
 * Rust'`. Callers are responsible for whatever ORDER `items` is already in (sorted by id, say) — this only
 * joins, it never reorders.
 */
export function formatList(items: readonly string[], lang: string): string {
  return new Intl.ListFormat(lang, { style: 'long', type: 'conjunction' }).format(items);
}
