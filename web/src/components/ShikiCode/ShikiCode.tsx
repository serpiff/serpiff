import type { ReactNode } from 'react';

import type { ShikiLine, ShikiToken } from '../../lib/diffText';
import { markTokens, type LineSearchMatches } from '../../lib/search';
import styles from './ShikiCode.module.css';

interface Props {
  /** Already-tokenized lines (`lib/useCodeTokens.ts`'s `useCodeTokens`), or
   * `null` — pending, an unrecognized/`null` language, or a Shiki worker
   * failure; see that hook's own doc. */
  tokens: ShikiLine[] | null;
  /** The raw text `tokens` was tokenized from — rendered verbatim (one
   * plain text node, no per-line `<div>`s) whenever `tokens` is `null`, UNLESS
   * `firstLine` is given (see that prop's own doc). */
  text: string;
  /** M4 "Markdown" k3 stage b (#37, docs/design.md §19 "レンダー差分"): the
   * file line number of `text`'s FIRST line — when given, every rendered
   * line (tokenized or not) carries `data-line={firstLine + lineIndex}`, so
   * `RenderedDiff.tsx` can locate a specific content line's own element
   * (`lib/renderedComments.ts`'s per-line code `Unit`s) via
   * `[data-line="N"]`. This ALSO makes the `tokens === null` fallback
   * render one `<div>` per line (still plain text, just split — the `text`
   * passthrough that fallback otherwise uses has no per-line boundary to
   * hang a `data-line` off of at all). `undefined` (every other caller —
   * `HoverTooltip`'s signature, `Markdown.tsx`'s ordinary `code` segments)
   * keeps both behaviors exactly as before this prop existed. */
  firstLine?: number;
  /** docs/design.md §20 "検索": one `LineSearchMatches` per
   * line — parallel to `text.split('\n')`/`firstLine`'s own numbering
   * (`lib/renderedSearch.ts`'s `splitCodeMatchesByLine` builds this from a
   * rendered code block's block-relative match offsets, the same shape
   * `SplitDiff.tsx`'s own `TokenizedText` takes for a raw row). A line with
   * at least one match routes through `lib/search.ts`'s `markTokens` and
   * renders `<mark>`s instead of its plain per-token `<span>`s — the exact
   * same technique `TokenizedText` uses, just per rendered-code-line rather
   * than per diff row. `undefined` (every other caller) renders exactly as
   * before this prop existed; a per-line entry that's `undefined`/empty
   * also just renders that one line plainly. */
  matches?: LineSearchMatches[];
  /** Extra content to render right after the LAST line's own text, inside
   * that line's own `<div>` (or, when `tokens` is `null` and `firstLine` is
   * `undefined` — no per-line `<div>`s at all — right after the plain
   * `text` fragment) — never after every line as a whole separate node,
   * which would land on its own row once `tokens` land: each source line
   * gets its own `display: block` `<div>` (or, in the plain-text fallback,
   * `text` alone has no such wrapper at all yet), so appending after the
   * WHOLE rendered output rather than inside the final line's own container
   * would visually drop to the line below (Issue #168, `HoverTooltip.tsx`'s
   * ` (class Foo)` after a `this: this` signature). `undefined` (every
   * other caller) renders exactly as before this prop existed. */
  trailing?: ReactNode;
}

/** One line's worth of tokens (or a single synthetic `[{content:line}]]`
 * "token" for the plain-text fallback) as spans, marking any of
 * `lineMatches` the same way `SplitDiff.tsx`'s `TokenizedText` does. */
function renderLine(tokens: ShikiToken[], lineMatches: LineSearchMatches | undefined) {
  if (!lineMatches || lineMatches.length === 0) {
    return tokens.map((t, ti) => (
      <span key={ti} style={t.color ? { color: t.color } : undefined}>
        {t.content}
      </span>
    ));
  }
  const marked = markTokens(tokens, lineMatches);
  return marked.map((t, i) =>
    t.mark === 'none' ? (
      <span key={i} style={t.color ? { color: t.color } : undefined}>
        {t.content}
      </span>
    ) : t.mark === 'current' ? (
      <mark key={i} className={styles.searchCurrentMark}>
        {t.content}
      </mark>
    ) : (
      <mark key={i} className={styles.searchMatchMark} style={t.color ? { color: t.color } : undefined}>
        {t.content}
      </mark>
    ),
  );
}

/**
 * Renders already-tokenized `ShikiLine[]` as a `<code>` element's children —
 * split out of `HoverTooltip.tsx` (M4 "Markdown" k1, docs/design.md §19)
 * once `Markdown.tsx`'s own `code` segments needed the exact same per-line/
 * per-token `<span>` shape, so the two don't duplicate it. Callers supply
 * their own wrapping `<pre>`/`<code>` (each has its own `className`/`ref`
 * needs — e.g. `HoverTooltip`'s truncation measurement) — this component is
 * just the line/span markup itself.
 */
export function ShikiCode({ tokens, text, firstLine, matches, trailing }: Props) {
  if (!tokens) {
    if (firstLine === undefined) {
      return (
        <>
          {text}
          {trailing}
        </>
      );
    }
    const lines = text.split('\n');
    return (
      <>
        {lines.map((line, li) => {
          const lineTrailing = li === lines.length - 1 ? trailing : undefined;
          const lineMatches = matches?.[li];
          if (lineMatches && lineMatches.length > 0) {
            return (
              <div key={li} data-line={firstLine + li}>
                {renderLine([{ content: line }], lineMatches)}
                {lineTrailing}
              </div>
            );
          }
          return (
            <div key={li} data-line={firstLine + li}>
              {line.length === 0 ? ' ' : line}
              {lineTrailing}
            </div>
          );
        })}
      </>
    );
  }
  return (
    <>
      {tokens.map((line, li) => (
        <div key={li} data-line={firstLine !== undefined ? firstLine + li : undefined}>
          {line.length === 0 ? ' ' : renderLine(line, matches?.[li])}
          {li === tokens.length - 1 && trailing}
        </div>
      ))}
    </>
  );
}
