// The words of a language server's own progress (docs/design.md §38 「言語サーバー」の「作業の内容」,
// Issue #1691). `title` is the server's English: the common ones are in the dictionary, the rest are
// shown as sent.

import type { LspLanguageProgress } from '../api/types';
import type { T } from '../i18n';
import type { Key } from '../i18n/en';

/** Only gopls' `Setting up workspace` reads differently in English; the others keep their wording there. */
const TITLE_KEYS: ReadonlyMap<string, Key> = new Map<string, Key>([
  ['Setting up workspace', 'lsp.progress.loadingPackages'],
  ['Fetching', 'lsp.progress.fetching'],
  ['Building CrateGraph', 'lsp.progress.crateGraph'],
  ['Roots Scanned', 'lsp.progress.rootsScanned'],
  ['Building compile-time-deps', 'lsp.progress.compileTimeDeps'],
  ['Loading proc-macros', 'lsp.progress.procMacros'],
  ['Indexing', 'lsp.progress.indexing'],
  ['indexing', 'lsp.progress.indexingLower'],
  ['Indexing workspace', 'lsp.progress.indexingWorkspace'],
  ['Initialize Workspace', 'lsp.progress.initializeWorkspace'],
  ['Synchronizing projects', 'lsp.progress.synchronizingProjects'],
  ['Building', 'lsp.progress.building'],
  ['Searching...', 'lsp.progress.searching'],
]);

export function lspProgressTitle(title: string, t: T): string {
  const key = TITLE_KEYS.get(title);
  return key === undefined ? title : t(key);
}

/** The title with the count (`1/3`), else the percentage (`40%`), else alone. */
export function lspProgressText(progress: LspLanguageProgress, t: T): string {
  const title = lspProgressTitle(progress.title, t);
  if (progress.done !== undefined && progress.total !== undefined) return `${title} ${progress.done}/${progress.total}`;
  if (progress.percentage !== undefined) return `${title} ${progress.percentage}%`;
  return title;
}
