// Cutting one version's section out of a changelog (docs/design.md §17 「更新の後の変更点の表示」).
// The files are Keep a Changelog: `## [<version>] - <date>`, then `### ...` groups.

import type { Lang } from '../i18n';
import { CHANGELOG_TEXTS } from './changelogText';

/** Where the full changelog is read, per language (opened in the system browser). */
export const CHANGELOG_URLS: Record<Lang, string> = {
  en: 'https://github.com/serpiff/serpiff/blob/main/CHANGELOG.md',
  ja: 'https://github.com/serpiff/serpiff/blob/main/CHANGELOG-ja.md',
};

/** A fence line of a code block: up to 3 spaces, then 3 or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A `## ` heading (not `###`): the start of a version's section, or the end of the previous one. */
const H2 = /^ {0,3}##(?:[ \t]|$)/;
/** A link reference definition (`[0.2.7]: https://...`) as Keep a Changelog puts at the bottom. */
const LINK_DEFINITION = /^ {0,3}\[[^\]]+\]:[ \t]*\S/;

function isVersionHeading(line: string, version: string): boolean {
  if (!H2.test(line)) return false;
  const rest = line.replace(/^ {0,3}##[ \t]*/, '');
  // `[0.2.7]` exactly, then the end, or a space (`- 2026-10-21`): `[0.2.70]` and `[10.2.7]` are other versions.
  return rest.startsWith(`[${version}]`) && /^(?:[ \t].*)?$/.test(rest.slice(version.length + 2));
}

/**
 * The body of `## [<version>]`: after the heading line, up to the next `## ` heading (one inside a
 * code block is not a heading), without the blank lines around it and without the link reference
 * definitions at the end of the file. `null` when there is no such section or it is empty.
 */
export function extractSection(text: string, version: string): string | null {
  const lines = text.split(/\r?\n/);
  const body: string[] = [];
  let inSection = false;
  let fence: string | null = null;
  for (const line of lines) {
    const wasInFence = fence !== null;
    fence = nextFence(fence, line);
    if (!wasInFence && fence === null && H2.test(line)) {
      if (inSection) break;
      if (isVersionHeading(line, version)) inSection = true;
      continue;
    }
    if (inSection) body.push(line);
  }
  if (!inSection) return null;
  while (body.length > 0 && (body[body.length - 1]!.trim() === '' || LINK_DEFINITION.test(body[body.length - 1]!))) body.pop();
  while (body.length > 0 && body[0]!.trim() === '') body.shift();
  // Only headings and blank lines: nothing to show.
  if (!body.some((l) => l.trim() !== '' && !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(l))) return null;
  return body.join('\n');
}

/** The fence state after `line`: the opening fence while inside a code block, `null` outside. A
 * block closes with the same character, at least as many times, and nothing else on the line. */
function nextFence(fence: string | null, line: string): string | null {
  const m = FENCE.exec(line);
  if (fence === null) return m === null ? null : m[1]!;
  return m !== null && m[1]![0] === fence[0] && m[1]!.length >= fence.length && line.trim() === m[1] ? null : fence;
}

/** `extractSection`, with the file's link reference definitions put after it, so a reference-style
 * link (`[text][0.2.7]`) in the section resolves when it is drawn. */
export function extractSectionWithLinks(text: string, version: string): string | null {
  const section = extractSection(text, version);
  if (section === null) return null;
  // Outside code blocks, like the cut above.
  const definitions: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const wasInFence = fence !== null;
    fence = nextFence(fence, line);
    if (!wasInFence && fence === null && LINK_DEFINITION.test(line)) definitions.push(line);
  }
  return definitions.length === 0 ? section : `${section}\n\n${definitions.join('\n')}`;
}

/** The section of `version` in the changelog of `lang` (`ja` for Japanese, English otherwise). */
export function whatsNewSection(lang: Lang, version: string): string | null {
  return extractSectionWithLinks(CHANGELOG_TEXTS[lang === 'ja' ? 'ja' : 'en'], version);
}

/** The URL of the full changelog in `lang`. */
export function changelogUrl(lang: Lang): string {
  return CHANGELOG_URLS[lang === 'ja' ? 'ja' : 'en'];
}
