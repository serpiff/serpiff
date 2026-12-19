// Which language servers the footer's 言語サーバー column shows (docs/design.md §38).

import type { LspLanguageStatus, LspStatusResponse } from '../api/types';
import { lspLanguageForPath } from './langByExtension';

/** The language ids in the order of the server's `LspLanguage::ALL` (`crates/core/src/lsp.rs`). The
 * server's `lsp/status` `languages` is a hash map, so its JSON order changes from answer to answer. */
const LSP_LANGUAGE_ORDER = ['go', 'typescript', 'rust', 'kotlin', 'swift', 'java', 'csharp', 'python', 'cpp', 'perl'];

function orderOf(id: string): number {
  const i = LSP_LANGUAGE_ORDER.indexOf(id);
  return i < 0 ? LSP_LANGUAGE_ORDER.length : i;
}

/**
 * The languages to show, in the fixed `LspLanguage` order (an id the table does not know goes last, by name): the enabled ones that the diff's
 * files belong to (`filePaths`: Changes' files, or the selected commit's) together with the enabled
 * ones whose state is neither `off` nor `untrusted` (a server that is starting, ready or failed is
 * news whichever file is open). `untrusted` is a server that has not been started, so like `off` it
 * shows only when the diff has its files: an untrusted session reports `untrusted` for every language
 * that needs trust, whichever files the diff has, and listing them all would put locks on unrelated
 * languages (the trust row in the ⚠ N list, `untrustedLspLanguages`, also lists only the languages
 * the diff has files of). Every language is enabled by default, so listing all of them would put ten
 * unrelated names in the footer.
 */
export function footerLspLanguages(
  status: LspStatusResponse | undefined,
  filePaths: readonly string[],
): [string, LspLanguageStatus][] {
  if (!status?.enabled) return [];
  const inDiff = new Set<string>();
  for (const path of filePaths) {
    const id = lspLanguageForPath(path, status.languages);
    if (id !== null) inDiff.add(id);
  }
  return Object.entries(status.languages)
    .filter(([id, l]) => l.enabled && (inDiff.has(id) || (l.state !== 'off' && l.state !== 'untrusted')))
    .sort(([a], [b]) => orderOf(a) - orderOf(b) || a.localeCompare(b));
}
