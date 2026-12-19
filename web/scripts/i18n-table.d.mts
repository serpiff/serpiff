// i18n-table.mjs の型（テストが使う分）
export interface Row {
  key: string
  en: string
  ja: string
  uses: string[]
}
export interface SourceFile {
  path: string
  text: string
}
export const HEADER: string[]
export function escapeCell(text: string): string
export function isTestFile(path: string): boolean
export function referencesWebKey(text: string, key: string): boolean
export function referencesRustName(text: string, name: string): boolean
export function usesIn(files: SourceFile[], matches: (text: string) => boolean): string[]
export function buildRows(args: {
  web: Array<{ key: string; en: string; ja: string }>
  rust: Array<{ key: string; name: string; en: string; ja: string }>
  webFiles: SourceFile[]
  rustFiles: SourceFile[]
}): Row[]
export function filterByPrefix(rows: Row[], prefix?: string): Row[]
export function renderTable(rows: Row[]): string
