// Per-line "parent key path" for YAML (docs/design.md §2, "YAML の親キーのパス"):
// for each line, the keys / sequence items that enclose it, like the funcname
// in a `git diff` hunk header. Indentation-based on purpose — a real parser
// (tree-sitter-yaml) fails on Helm templates, this keeps going.
//
// Pure and framework-free. Other languages plug in the same way: a function
// from `string[]` to one `PathSegment[]` per line, fed to `formatPath`.

import type { Line } from '../api/types';

/** A mapping key, or the 0-based position of a sequence item. */
export type PathSegment = string | number;

// A `key:` at the start of a (dash-stripped) line. Groups: 1 = "double", 2 = 'single',
// 3 = plain key; 4 = the rest of the line after the colon.
const KEY_RE =
  /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#'"\-?:,[\]{}&*!|>%@`](?:[^#]*?\S)??|-[^\s#](?:[^#]*?\S)??))\s*:(?:\s+(.*))?$/;

interface FlowState {
  depth: number;
  quote: string | null;
  plain: boolean;
}

/** Scans `s` as the inside of a flow collection (docs/design.md §2, "YAML の親キーのパス"),
 * starting inside `quote` string and/or a `plain` scalar carried over from the
 * previous line. A quote only opens outside a plain scalar (`[b, c 'd]`: the `'`
 * is content). Outside one, `:` and `?` are marks whatever follows, `#` starts a
 * comment (ending the scan) even without a space before it, and `&x` / `*x` /
 * `!t` / `!<…>` / `- ` do not start a plain scalar. `depth` is the net change in depth (`[` / `{` minus `]` /
 * `}`); with `stopAtZero` the scan stops where depth first returns to 0, and
 * `end` is the index after that bracket (-1 if it does not). */
function scanFlow(
  s: string,
  quote: string | null,
  plain: boolean,
  stopAtZero = false,
): FlowState & { end: number } {
  let d = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) {
        if (quote === "'" && s[i + 1] === "'") i++; // '' is an escaped quote
        else quote = null;
      }
      continue;
    }
    if (/\s/.test(c)) continue;
    if (c === '#' && (!plain || i === 0 || /\s/.test(s[i - 1]))) {
      plain = false;
      break;
    }
    if (c === '[' || c === '{') {
      d++;
      plain = false;
    } else if (c === ']' || c === '}') {
      d--;
      plain = false;
      if (stopAtZero && d === 0) return { depth: d, quote, plain, end: i + 1 };
    } else if (c === ',') plain = false;
    else if (c === ':' && (!plain || i + 1 >= s.length || /[\s,[\]{}]/.test(s[i + 1]))) {
      plain = false; // a value mark (`"k":v` too)
    } else if (plain) continue;
    else if (c === '"' || c === "'") quote = c;
    else if (c === '?' || (c === '-' && (i + 1 >= s.length || /\s/.test(s[i + 1])))) continue;
    else if (c === '!' && s[i + 1] === '<') {
      const gt = s.indexOf('>', i);
      i = gt < 0 ? s.length : gt; // verbatim tag `!<…>`
    } else if (c === '&' || c === '*' || c === '!') {
      while (i + 1 < s.length && !/[\s,[\]{}]/.test(s[i + 1])) i++;
    } else plain = true;
  }
  return { depth: d, quote, plain, end: -1 };
}

/** Net change in flow-collection depth over a string, plus the quote / plain
 * scalar still open at its end (both continue on the next line). */
function flowDelta(s: string, quote: string | null = null, plain = false): FlowState {
  const { depth, quote: q, plain: p } = scanFlow(s, quote, plain);
  return { depth, quote: q, plain: p };
}

/** Whether `s` (a value, comment included) has an implicit key mark before its
 * comment: a `:` followed by a space or the end, outside quotes. A plain multi-line scalar
 * cannot contain one, so such an item is a mapping (`- [a, b]: v`, `- *k : v`). */
function hasKeyMark(s: string): boolean {
  // A flow collection as the key: read it like a flow, then look after its end.
  if (/^[[{]/.test(s) && !s.startsWith('{{')) {
    const end = scanFlow(s, null, false, true).end;
    if (end < 0) return false;
    s = s.slice(end);
  }
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) {
        if (quote === "'" && s[i + 1] === "'") i++;
        else quote = null;
      }
    } else if ((c === '"' || c === "'") && (i === 0 || /[\s[{,]/.test(s[i - 1]))) quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) break;
    else if (c === ':' && (i === s.length - 1 || /\s/.test(s[i + 1]))) return true;
  }
  return false;
}

/** Whether a value (comment included) is a plain scalar, which deeper lines
 * continue: not empty, not quoted or a flow collection, not a mapping key. */
function isPlainScalar(value: string): boolean {
  return value.replace(/(^|\s)#.*$/, '').trim() !== '' && !/^["'[{]/.test(value) && !hasKeyMark(value);
}

/** Scans `s` from `start` inside a `quote` string (same escapes as `flowDelta`:
 * `\"` / `\\` in double quotes, `''` in single quotes). True if the string closes. */
function closesQuote(s: string, start: number, quote: string): boolean {
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (quote === '"' && c === '\\') i++;
    else if (c === quote) {
      if (quote === "'" && s[i + 1] === "'") i++; // '' is an escaped quote
      else return true;
    }
  }
  return false;
}

/** The quote of a value (anchor / tag already removed) that opens a string
 * which does not close on this line, else null. */
function openQuote(val: string): '"' | "'" | null {
  const q = val[0];
  if (q !== '"' && q !== "'") return null;
  return closesQuote(val, 1, q) ? null : q;
}

interface Entry {
  /** Column of the key (or of the `-`). Entries at or right of a new line's column are closed. */
  col: number;
  seg: PathSegment;
}

/** How deep `s` (a value) leaves a flow collection open at the end of the line
 * (0 if it is not one, or closes), and the quote / plain scalar still open there.
 * `{{` (Helm) is not a flow. */
function opensFlow(s: string): FlowState {
  if (!/^[[{]/.test(s) || s.startsWith('{{')) return { depth: 0, quote: null, plain: false };
  const { depth, quote, plain } = flowDelta(s);
  return { depth: Math.max(depth, 0), quote, plain };
}

const PROPS_RE = /^(?:[&!]\S*\s+)+/;

/** For each line, the path of keys / sequence items enclosing it. The line's
 * own key is not included, but its own sequence item (`- name: app` → `[0]`) is. */
export function yamlOutline(lines: readonly string[]): PathSegment[][] {
  const out: PathSegment[][] = new Array(lines.length);
  let stack: Entry[] = [];
  const cur = (): PathSegment[] => stack.map((e) => e.seg);

  // Block scalar (`|` / `>`): lines indented deeper than `col` belong to it.
  // `owns` — the scalar's key is on the stack and is popped when it ends
  // (false for `- |`, where the item stays).
  let scalar: { col: number; owns: boolean } | null = null;
  // Multi-line flow collection: open brackets so far. `owns` — as above, for the key.
  let flow = 0;
  let flowOwns = false;
  // The quote / plain scalar open at the end of the last flow line: the next line continues it.
  let flowQuote: string | null = null;
  let flowPlain = false;
  // A key or sequence item with an inline plain scalar value, or a plain scalar
  // that starts a value on its own line (after `key:`, `-`, `?`, `:`, `---` or at
  // the file start): lines deeper than `col` continue it and get `path`. `col` is
  // -1 only for a document's value (`---` or the file start): every line.
  let inline: { col: number; path: PathSegment[] } | null = null;
  // A quoted string not yet closed (a key's value, a sequence item, a value on
  // the next line, an explicit key): every line up to the closing quote is its
  // content, whatever it looks like or how it is indented, and gets `path`.
  let open: { quote: string; path: PathSegment[] } | null = null;
  // The next line that is not blank or a comment starts a value: at the start of
  // a document, or after a key, `-`, `?` or `:` with nothing (or only an anchor /
  // tag, and maybe a comment: `- # c`, `&a # c`) after it.
  let valueNext = true;
  // The column of the key, `-`, `?` or `:` that `valueNext` waits a value for (-1
  // for a document): the indentation rule of a plain scalar on the next line.
  let ownerCol = -1;
  // Whether a blank line continues `inline`, shared by a run of blank lines.
  let blankCont: boolean | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd(); // also drops a CRLF's \r
    const t = line.trimStart();
    const ind = line.length - t.length;

    if (ind === 0 && /^(---|\.\.\.)(\s|$)/.test(t)) {
      stack = [];
      scalar = null;
      flow = 0;
      flowQuote = null;
      flowPlain = false;
      inline = null;
      open = null;
      valueNext = true;
      ownerCol = -1;
      out[i] = [];
      // The rest of a `---` line is the first line of the document's value.
      const val0 = t.startsWith('---') ? t.slice(3).trim().replace(/^(?:[&!]\S*\s*)+/, '') : '';
      const val = val0.replace(/(^|\s)#.*$/, '').trim();
      if (val !== '') {
        valueNext = false;
        const q = openQuote(val0);
        if (q) {
          open = { quote: q, path: [] };
        } else if (/^[|>][-+0-9]*$/.test(val)) {
          scalar = { col: -1, owns: false };
        } else {
          const f = opensFlow(val0);
          flow = f.depth;
          flowOwns = false;
          flowQuote = f.quote;
          flowPlain = f.plain;
          if (isPlainScalar(val0)) inline = { col: -1, path: [] };
        }
      }
      continue;
    }
    if (t !== '') blankCont = null;
    if (open) {
      out[i] = open.path;
      if (closesQuote(t, 0, open.quote)) open = null;
      continue;
    }
    if (scalar) {
      if (t === '' || ind > scalar.col) {
        out[i] = cur();
        continue;
      }
      if (scalar.owns) stack.pop();
      scalar = null;
    }
    if (flow > 0) {
      out[i] = cur();
      const f = flowDelta(t, flowQuote, flowPlain);
      flow += f.depth;
      flowQuote = f.quote;
      flowPlain = f.plain;
      if (flow <= 0) {
        flow = 0;
        if (flowOwns) stack.pop();
      }
      continue;
    }
    if (t === '' && inline) {
      // A blank line inside a plain multi-line scalar continues it only if the
      // next non-blank line does too; otherwise it is after the value.
      if (blankCont === null) {
        blankCont = false;
        for (let j = i + 1; j < lines.length; j++) {
          const n = lines[j].trimEnd();
          const nt = n.trimStart();
          if (nt === '') continue;
          blankCont = n.length - nt.length > inline.col && !nt.startsWith('#');
          break;
        }
      }
      out[i] = blankCont ? inline.path : cur();
      continue;
    }
    if (t === '' || t.startsWith('#')) {
      out[i] = cur();
      continue;
    }
    if (inline) {
      if (ind > inline.col) {
        out[i] = inline.path;
        continue;
      }
    }
    // Helm / Jinja / ERB template lines: no structure to read, keep the surrounding path.
    if (t.startsWith('{{') || t.startsWith('{%') || t.startsWith('<%')) {
      out[i] = cur();
      continue;
    }
    inline = null;
    const firstOfValue = valueNext;
    const valueOwner = ownerCol;
    valueNext = false;

    // Peel off any number of `- ` (nested sequences: `- - a`).
    let pos = ind;
    let rest = t;
    let dashed = false;
    let dashCol = ind;
    while (/^-(\s|$)/.test(rest)) {
      let idx = 0;
      for (let top = stack[stack.length - 1]; top; top = stack[stack.length - 1]) {
        if (top.col > pos) {
          stack.pop();
        } else if (top.col === pos && typeof top.seg === 'number') {
          idx = top.seg + 1;
          stack.pop();
        } else {
          break;
        }
      }
      stack.push({ col: pos, seg: idx });
      dashCol = pos;
      const dash = rest.match(/^-\s*/)![0];
      pos += dash.length;
      rest = rest.slice(dash.length);
      dashed = true;
    }
    if (dashed) {
      // An anchor / tag on the item itself (`- &x run: |`); the mapping's
      // column stays at the `&`.
      const props = rest.match(PROPS_RE);
      if (props) {
        rest = rest.slice(props[0].length);
      }
    } else {
      while (stack.length && stack[stack.length - 1].col >= pos) stack.pop();
    }
    out[i] = cur();
    if (rest === '') {
      valueNext = true;
      ownerCol = dashCol;
      continue;
    }

    const m = rest.match(KEY_RE);
    if (!m) {
      // A multi-line quoted scalar with no key of its own (`- "x`, a value on
      // the line after `key:`, `? "k`, `: "v`): its lines belong to this line's
      // path. Only the first line of a value can open one (not `abc` / `"def`).
      const explicit = /^[?:](\s|$)/.test(rest);
      const value = rest.replace(PROPS_RE, '').replace(/^[?:](\s+|$)/, '').replace(PROPS_RE, '');
      const q = dashed || explicit || firstOfValue ? openQuote(value) : null;
      if (q) {
        open = { quote: q, path: out[i] };
        continue;
      }
      // An anchor / tag alone on its line (comment allowed) still waits for the
      // value; its owner is this line's `?` / `:` / `-`, else as it was.
      if (/^(?:[&!]\S*\s*)*$/.test(value.replace(/(^|\s)#.*$/, ''))) {
        valueNext = true;
        if (explicit) ownerCol = pos;
        else if (dashed) ownerCol = dashCol;
        continue;
      }
      // A scalar or flow collection as a sequence item.
      if (/^[|>][-+0-9]*(\s+#.*)?$/.test(rest)) {
        scalar = { col: dashCol, owns: false };
      } else {
        const f = opensFlow(rest);
        if (f.depth > 0) {
          flow = f.depth;
          flowOwns = false;
          flowQuote = f.quote;
          flowPlain = f.plain;
        } else if (!explicit && (dashed || firstOfValue) && isPlainScalar(value)) {
          // A plain `- abc` item, or one on the line after `key:` / `-` / `?` / `:`
          // or at a document's start: the column of the `-` / the owner rules.
          inline = { col: dashed ? dashCol : valueOwner, path: out[i] };
        }
      }
      continue;
    }
    const key =
      m[1] !== undefined
        ? m[1].replace(/\\(["\\])/g, '$1')
        : m[2] !== undefined
          ? m[2].replace(/''/g, "'")
          : m[3].trim();
    // The value without anchor and tag, still with its comment: a quote may
    // contain `#`, which the comment-stripping below cannot tell.
    const val0 = (m[4] ?? '').replace(/^(?:[&!]\S*\s*)+/, '');
    // The value without a trailing comment, anchor and tag.
    const val = val0.replace(/(^|\s)#.*$/, '').trim();
    const entry: Entry = { col: pos, seg: key };
    const flowOpen = opensFlow(val0);
    if (val === '') {
      stack.push(entry);
      valueNext = true;
      ownerCol = pos;
    } else if (/^[|>][-+0-9]*$/.test(val)) {
      stack.push(entry);
      scalar = { col: pos, owns: true };
    } else if (flowOpen.depth > 0) {
      stack.push(entry);
      flow = flowOpen.depth;
      flowOwns = true;
      flowQuote = flowOpen.quote;
      flowPlain = flowOpen.plain;
    } else {
      inline = { col: pos, path: [...cur(), key] };
      const q = openQuote(val0);
      if (q) open = { quote: q, path: [...cur(), key] };
    }
  }
  return out;
}

/** A key needs brackets when a bare `.`-joined spelling would be ambiguous. */
function needsBrackets(key: string): boolean {
  return key === '' || /[.\s[\]"']/.test(key);
}

/** `spec.template.spec.containers[0]`, `metadata.labels["app.kubernetes.io/name"]`
 * (yq / jq style). */
export function formatPath(path: readonly PathSegment[]): string {
  let s = '';
  for (const seg of path) {
    if (typeof seg === 'number') {
      s += `[${seg}]`;
    } else if (needsBrackets(seg)) {
      s += `["${seg.replace(/[\\"]/g, '\\$&')}"]`;
    } else {
      s += (s ? '.' : '') + seg;
    }
  }
  return s;
}

/** The parent key path of each row's line, as a function of a row index —
 * what a gap's label shows for the row right after it (docs/design.md §2).
 * The head (right) side is preferred, since that is what the reader is
 * reading; a row with no head line (a deleted one) falls back to the base
 * side. `''` for a row with neither, or one at the top level. The two
 * sides are outlined once each, and only the rows asked for are formatted. */
export function yamlRowPaths(rows: readonly { left: Line | null; right: Line | null }[]): (rowIndex: number) => string {
  const head: string[] = [];
  const base: string[] = [];
  for (const r of rows) {
    if (r.right) head[r.right.number - 1] = r.right.text;
    if (r.left) base[r.left.number - 1] = r.left.text;
  }
  // `rows` always holds every line of both sides, but a hole must not throw.
  const headPaths = yamlOutline(Array.from(head, (l) => l ?? ''));
  const basePaths = yamlOutline(Array.from(base, (l) => l ?? ''));
  return (rowIndex) => {
    const r = rows[rowIndex];
    if (!r) return '';
    if (r.right) return formatPath(headPaths[r.right.number - 1] ?? []);
    if (r.left) return formatPath(basePaths[r.left.number - 1] ?? []);
    return '';
  };
}
