import { useT } from '../../i18n';
import type { ShikiLine } from '../../lib/diffText';
import type { Theme } from '../../lib/highlighter';
import { splitCodeMatchesByLine } from '../../lib/renderedSearch';
import type { LineSearchMatches } from '../../lib/search';
import { suggestionLines, type SuggestionContext } from '../../lib/suggestedChange';
import { useCodeTokens } from '../../lib/useCodeTokens';
import { ShikiCode } from '../ShikiCode/ShikiCode';
import styles from './SuggestedChange.module.css';

/** `perLine` with each match cut to its line's displayed length (the line
 * minus a CRLF's '\r'), dropping one that starts past it. */
function clampToLines(perLine: LineSearchMatches[], text: string): LineSearchMatches[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return perLine.map((ms, i) => {
    const len = lines[i]?.length ?? 0;
    return ms.filter((m) => m.start < len).map((m) => (m.end > len ? { ...m, end: len } : m));
  });
}

/** One `-` / `+` row: line number (blank when `number` is null), sign, code. */
function ChangeRow({
  kind,
  number,
  tokens,
  text,
  matches,
}: {
  kind: 'removed' | 'added';
  number: number | null;
  tokens: ShikiLine | null;
  text: string;
  matches?: LineSearchMatches;
}) {
  return (
    <div className={`${styles.row} ${kind === 'removed' ? styles.removed : styles.added}`}>
      <span className={styles.num}>{number}</span>
      <span className={styles.sign}>{kind === 'removed' ? '-' : '+'}</span>
      <code className={styles.code}>
        <ShikiCode tokens={[tokens ?? [{ content: text }]]} text={text} matches={matches ? [matches] : undefined} />
      </code>
    </div>
  );
}

/**
 * A top-level ```` ```suggestion ```` block drawn as a change against the
 * lines it replaces (docs/design.md §16 "Suggested changes", Issue #375):
 * the original lines as `-`, the block's lines as `+`, both numbered from
 * the range's first line the way GitHub's own `bodyHTML` does. The two
 * sides are Shiki-highlighted in the file's language (no intra-line diff).
 * Without `original` (outdated, the lines aren't in the current rows, or the session isn't at GitHub's head) it
 * shows only the `+` side, no line numbers (they would be misleading), and
 * says so in the header ("(outdated)" added for an outdated thread).
 *
 * `searchMatches` is the segment's own offsets into `text` (docs/design.md
 * §20 "検索"), the same as a plain code segment's; only the `+` side is the
 * segment's text, so only it is marked (also while Shiki's tokens are
 * pending: `ChangeRow` then marks a plain one-token line).
 */
export function SuggestedChange({
  text,
  startLine,
  endLine,
  suggestion,
  theme,
  searchMatches,
}: {
  text: string;
  /** The segment's own source lines (`MarkdownSegment`), to tell an empty block from one blank line. */
  startLine: number;
  endLine: number;
  suggestion: SuggestionContext;
  theme: Theme;
  searchMatches?: LineSearchMatches;
}) {
  const t = useT();
  const { lang, original, outdated } = suggestion;
  const added = suggestionLines(text, startLine, endLine);
  const removed = original?.lines ?? [];
  const addedTokens = useCodeTokens(added.join('\n'), lang, theme);
  const removedTokens = useCodeTokens(removed.join('\n'), lang, theme);
  // `splitCodeMatchesByLine` splits the raw text on '\n', so a CRLF line still
  // ends in '\r' there: offsets within a line stay right, only a match's end
  // may run onto that '\r' — clamp it to the line as displayed.
  const perLine = searchMatches && searchMatches.length > 0 ? clampToLines(splitCodeMatchesByLine(text, searchMatches), text) : undefined;
  const first = original?.startLine ?? null;
  return (
    <div className={styles.box}>
      <div className={styles.header}>
        {t('diff.suggestion.suggestedChange')}
        {!original && (
          <span className={styles.note}> · {t(outdated ? 'diff.suggestion.originalUnavailableOutdated' : 'diff.suggestion.originalUnavailable')}</span>
        )}
      </div>
      <div className={styles.scroll}>
        <div className={styles.rows}>
          {removed.map((line, i) => (
            <ChangeRow key={`-${i}`} kind="removed" number={first === null ? null : first + i} tokens={removedTokens?.[i] ?? null} text={line} />
          ))}
          {added.map((line, i) => (
            <ChangeRow
              key={`+${i}`}
              kind="added"
              number={first === null ? null : first + i}
              tokens={addedTokens?.[i] ?? null}
              text={line}
              matches={perLine?.[i]}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
