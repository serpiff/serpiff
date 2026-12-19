// The display name of an LSP language id (shared by Calls, the header notices and the
// unavailable-reason wording; kept apart from `callsTree.ts` so `lspUnavailableText.ts` and
// `callsTree.ts` can import each other's neighbours without a cycle).

/**
 * A language id's display name — falls back to capitalizing the id itself
 * (`python` → `Python`) for a language this table doesn't know yet, so a
 * language `lsp/status` reports that this file hasn't been taught a proper
 * name for still gets SOME readable name rather than breaking. Exported
 * (not just used by `callsTree.ts`'s `formatLanguageList`) so `headerNotices.ts`'s
 * failed-language notices (`Language server failed — Rust`) — a second
 * place that needs to name a language — reuse the same table rather than
 * growing their own (review fix n2, 2026-09-26). */
export function langDisplayName(id: string): string {
  const names: Record<string, string> = {
    go: 'Go',
    typescript: 'TypeScript',
    csharp: 'C#',
    python: 'Python',
    cpp: 'C/C++',
    perl: 'Perl',
  };
  return names[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}
