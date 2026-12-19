// A bot's look-around as the web reads it (docs/design.md §84): the suggestions a run's last reply ends with, the fence they are in, and the
// character rules the server's `crates/core/src/look_around.rs` (`parse_suggestions`, `clean_field`) applies. This is that code ported, so what the
// owner is shown and what is sent to be dismissed are what the server stored. Pure.

/** The info string of the fence the suggestions are in. */
export const FENCE_INFO = 'serpiff-suggestions';
export const MAX_SUGGESTIONS = 5;
export const MAX_TITLE_CHARS = 80;
export const MAX_WHY_CHARS = 400;
export const MAX_ASK_CHARS = 2000;

/** One suggestion, every field made one way. */
export interface Suggestion {
  title: string;
  why: string;
  ask: string;
}

/** Cuts the characters `cut` says from both ends, by looping from the ends (a regular expression ending in `+$` is quadratic on a long run that is not at the end). */
function trimBy(text: string, cut: (code: number) => boolean, start = true, end = true): string {
  let a = 0;
  let b = text.length;
  if (start) while (a < b && cut(text.charCodeAt(a))) a++;
  if (end) while (b > a && cut(text.charCodeAt(b - 1))) b--;
  return text.slice(a, b);
}

/** What `clean_field` cuts from the ends: space, tab and line feed only (JavaScript's `trim` and Rust's differ at U+0085 and U+FEFF). */
const isEnd = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a;
/** A control character (Unicode Cc, as `char::is_control`) other than line feed and tab. */
// eslint-disable-next-line no-control-regex -- the control characters are the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** A field made one way: `\r\n` and `\r` become `\n`, only ASCII white space is cut from the ends, and `null` when a control character other than `\n` and `\t` is left
 * (U+001B, U+0085 and the like). A `singleLine` field (the title) has its line breaks turned into spaces. */
export function cleanField(text: string, singleLine: boolean): string | null {
  const cut = trimBy(text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), isEnd);
  if (CONTROL.test(cut)) return null;
  return singleLine ? trimBy(cut.replace(/\n/g, ' '), isEnd) : cut;
}

function chars(text: string): number {
  return [...text].length;
}

/** What the first line of a title or an ask must not begin with: serpiff's marker lines all do (`look_around.rs`'s `FORGED_PREFIX`). */
const FORGED_PREFIX = '[serpiff ';

/** `Suggestion::cleaned`: the fields made one way, a title and an ask that are not empty, none that begins like a marker line, and no field over its limit. */
function cleaned(title: string, why: string, ask: string): Suggestion | null {
  const t = cleanField(title, true);
  const w = cleanField(why, false);
  const a = cleanField(ask, false);
  if (t === null || w === null || a === null) return null;
  if (t === '' || a === '' || t.startsWith(FORGED_PREFIX) || a.startsWith(FORGED_PREFIX) || chars(t) > MAX_TITLE_CHARS || chars(w) > MAX_WHY_CHARS || chars(a) > MAX_ASK_CHARS) return null;
  return { title: t, why: w, ask: a };
}

/** Rust's `char::is_whitespace` (what `trim`, `trim_start` and `trim_end` cut): not JavaScript's (U+0085 is in, U+FEFF is out). */
const isRustWs = (c: number) => (c >= 0x09 && c <= 0x0d) || c === 0x20 || c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
const rustTrimStart = (text: string) => trimBy(text, isRustWs, true, false);
const rustTrimEnd = (text: string) => trimBy(text, isRustWs, false, true);
const rustTrim = (text: string) => trimBy(text, isRustWs);

/** UTF-8 length of the code point's text (Rust measures an indentation in bytes). */
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The lines of `text` as Rust's `str::lines` makes them (a `\r` before the `\n` goes with it). */
function rustLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

/** Where the last closed fence is, in line numbers (`start` the opening line, `end` the closing one), and what is inside it. `null` when there is none. An opening line has the
 * info string and nothing else; indentation of up to three spaces is allowed, as in Markdown. */
function lastClosedFence(text: string): { start: number; end: number; body: string } | null {
  const lines = rustLines(text);
  let found: { start: number; end: number; body: string } | null = null;
  let open: { start: number; body: string[] } | null = null;
  lines.forEach((line, at) => {
    const plain = rustTrimEnd(line);
    const stripped = rustTrimStart(plain);
    const indent = utf8Length(plain) - utf8Length(stripped);
    if (open === null) {
      if (indent <= 3 && stripped.startsWith('```') && rustTrim(stripped.slice(3)) === FENCE_INFO) open = { start: at, body: [] };
    } else if (indent <= 3 && stripped === '```') {
      found = { start: open.start, end: at, body: open.body.join('\n') };
      open = null;
    } else {
      open.body.push(line);
    }
  });
  return found;
}

/** A string with a lone surrogate (what serde_json refuses in an escape such as `\ud800`). */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

/** serde_json's recursion limit: a value nested 128 levels deep (the array itself the first) fails. */
const MAX_DEPTH = 127;

/** Whether serde_json would refuse a value `JSON.parse` took: a lone surrogate in a string or a key, a number out of range (`1e400`), or nesting that is too deep. `depth` is the level of `value`. */
function serdeRefuses(value: unknown, depth: number): boolean {
  if (typeof value === 'string') return hasLoneSurrogate(value);
  if (typeof value === 'number') return !Number.isFinite(value);
  if (typeof value !== 'object' || value === null) return false;
  if (depth > MAX_DEPTH) return true;
  if (Array.isArray(value)) return value.some((v) => serdeRefuses(v, depth + 1));
  return Object.entries(value).some(([k, v]) => hasLoneSurrogate(k) || serdeRefuses(v, depth + 1));
}

/** One item of the array as `serde_json::from_value::<Suggestion>` reads it: an object with a string `title` and `ask` and, when there is one, a string `why`. */
function suggestionOf(item: unknown): Suggestion | null {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
  const o = item as Record<string, unknown>;
  if (typeof o.title !== 'string' || typeof o.ask !== 'string') return null;
  if (o.why !== undefined && typeof o.why !== 'string') return null;
  return cleaned(o.title, o.why ?? '', o.ask);
}

/** The suggestions in the last closed `serpiff-suggestions` fence of `text` (a reply's end): a JSON array, at most 5 taken, the ones that are not valid left out, the others made one way.
 * A fence whose JSON cannot be read has none. */
export function parseSuggestions(text: string): Suggestion[] {
  const fence = lastClosedFence(text);
  if (fence === null) return [];
  let list: unknown;
  try {
    list = JSON.parse(fence.body);
  } catch {
    return [];
  }
  if (!Array.isArray(list) || serdeRefuses(list, 1)) return [];
  return list
    .slice(0, MAX_SUGGESTIONS)
    .map(suggestionOf)
    .filter((s): s is Suggestion => s !== null);
}

/** `text` without the last closed fence (and the blank lines before it and the white space at its end), `null` when it has none. */
export function withoutSuggestionFence(text: string): string | null {
  const fence = lastClosedFence(text);
  if (fence === null) return null;
  const lines = text.split('\n');
  return [...lines.slice(0, fence.start), ...lines.slice(fence.end + 1)].join('\n').trimEnd();
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** The text of an HTML fragment, as the page would show it (tags gone, the usual entities read). */
function htmlText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (dec !== undefined) return String.fromCodePoint(Number(dec));
      if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
      return ENTITIES[(name ?? '').toLowerCase()] ?? m;
    });
}

/** The server's HTML of the same text without the last fence: the `<pre>` block whose text is the fence's body (white space aside) is cut. A block that cannot be found (the
 * fence was in a list, say) leaves the HTML as it is. */
export function withoutSuggestionFenceHtml(html: string, markdown: string): string {
  const fence = lastClosedFence(markdown);
  if (fence === null) return html;
  const want = fence.body.replace(/\s+/g, '');
  const pre = /<pre\b[^>]*>[\s\S]*?<\/pre>\s*/g;
  let hit: { index: number; length: number } | null = null;
  for (const m of html.matchAll(pre)) {
    // The chat's sanitizer drops the language class, so a plain `<pre><code>` is what the fence becomes; a class that is there must be the fence's own.
    const open = /^<pre\b[^>]*>\s*<code\b([^>]*)>/.exec(m[0]);
    if (open === null) continue;
    const cls = /\bclass\s*=\s*"([^"]*)"/.exec(open[1])?.[1];
    if (cls !== undefined && !cls.split(/\s+/).includes(`language-${FENCE_INFO}`)) continue;
    if (htmlText(m[0]).replace(/\s+/g, '') === want) hit = { index: m.index, length: m[0].length };
  }
  if (hit === null) return html;
  return `${html.slice(0, hit.index)}${html.slice(hit.index + hit.length)}`.trimEnd();
}

/** The answer being written, without what is of a suggestions fence: every closed fence and an open one at the end are cut, and so is a last line that may be the start of the opening
 * line (so the owner never sees a half fence). */
export function holdBackFence(partial: string): string {
  const lines = partial.split('\n');
  const out: string[] = [];
  let open = false;
  let cut = false;
  lines.forEach((line, at) => {
    const plain = rustTrimEnd(line);
    const stripped = rustTrimStart(plain);
    const indent = utf8Length(plain) - utf8Length(stripped);
    cut = cut || open;
    if (!open) {
      if (indent <= 3 && stripped.startsWith('```') && rustTrim(stripped.slice(3)) === FENCE_INFO) {
        open = true;
        cut = true;
        return;
      }
      // The last line, still being written: the start of the opening line (a lone backtick is held back too, for a moment).
      if (at === lines.length - 1 && stripped.startsWith('`') && `\`\`\`${FENCE_INFO}`.startsWith(rustTrimEnd(stripped))) {
        cut = true;
        return;
      }
      out.push(line);
    } else if (indent <= 3 && stripped === '```') {
      open = false;
    }
  });
  return cut ? out.join('\n').trimEnd() : partial;
}
