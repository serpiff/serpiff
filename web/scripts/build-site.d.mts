// build-site.mjs の型（テストが使う分）
export const DMG_FILE_NAME: string
export const DOWNLOAD_URL: string
export const RELEASES_URL: string
export const SITE_TEXTS: Record<'ja' | 'en', Record<string, string>>
export const ALTERNATES: { hreflang: string; href: string }[]
export const CANONICAL_URLS: Record<string, string>
export const OG_IMAGE: { url: string; width: number; height: number; alt: string; src: string; out: string }
export const ROBOTS_TXT: string
export function sitemapXml(): string
export const README_IMAGES: string[]
export const README_IMAGE_URL_PREFIX: string
export interface Blank {
  file: string
  line: number
  text: string
}
export function outputFileForUrl(url: string): string
export function siteUrlsIn(text: string): string[]
export function renderMarkdown(md: string): { title: string; html: string }
export function fillTemplate(template: string, vars: Record<string, string>): string
export function isStarCount(n: unknown): n is number
export function parseStarCountEnv(value: string | undefined): number | null
export function starCountHtml(count: number | null, hidden?: string): string
export function fetchStarCount(fetchFn?: typeof fetch): Promise<number | null>
export function renderPage(layout: string, page: { title: string; description: string; body: string; lang?: 'ja' | 'en'; alternates?: boolean; canonical?: string | null }, starCount?: number | null): string
export function buildPages(opts: { siteSrc: string; legalDir: string; starCount?: number | null }): Map<string, string>
export const README_FILES: string[]
export const CHANGELOG_FILES: string[]
export const ISSUE_TEMPLATE_FILES: string[]
export function checkReadmeImages(readme: string, images?: string[], name?: string): void
export function findBlanks(dir: string): Blank[]
export function buildSite(opts: {
  root: string
  siteDir: string
  repoDir: string
  starCount?: number | null
}): { blanks: Blank[] }
