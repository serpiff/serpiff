// The PR picker's search string (Issue #432, docs/design.md §1 「PR の検索」): how the
// dialog's input is split into tokens, the warnings for typos, and the edits the filter
// dropdowns make to the string. The string is the only state; everything here reads or
// rewrites it.
//
// The tokenizer follows the server's (`split_search_tokens` and `search_token_key_value` in
// `crates/core/src/github.rs`) so the two agree on what the tokens are: whitespace outside
// double quotes separates (an unterminated quote runs to the end), one leading `-` is the
// negation, the key ends at the first `:` and is lowercased in ASCII only, and a token whose
// key holds a `"` has no key. `prSearch.test.ts` pins this with a table.

import { parsePrNumber } from './prLookup';

/** GitHub's `@me`: the viewer. */
export const ME = '@me';

/** What the input holds: empty (the three sections), a PR number (the preview; Enter confirms
 * it), or anything else (a search). */
export type PickerInputMode = 'empty' | 'number' | 'search';

export function pickerInputMode(query: string): PickerInputMode {
  // `#` alone is the start of a number: the same as empty, so no search flies off mid-typing.
  const trimmed = query.trim();
  if (trimmed === '' || trimmed === '#') return 'empty';
  return parsePrNumber(query) !== undefined ? 'number' : 'search';
}

/** Whitespace as Rust's `char::is_whitespace` sees it. JS's `\s` also takes U+FEFF (left out here); Rust
 * takes U+0085 (NEL) as whitespace and JS does not, so the two tokenizers differ on that one character. */
function isWhitespace(c: string): boolean {
  return c !== '\uFEFF' && /\s/.test(c);
}

/** Splits `q` at whitespace outside double quotes; the quotes stay in the token. */
export function splitSearchTokens(q: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  let inQuote = false;
  let i = 0;
  for (const c of q) {
    if (c === '"') {
      inQuote = !inQuote;
      if (start < 0) start = i;
    } else if (isWhitespace(c) && !inQuote) {
      if (start >= 0) {
        tokens.push(q.slice(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
    i += c.length;
  }
  if (start >= 0) tokens.push(q.slice(start));
  return tokens;
}

export interface SearchToken {
  /** As typed (the negation included). */
  text: string;
  /** A leading `-`. */
  negated: boolean;
  /** The part before the first `:`, lowercased in ASCII only, as typed otherwise; `null` for a
   * token without a plain key (no `:`, an empty key, or a `"` in it). */
  key: string | null;
  /** The key as typed (for messages). */
  rawKey: string | null;
  /** After the first `:`; `''` without a key. */
  value: string;
}

function asciiLowercase(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function parseSearchToken(text: string): SearchToken {
  const negated = text.startsWith('-');
  const body = negated ? text.slice(1) : text;
  const colon = body.indexOf(':');
  if (colon > 0 && !body.slice(0, colon).includes('"')) {
    const rawKey = body.slice(0, colon);
    return { text, negated, key: asciiLowercase(rawKey), rawKey, value: body.slice(colon + 1) };
  }
  return { text, negated, key: null, rawKey: null, value: '' };
}

export function parseSearch(q: string): SearchToken[] {
  return splitSearchTokens(q).map(parseSearchToken);
}

/** A value without the quotes around it (`"good first issue"` → `good first issue`). */
export function unquote(value: string): string {
  let v = value;
  if (v.startsWith('"')) v = v.slice(1);
  if (v.endsWith('"')) v = v.slice(0, -1);
  return v;
}

/** `key:value`, quoting a value that holds whitespace. */
export function qualifier(key: string, value: string): string {
  const v = /\s/.test(value) && !value.includes('"') ? `"${value}"` : value;
  return `${key}:${v}`;
}

// -- Warnings (docs/design.md §1 「綴りの誤りの警告」) -----------------------------------

/** The keys GitHub's pull request search knows. `state:` is one, but only `open` and
 * `closed` are its values (`state:merged` finds nothing, docs/github-api.md §18). */
const KNOWN_KEYS: ReadonlySet<string> = new Set([
  'is', 'in', 'author', 'assignee', 'mentions', 'commenter', 'involves', 'team', 'label', 'milestone', 'project',
  'status', 'state', 'head', 'base', 'language', 'comments', 'reactions', 'interactions', 'created', 'updated', 'closed',
  'merged', 'draft', 'review', 'reviewed-by', 'review-requested', 'user-review-requested', 'team-review-requested',
  'sort', 'no', 'archived', 'linked', 'app', 'sha', 'repo', 'org', 'user', 'type',
]);

const BOOLEAN = ['true', 'false'];

/** The keys whose values GitHub fixes, with those values (compared in lowercase). */
const FIXED_VALUES: Readonly<Record<string, readonly string[]>> = {
  is: ['open', 'closed', 'merged', 'unmerged', 'draft', 'queued', 'locked', 'unlocked', 'public', 'private', 'issue', 'pr'],
  draft: BOOLEAN,
  archived: BOOLEAN,
  review: ['none', 'required', 'approved', 'changes_requested'],
  no: ['label', 'milestone', 'assignee', 'project'],
  linked: ['pr', 'issue'],
  status: ['pending', 'success', 'failure'],
  state: ['open', 'closed'],
  in: ['title', 'body', 'comments'],
};

const SORT_VALUE = /^(?:(?:created|updated|comments|interactions)-(?:asc|desc)|best-match|reactions(?:-(?:\+1|-1|smile|tada|thinking_face|heart|rocket|eyes))?-(?:asc|desc))$/;

function validValue(key: string, value: string): boolean {
  const v = value.toLowerCase();
  if (key === 'sort') return SORT_VALUE.test(v);
  // `in:title,body` takes several.
  const parts = key === 'in' ? v.split(',') : [v];
  return parts.every((p) => FIXED_VALUES[key]?.includes(p));
}

export type SearchWarning =
  /** `token` is the key with its colon as typed (`autor:`). */
  | { kind: 'unknownKey'; token: string }
  /** `token` is the whole token as typed. */
  | { kind: 'unknownValue'; token: string; key: string };

/** A key that could be a typo of a qualifier (`10:30` is plain text, not a typo). */
const KEY_SHAPE = /^[A-Za-z][A-Za-z-]*$/;

/** The typos in `q`: a key GitHub does not know, and a value GitHub does not know for a key
 * with fixed values. Whether a user, label or branch exists is not checked (it shows as 0
 * results). The server's own `ignored` (the fixed scope) is separate. */
export function searchWarnings(q: string): SearchWarning[] {
  const out: SearchWarning[] = [];
  for (const t of parseSearch(q)) {
    if (t.key === null || t.rawKey === null || !KEY_SHAPE.test(t.rawKey)) continue;
    if (!KNOWN_KEYS.has(t.key)) {
      out.push({ kind: 'unknownKey', token: `${t.rawKey}:` });
    } else if (t.key in FIXED_VALUES || t.key === 'sort') {
      if (!validValue(t.key, t.value)) out.push({ kind: 'unknownValue', token: t.text, key: t.key });
    }
  }
  return out;
}

// -- Filter dropdowns (docs/design.md §1 「ドロップダウン」) -------------------------------

export type FilterId = 'author' | 'label' | 'assignee' | 'reviews' | 'state' | 'sort';

/** Whether `t` is one of the tokens the dropdown `id` owns: the positive tokens of its keys
 * (and `-reviewed-by:@me`, which Reviews also owns). The other negated tokens stay. */
export function ownsToken(id: FilterId, t: SearchToken): boolean {
  if (t.key === null) return false;
  switch (id) {
    case 'author':
    case 'assignee':
    case 'label':
    case 'sort':
      return !t.negated && t.key === id;
    case 'reviews':
      return t.negated
        ? t.key === 'reviewed-by' && t.value.toLowerCase() === ME
        : t.key === 'review' || t.key === 'reviewed-by' || t.key === 'review-requested';
    case 'state':
      // `state:open` / `state:closed` are `is:open` / `is:closed` (docs/github-api.md §18).
      return !t.negated && (t.key === 'state' || (t.key === 'is' && STATE_VALUES.includes(t.value.toLowerCase())));
  }
}

const STATE_VALUES = ['open', 'closed', 'merged', 'unmerged'];

/** A fixed choice of a dropdown: the tokens it writes. */
export interface FilterOption {
  id: string;
  tokens: string[];
}

export const REVIEWS_OPTIONS: readonly FilterOption[] = [
  { id: 'none', tokens: ['review:none'] },
  { id: 'approved', tokens: ['review:approved'] },
  { id: 'changesRequested', tokens: ['review:changes_requested'] },
  { id: 'reviewedByMe', tokens: [`reviewed-by:${ME}`] },
  { id: 'notReviewedByMe', tokens: [`-reviewed-by:${ME}`] },
  { id: 'awaitingMe', tokens: [`review-requested:${ME}`] },
];

export const STATE_OPTIONS: readonly FilterOption[] = [
  { id: 'open', tokens: ['is:open'] },
  { id: 'closed', tokens: ['is:closed', 'is:unmerged'] },
  { id: 'merged', tokens: ['is:merged'] },
];

/** The default sort (the server adds it when there is no `sort:` with a value). */
export const DEFAULT_SORT = 'updated-desc';

export const SORT_OPTIONS: readonly FilterOption[] = [
  { id: 'updated-desc', tokens: ['sort:updated-desc'] },
  { id: 'updated-asc', tokens: ['sort:updated-asc'] },
  { id: 'created-desc', tokens: ['sort:created-desc'] },
  { id: 'created-asc', tokens: ['sort:created-asc'] },
  { id: 'comments-desc', tokens: ['sort:comments-desc'] },
  { id: 'comments-asc', tokens: ['sort:comments-asc'] },
  { id: 'best-match', tokens: ['sort:best-match'] },
];

export function ownedTokens(q: string, id: FilterId): SearchToken[] {
  return parseSearch(q).filter((t) => ownsToken(id, t));
}

/** Replaces the tokens the dropdown owns by `add` (appended at the end); `add: []` clears it. */
export function setFilterTokens(q: string, id: FilterId, add: readonly string[]): string {
  const kept = parseSearch(q).filter((t) => !ownsToken(id, t));
  return [...kept.map((t) => t.text), ...add].join(' ');
}

/** The option whose tokens are exactly the owned ones (compared in lowercase), or `null`. */
export function matchOption(owned: readonly SearchToken[], options: readonly FilterOption[]): FilterOption | null {
  const have = new Set(owned.map((t) => t.text.toLowerCase()));
  if (have.size === 0) return null;
  return (
    options.find((o) => o.tokens.length === have.size && o.tokens.every((x) => have.has(x.toLowerCase()))) ?? null
  );
}

/** How many choices the button counts (`Author: 2`): the owned tokens, except that a fixed
 * option made of several tokens (`Closed`) is one. */
export function selectionCount(owned: readonly SearchToken[], options: readonly FilterOption[] | null): number {
  if (options && matchOption(owned, options)) return 1;
  return owned.length;
}

/** The sort the button shows: the last `sort:` with a value; without one, the default. `null`
 * for a value that is none of the options. */
export function currentSort(q: string): string | null {
  const values = ownedTokens(q, 'sort')
    .map((t) => t.value.toLowerCase())
    .filter((v) => v !== '');
  const v = values.length > 0 ? values[values.length - 1]! : DEFAULT_SORT;
  return SORT_OPTIONS.some((o) => o.id === v) ? v : null;
}

/** The values (unquoted) of the owned tokens of a list-valued dropdown (Author, Assignee, Label). */
export function ownedValues(q: string, id: 'author' | 'assignee' | 'label'): string[] {
  return ownedTokens(q, id).map((t) => unquote(t.value));
}

/** Adds `label:<name>`, or removes every `label:` of that name when it is there already. */
export function toggleLabel(q: string, name: string): string {
  const lower = name.toLowerCase();
  const tokens = parseSearch(q);
  const same = (t: SearchToken) => ownsToken('label', t) && unquote(t.value).toLowerCase() === lower;
  if (tokens.some(same)) return tokens.filter((t) => !same(t)).map((t) => t.text).join(' ');
  return [...tokens.map((t) => t.text), qualifier('label', name)].join(' ');
}
