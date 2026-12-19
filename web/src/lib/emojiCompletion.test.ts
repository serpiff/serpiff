import { describe, expect, it } from 'vitest';

import type { EmojiEntry } from '../api/types';
import { findEmojiQuery, rankEmojis } from './emojiCompletion';

describe('findEmojiQuery', () => {
  it('finds a name right before the caret', () => {
    expect(findEmojiQuery(':sm', 3)).toEqual({ start: 0, name: 'sm' });
    expect(findEmojiQuery('hello :tada', 11)).toEqual({ start: 6, name: 'tada' });
    expect(findEmojiQuery(':+1', 3)).toEqual({ start: 0, name: '+1' });
    expect(findEmojiQuery(':a_b-c', 6)).toEqual({ start: 0, name: 'a_b-c' });
  });

  it('offers candidates for a bare colon and a one-character name', () => {
    expect(findEmojiQuery(':', 1)).toEqual({ start: 0, name: '' });
    expect(findEmojiQuery('a :', 3)).toEqual({ start: 2, name: '' });
    expect(findEmojiQuery('(:', 2)).toEqual({ start: 1, name: '' });
    expect(findEmojiQuery('[:', 2)).toEqual({ start: 1, name: '' });
    expect(findEmojiQuery('a\n:', 3)).toEqual({ start: 2, name: '' });
    expect(findEmojiQuery(':r', 2)).toEqual({ start: 0, name: 'r' });
  });

  it('does not offer a bare colon after a non-ASCII character, but does with a name', () => {
    expect(findEmojiQuery('結果:', 3)).toBeNull();
    expect(findEmojiQuery('結果:t', 4)).toEqual({ start: 2, name: 't' });
    expect(findEmojiQuery('日本語:tada', 8)).toEqual({ start: 3, name: 'tada' });
  });

  it('offers nothing for a bare colon after a letter, a digit or a colon', () => {
    expect(findEmojiQuery('10:', 3)).toBeNull();
    expect(findEmojiQuery('a:', 2)).toBeNull();
    expect(findEmojiQuery('Vec::', 5)).toBeNull();
    expect(findEmojiQuery('10:30', 5)).toBeNull();
  });

  it('only looks at the text before the caret', () => {
    expect(findEmojiQuery(':smile rest', 3)).toEqual({ start: 0, name: 'sm' });
    expect(findEmojiQuery(':smile rest', 8)).toBeNull();
    expect(findEmojiQuery(':sm rest', 3)).toEqual({ start: 0, name: 'sm' });
  });

  it('accepts a line start, a space, an opening bracket or a non-ASCII character before the colon', () => {
    expect(findEmojiQuery('a\n:sm', 5)).toEqual({ start: 2, name: 'sm' });
    expect(findEmojiQuery('a\t:sm', 5)).toEqual({ start: 2, name: 'sm' });
    expect(findEmojiQuery('(:sm', 4)).toEqual({ start: 1, name: 'sm' });
    expect(findEmojiQuery('[:sm', 4)).toEqual({ start: 1, name: 'sm' });
    expect(findEmojiQuery('日本語:sm', 6)).toEqual({ start: 3, name: 'sm' });
  });

  it('offers nothing after a letter, a digit, another colon or other punctuation', () => {
    expect(findEmojiQuery('10:30', 5)).toBeNull();
    expect(findEmojiQuery('a:b', 3)).toBeNull();
    expect(findEmojiQuery('a:sm', 4)).toBeNull();
    expect(findEmojiQuery('Vec::new', 8)).toBeNull();
    expect(findEmojiQuery('std::io', 7)).toBeNull();
    expect(findEmojiQuery('::sm', 4)).toBeNull();
    expect(findEmojiQuery('!:sm', 4)).toBeNull();
    expect(findEmojiQuery('"(:sm', 5)).toEqual({ start: 2, name: 'sm' });
    expect(findEmojiQuery('"a":sm', 6)).toBeNull();
  });

  it('offers nothing after a finished :name: or an uppercase name', () => {
    expect(findEmojiQuery(':smile:', 7)).toBeNull();
    expect(findEmojiQuery(':smile:sm', 9)).toBeNull();
    expect(findEmojiQuery(':Smi', 4)).toBeNull();
  });
});

const ENTRIES: EmojiEntry[] = [
  { emoji: 'A', shortcodes: ['grin_smile'] },
  { emoji: 'B', shortcodes: ['smiley'] },
  { emoji: 'C', shortcodes: ['smile'] },
  { emoji: 'D', shortcodes: ['smile_cat'] },
  { emoji: 'E', shortcodes: ['smirk'] },
  { emoji: 'F', shortcodes: ['smiling_imp', 'smile'] },
];

describe('rankEmojis', () => {
  it('lists exact, then prefix, then substring, shorter names first, an emoji once', () => {
    expect(rankEmojis(ENTRIES, 'smile').map((c) => `${c.emoji}:${c.shortcode}`)).toEqual([
      'C:smile', // exact (C is before F in the dictionary)
      'F:smile', // F's best name is its exact one
      'B:smiley', // prefix, 6
      'D:smile_cat', // prefix, 10
      'A:grin_smile', // substring
    ]);
  });

  it('keeps the dictionary order among equal lengths', () => {
    const entries: EmojiEntry[] = [
      { emoji: '1', shortcodes: ['abc'] },
      { emoji: '2', shortcodes: ['abd'] },
    ];
    expect(rankEmojis(entries, 'ab').map((c) => c.emoji)).toEqual(['1', '2']);
  });

  it('names an emoji by its highest ranking alias', () => {
    const entries: EmojiEntry[] = [{ emoji: '👍', shortcodes: ['+1', 'thumbsup'] }];
    expect(rankEmojis(entries, 'thumb')).toEqual([{ emoji: '👍', shortcode: 'thumbsup' }]);
    expect(rankEmojis(entries, '+1')).toEqual([{ emoji: '👍', shortcode: '+1' }]);
  });

  it('lists names in ascending order for an empty name, one per emoji, at most 8', () => {
    const entries: EmojiEntry[] = [
      { emoji: 'a', shortcodes: ['1st_place_medal'] },
      { emoji: 'b', shortcodes: ['thumbsup', '+1'] },
      { emoji: 'c', shortcodes: ['100'] },
      { emoji: 'd', shortcodes: ['-1', 'thumbsdown'] },
      { emoji: 'e', shortcodes: ['1234'] },
      ...Array.from({ length: 10 }, (_, i): EmojiEntry => ({ emoji: `z${i}`, shortcodes: [`zz${i}`] })),
    ];
    const got = rankEmojis(entries, '').map((c) => c.shortcode);
    expect(got.slice(0, 5)).toEqual(['+1', '-1', '100', '1234', '1st_place_medal']);
    expect(got).toHaveLength(8);
  });

  it('caps the list at 8 and returns nothing for no match', () => {
    const many = Array.from({ length: 20 }, (_, i): EmojiEntry => ({ emoji: String(i), shortcodes: [`cat${i}`] }));
    expect(rankEmojis(many, 'cat')).toHaveLength(8);
    expect(rankEmojis(ENTRIES, 'zzz')).toEqual([]);
  });
});
