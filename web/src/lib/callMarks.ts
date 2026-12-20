// The call marks of a diff body (docs/design.md §72): a dot after the name of a call that goes to a
// declaration this PR added or changed (a ring for a call to one that is not changed, Issue #1367). Pure helpers: the server's marks of a file -> where one line
// of text shows a dot, and how the dot's text (`title`: status · Viewed, or the implementation counts of a call through an interface) and
// colour are decided.

import type { CallMark, CallMarksResponse, DeclRef, DeclStatus } from '../api/types';
import type { T } from '../i18n';
import { charToUtf16 } from './charIndex';

/** What a mark that is not a dot shows: a ring (docs/design.md §72 「変わっていない呼び先の二重丸」), told apart by its
 * tooltip (all in the info colour, Issue #1487). `outside`: a declaration outside the diff; `unchanged`:
 * an unchanged declaration in the diff; `noImplementations`: a call through an interface none of whose
 * implementations changed (`RingDotState.targetOutside`: and the interface's own declaration is outside the diff,
 * which the tooltip adds, Issue #1487). */
export type CallRingKind = 'outside' | 'unchanged' | 'noImplementations';

/** What a dot shows, without a position: the picker's rows (docs/design.md §10) have none. A ring has
 * only its `ring`; a filled dot has the declaration's status and Viewed (`ring` is absent). */
export interface ChangedDotState {
  ring?: undefined;
  status: Extract<DeclStatus, 'added' | 'modified'>;
  viewed: boolean;
  changedSinceViewed: boolean;
  /** Only for a call through an interface: the counts of the implementations behind it (docs/design.md §72);
   * the tooltip lists them instead of `status · viewed`. */
  implementations?: ImplementationCounts;
}

export interface RingDotState {
  ring: CallRingKind;
  /** Only with `noImplementations`: the interface's declaration is outside the diff. Not a colour (every ring is in
   * the info colour); the tooltip reads "no changed implementations · outside the diff" (docs/design.md §72, Issue #1487). */
  targetOutside?: true;
}

export type CallDotState = ChangedDotState | RingDotState;

/** A dot to draw: right after the UTF-16 offset `at` of the line (the end of the call's name). */
export type CallDot = CallDotState & { at: number };

/** `CallDot` that is a filled dot, not a ring. */
export type ChangedCallDot = ChangedDotState & { at: number };

export interface ImplementationCounts {
  changed: number;
  notViewed: number;
  changedSinceViewed: number;
}

/** `changed` (`!` on ochre), `viewed` (green ✓) or `unviewed` (grey ✓). A change since the Viewed mark
 * wins over `viewed` (the server keeps both: the declaration was viewed, and has changed since). */
export type CallDotKind = 'changed' | 'viewed' | 'unviewed';

export function callDotKind(dot: Pick<ChangedDotState, 'viewed' | 'changedSinceViewed'>): CallDotKind {
  return dot.changedSinceViewed ? 'changed' : dot.viewed ? 'viewed' : 'unviewed';
}

/** Whether the server reads the calls of `path`'s language (Go, Rust, TypeScript, JavaScript, Python, C#, Java, C, C++,
 * Kotlin, Swift, Perl; the same extensions as `serpiff_lang::reads_calls`, case-sensitive): a file of another language never asks. */
export function readsCalls(path: string): boolean {
  return /\.(go|rs|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|cs|java|cpp|cc|cxx|c\+\+|hpp|hh|hxx|h\+\+|ipp|inl|tpp|cppm|h|c|kt|kts|swift|pl|pm|t|PL|psgi)$/.test(path);
}

/** `next` with every line's array replaced by the one in `prev` when it holds the same marks, so a
 * change in one file's marks (a Viewed toggle) re-renders only the lines that changed. `prev` itself
 * when nothing differs at all. */
export function reuseCallMarks(prev: Map<number, CallMark[]> | undefined, next: Map<number, CallMark[]> | undefined): Map<number, CallMark[]> | undefined {
  if (!prev || !next) return next;
  // The counts are compared too: a Viewed toggle can change only them (the colour stays, the tooltip does not), and so is target_outside (only the tooltip tells it).
  const same = (a: CallMark, b: CallMark) =>
    a.start === b.start &&
    a.end === b.end &&
    a.kind === b.kind &&
    a.target_outside === b.target_outside &&
    a.status === b.status &&
    a.viewed === b.viewed &&
    a.changed_since_viewed === b.changed_since_viewed &&
    a.implementations?.changed === b.implementations?.changed &&
    a.implementations?.not_viewed === b.implementations?.not_viewed &&
    a.implementations?.changed_since_viewed === b.implementations?.changed_since_viewed;
  let allSame = prev.size === next.size;
  const out = new Map<number, CallMark[]>();
  for (const [line, marks] of next) {
    const old = prev.get(line);
    if (old && old.length === marks.length && old.every((m, i) => same(m, marks[i]))) out.set(line, old);
    else {
      out.set(line, marks);
      allSame = false;
    }
  }
  return allSame ? prev : out;
}

/** The marks `response` holds for a diff read at `headSha`, by head-side line number. A response of
 * another head (a push landed on one of the two reads and not yet the other), one that is not
 * `ready`, or none at all gives `undefined`. */
export function callMarksByLine(response: CallMarksResponse | undefined, headSha: string | null | undefined): Map<number, CallMark[]> | undefined {
  if (!response || response.state !== 'ready' || headSha == null || response.head_sha !== headSha) return undefined;
  if (response.marks.length === 0) return undefined;
  const byLine = new Map<number, CallMark[]>();
  for (const m of response.marks) {
    const list = byLine.get(m.line);
    if (list) list.push(m);
    else byLine.set(m.line, [m]);
  }
  return byLine;
}

/** The dots of one line of `text`, sorted by position, one per position (two marks that end at the
 * same place would stack). `undefined` when there is none. A mark whose range does not fit the line
 * (the line changed under it) is dropped. */
export function callDotsForLine(marks: readonly CallMark[] | undefined, text: string): CallDot[] | undefined {
  if (!marks || marks.length === 0) return undefined;
  const byAt = new Map<number, CallDot>();
  const scalars = [...text].length;
  for (const m of marks) {
    if (m.end <= m.start || m.end > scalars) continue;
    const at = charToUtf16(text, m.end);
    if (at <= 0 || at > text.length || byAt.has(at)) continue;
    if (m.kind !== 'changed') {
      // Through an interface the double circle stacks a fainter one behind itself (CallMarkDot), still one mark.
      if (m.kind === 'outside') byAt.set(at, { at, ring: 'outside' });
      else if (m.implementations) {
        byAt.set(at, m.target_outside ? { at, ring: 'noImplementations', targetOutside: true } : { at, ring: 'noImplementations' });
      }
      else byAt.set(at, { at, ring: 'unchanged' });
      continue;
    }
    if ((m.status !== 'added' && m.status !== 'modified') || m.viewed == null || m.changed_since_viewed == null) continue;
    const dot: CallDot = { at, status: m.status, viewed: m.viewed, changedSinceViewed: m.changed_since_viewed };
    if (m.implementations) {
      dot.implementations = { changed: m.implementations.changed, notViewed: m.implementations.not_viewed, changedSinceViewed: m.implementations.changed_since_viewed };
    }
    byAt.set(at, dot);
  }
  if (byAt.size === 0) return undefined;
  return [...byAt.values()].sort((a, b) => a.at - b.at);
}

/** The dots that fall in `[start, end)` of the line (a dot sits after the character before `at`, so
 * `at` in `(start, end]`), moved to be relative to `start`. `startInclusive` also takes a dot at
 * `start` (it opens the piece: the end of an inline range just before it); `endExclusive` leaves a
 * dot at `end` to the next piece. `undefined` when none. */
export function clipDots(
  dots: readonly CallDot[] | undefined,
  start: number,
  end: number,
  edges: { startInclusive?: boolean; endExclusive?: boolean } = {},
): CallDot[] | undefined {
  if (!dots) return undefined;
  const kept = dots
    .filter((d) => (edges.startInclusive ? d.at >= start : d.at > start) && (edges.endExclusive ? d.at < end : d.at <= end))
    .map((d) => ({ ...d, at: d.at - start }));
  return kept.length > 0 ? kept : undefined;
}

/** `tokens` cut so that every offset of `ats` is a token boundary (so a dot can follow the piece that
 * ends there). Token colours are kept; the text is untouched. */
export function splitTokensAtAll<T extends { content: string }>(tokens: readonly T[], ats: readonly number[]): T[] {
  const cuts = [...ats].sort((a, b) => a - b);
  const out: T[] = [];
  let offset = 0;
  let ci = 0;
  for (const tok of tokens) {
    const end = offset + tok.content.length;
    let from = offset;
    while (ci < cuts.length && cuts[ci] <= from) ci++;
    while (ci < cuts.length && cuts[ci] < end) {
      out.push({ ...tok, content: tok.content.slice(from - offset, cuts[ci] - offset) });
      from = cuts[ci];
      ci++;
    }
    out.push(from === offset ? tok : { ...tok, content: tok.content.slice(from - offset) });
    offset = end;
  }
  return out;
}

/** The text of a dot's tooltip: the declaration's status and its Viewed (docs/design.md §72), e.g.
 * `Added · Not viewed`. A call through an interface lists the counts of its implementations instead, e.g.
 * `Implementations: 3 changed · 1 not viewed`: the `not viewed` and `changed since viewed` parts only
 * when they are 1 or more. */
export function callDotTitle(t: T, dot: CallDotState): string {
  if (dot.ring !== undefined) {
    if (dot.ring === 'noImplementations' && dot.targetOutside) {
      return `${t('diff.callMark.ring.noImplementations')} · ${t('diff.callMark.ring.outside')}`;
    }
    return t(dot.ring === 'outside' ? 'diff.callMark.ring.outside' : dot.ring === 'unchanged' ? 'diff.callMark.ring.unchanged' : 'diff.callMark.ring.noImplementations');
  }
  const impl = dot.implementations;
  if (impl) {
    const parts = [t('diff.callMark.impl.changed', { n: impl.changed })];
    if (impl.notViewed >= 1) parts.push(t('diff.callMark.impl.notViewed', { n: impl.notViewed }));
    if (impl.changedSinceViewed >= 1) parts.push(t('diff.callMark.impl.changedSinceViewed', { n: impl.changedSinceViewed }));
    return t('diff.callMark.impl.title', { parts: parts.join(' · ') });
  }
  const kind = callDotKind(dot);
  // The declaration status words are lowercase in English ("added"); the tooltip starts a sentence.
  const word = t(dot.status === 'added' ? 'diff.decl.status.added' : 'diff.decl.status.modified');
  return t('diff.callMark.title', {
    status: word.charAt(0).toUpperCase() + word.slice(1),
    viewed: t(kind === 'changed' ? 'diff.callMark.changed' : kind === 'viewed' ? 'diff.callMark.viewed' : 'diff.callMark.notViewed'),
  });
}

/** The dot to lead a row of the definition / implementation picker (docs/design.md §10 「定義が複数あるとき」,
 * §72): only for a candidate that is an added / modified declaration in the diff and has a `key` (the
 * same rule as the diff's marks), and whose Viewed is known: Commits and Develop's Changes answer with
 * `viewed` / `changed_since_viewed` null, so those rows get none. `undefined` for any other row. */
export function pickerCallDot(decl: Pick<DeclRef, 'in_diff' | 'key' | 'status' | 'viewed' | 'changed_since_viewed'>): ChangedDotState | undefined {
  if (!decl.in_diff || !decl.key) return undefined;
  if (decl.status !== 'added' && decl.status !== 'modified') return undefined;
  if (decl.viewed == null || decl.changed_since_viewed == null) return undefined;
  return { status: decl.status, viewed: decl.viewed, changedSinceViewed: decl.changed_since_viewed };
}
