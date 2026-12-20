// Shortcode completion in the Markdown input boxes (Issue #785, docs/design.md §19 「絵文字ショートコード」
// 「補完」): when to offer candidates and how to order them. Pure, so the rules are testable without a DOM.

import type { EmojiEntry } from '../api/types';

/** The most candidates listed. */
export const EMOJI_CANDIDATE_LIMIT = 8;

/** A typed `:name`: where its `:` is, and the name typed after it. */
export interface EmojiQuery {
  /** Index of the `:` in the text. */
  start: number;
  name: string;
}

const NAME_CHAR = /[a-z0-9_+-]/;
/** What may stand right before the `:` of a name of one or more characters (besides the line's start): a space,
 * an opening bracket, or a character outside ASCII (so `日本語:tada` works). Not `:` (`Vec::new`), not a letter
 * or digit (`10:30`, `a:b`), not `!` etc. */
const BEFORE_COLON = /^(?:\s|[([]|[^\p{ASCII}])$/u;
/** The same for a bare `:` (no name yet): ASCII only, so `結果:` + Enter does not put an emoji in. */
const BEFORE_BARE_COLON = /^(?:\s|[([])$/;

/**
 * The query the caret is at the end of: `:` + zero or more of `[a-z0-9_+-]` right before the caret (like GitHub,
 * a bare `:` already offers candidates). The `:` is preceded by the line's start, a space, `(`, `[` or, when
 * a name has been typed, a non-ASCII character (so `10:30`, `a:b` and `Vec::new` offer nothing, `日本語:tada`
 * does, `結果:` does not). A finished `:smile:` (the caret right after the closing `:`) offers nothing either:
 * the characters before the caret are not name characters.
 */
export function findEmojiQuery(text: string, caret: number): EmojiQuery | null {
  let i = Math.min(caret, text.length);
  const end = i;
  while (i > 0 && NAME_CHAR.test(text[i - 1])) i--;
  if (i === 0 || text[i - 1] !== ':') return null;
  const start = i - 1;
  if (start > 0 && !(end > i ? BEFORE_COLON : BEFORE_BARE_COLON).test(text[start - 1])) return null;
  return { start, name: text.slice(i, end) };
}

export interface EmojiCandidate {
  emoji: string;
  /** The name shown (`:name:`): the entry's best-ranked one. */
  shortcode: string;
}

function tierOf(shortcode: string, name: string): number {
  if (shortcode === name) return 0;
  if (shortcode.startsWith(name)) return 1;
  return shortcode.includes(name) ? 2 : -1;
}

/**
 * Candidates for `name`: exact match, then prefix, then substring; within each, the shorter name first (the
 * dictionary's order among equals). An emoji with several names appears once, under the name that ranks
 * highest. At most `limit`. An empty `name` lists the first names in ascending order.
 */
export function rankEmojis(entries: readonly EmojiEntry[], name: string, limit: number = EMOJI_CANDIDATE_LIMIT): EmojiCandidate[] {
  // No name yet: ascending by name (plain `<`, UTF-16 code units; GitHub's order: `+1`, `-1`, `100`, `1234`, ...),
  // each emoji under its first name in that order.
  if (name === '') {
    const all = entries
      .filter((entry) => entry.shortcodes.length > 0)
      .map((entry) => ({ emoji: entry.emoji, shortcode: entry.shortcodes.reduce((a, b) => (b < a ? b : a)) }));
    all.sort((a, b) => (a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0));
    return all.slice(0, limit);
  }
  const hits: { emoji: string; shortcode: string; tier: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    let best: { shortcode: string; tier: number } | null = null;
    for (const shortcode of entry.shortcodes) {
      const tier = tierOf(shortcode, name);
      if (tier < 0) continue;
      if (!best || tier < best.tier || (tier === best.tier && shortcode.length < best.shortcode.length)) {
        best = { shortcode, tier };
      }
    }
    if (best) hits.push({ emoji: entry.emoji, ...best, order });
  });
  hits.sort((a, b) => a.tier - b.tier || a.shortcode.length - b.shortcode.length || a.order - b.order);
  return hits.slice(0, limit).map(({ emoji, shortcode }) => ({ emoji, shortcode }));
}
