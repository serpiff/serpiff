import { useLspStatus } from '../api/queries';
import type { LspStatusResponse } from '../api/types';
import { lspLanguageForPath } from './langByExtension';

/** What the gate says about `path`: `language` is the LSP language that serves it (`null` when
 * none does, or `lsp/status` has not loaded), `allowed` whether a request may be made, and
 * `status` the `lsp/status` the verdict came from — for the reason when it is not allowed
 * (`lib/lspUnavailableText.ts`'s `statusReason`, docs/design.md §8 「出ない理由を見せる」). */
export interface LspGate {
  language: string | null;
  allowed: boolean;
  status: LspStatusResponse | undefined;
}

/**
 * Whether hover and Ctrl+click may ask the language server about `path` (docs/design.md §8,
 * §9): LSP is on, the file's language (`lspLanguageForPath` reads `lsp/status`'s `languages`
 * table) is enabled and neither `failed` nor `untrusted` (§8 「信頼」, Issue #164: an untrusted
 * Rust session spawns no process). Returns the {@link LspGate}: `allowed` is that verdict, with
 * the `language` and `status` behind it. `PeekPanel` and the full-file pane share it;
 * `lsp/status` is polled once elsewhere and this reads the same query.
 */
export function useLspGate(sessionId: number, path: string): LspGate {
  const query = useLspStatus(sessionId);
  const status = query.data;
  const language = lspLanguageForPath(path, status?.languages);
  const languageStatus = language ? status?.languages[language] : undefined;
  const allowed =
    status?.enabled === true &&
    languageStatus?.enabled === true &&
    languageStatus.state !== 'failed' &&
    languageStatus.state !== 'untrusted';
  return { language, allowed, status };
}
