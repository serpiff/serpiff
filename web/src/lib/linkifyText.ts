// Turns the bare http(s) URLs of a user's chat message into links (docs/design.md §47 "発言の中の
// リンク"). The cut is the same as the server's `trim_autolink` / `split_bare_urls`
// (crates/core/src/suggestions/render.rs), except that only `https?://` starts a link here
// (`www.` does not).

export type TextPart = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string };

const URL_START = /https?:\/\//gi;
const TRAILING = new Set(['.', ',', ':', ';', '!', '?', "'", '"', '*', '_', '~']);

/** The URL at the start of `text`: up to a whitespace, `<` or the first non-ASCII character,
 * minus trailing punctuation and unmatched `)` / `]`. */
function trimAutolink(text: string): string {
  let end = text.length;
  let closeParen = 0;
  let openParen = 0;
  let closeBracket = 0;
  let openBracket = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c.charCodeAt(0) > 127 || c === '<' || /\s/.test(c)) {
      end = i;
      break;
    }
    if (c === ')') closeParen++;
    else if (c === '(') openParen++;
    else if (c === ']') closeBracket++;
    else if (c === '[') openBracket++;
  }
  while (end > 0) {
    const last = text[end - 1];
    if (TRAILING.has(last)) {
      end--;
    } else if (last === ')' && closeParen > openParen) {
      closeParen--;
      end--;
    } else if (last === ']' && closeBracket > openBracket) {
      closeBracket--;
      end--;
    } else {
      break;
    }
  }
  return text.slice(0, end);
}

/** Not a link when it has a `\\` (or `%5C`): URL readers disagree on whether it is a `/` (docs/design.md §47). */
function isHttpUrl(s: string): boolean {
  if (s.includes('\\') || /%5c/i.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
  } catch {
    return false;
  }
}

/** Splits `text` into plain pieces and links, keeping every character (the pieces joined are `text`). */
export function splitTextLinks(text: string): TextPart[] {
  const out: TextPart[] = [];
  let plainFrom = 0;
  let cursor = 0;
  const re = new RegExp(URL_START);
  while (cursor < text.length) {
    re.lastIndex = cursor;
    const m = re.exec(text);
    if (m === null) break;
    const start = m.index;
    const glued = start > 0 && /[A-Za-z0-9]/.test(text[start - 1]);
    const cut = trimAutolink(text.slice(start));
    if (!glued && isHttpUrl(cut)) {
      if (start > plainFrom) out.push({ kind: 'text', text: text.slice(plainFrom, start) });
      out.push({ kind: 'link', text: cut, href: cut });
      cursor = start + cut.length;
      plainFrom = cursor;
    } else {
      cursor = start + Math.max(cut.length, m[0].length);
    }
  }
  if (plainFrom < text.length) out.push({ kind: 'text', text: text.slice(plainFrom) });
  return out;
}
