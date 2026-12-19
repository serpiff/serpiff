// The single "PR URL or number" input of the narrow screen's PR sheet (docs/design.md §93): what was typed,
// and which registered repository a pasted URL points at. Pure.

import type { RepoRecord } from '../api/types';

/** What the input holds. `url`: a GitHub pull request URL (`owner` / `name` as written). */
export type PrInput =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'number'; number: number }
  | { kind: 'url'; owner: string; name: string; number: number };

// The first PR URL in the text, at its start or after white space (a pasted "title, newline, URL"); the scheme may be left out.
const PR_URL = /(?:^|[\s(<[])(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/(\d+)(?=[/?#\s)>\]]|$)/i;
// What a URL starts with: typing it out is not a mistake yet.
// ... and up to `github.com/<owner>/<name>/pull/`, however far it has got.
const URL_PARTIAL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/(?:[^/\s?#]*(?:\/(?:[^/\s?#]*(?:\/(?:p(?:u(?:l(?:l(?:\/)?)?)?)?)?)?)?)?)?$/i;
const URL_STARTS = ['https://github.com/', 'http://github.com/', 'https://www.github.com/', 'http://www.github.com/', 'github.com/', 'www.github.com/'];
const PR_NUMBER = /^#?(\d+)$/;

function positive(digits: string): number | undefined {
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** `https://github.com/<owner>/<name>/pull/<n>` (the scheme may be left out; a trailing `/files`, `?…` or `#…` is ignored; the first
 * one in a longer pasted text), or `123` / `#123`. A lone `#` and the start of a URL still being typed are `empty`. */
export function parsePrInput(raw: string): PrInput {
  const text = raw.trim();
  if (text === '' || text === '#') return { kind: 'empty' };
  const num = PR_NUMBER.exec(text);
  if (num) {
    const n = positive(num[1]!);
    return n === undefined ? { kind: 'invalid' } : { kind: 'number', number: n };
  }
  const url = PR_URL.exec(text);
  if (url) {
    const n = positive(url[3]!);
    if (n !== undefined) return { kind: 'url', owner: url[1]!, name: url[2]!, number: n };
  }
  const lower = text.toLowerCase();
  if (URL_STARTS.some((u) => u.startsWith(lower)) || URL_PARTIAL.test(text)) return { kind: 'empty' };
  return { kind: 'invalid' };
}

/** The registered repository `owner/name` names, compared without regard to case (GitHub's names are). */
export function findRepoByOwnerName(repos: readonly RepoRecord[], owner: string, name: string): RepoRecord | undefined {
  const o = owner.toLowerCase();
  const n = name.toLowerCase();
  return repos.find((r) => r.owner.toLowerCase() === o && r.name.toLowerCase() === n);
}
