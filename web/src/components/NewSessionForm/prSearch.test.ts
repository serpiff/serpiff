import { describe, expect, it } from 'vitest';

import {
  currentSort,
  matchOption,
  ownedTokens,
  ownedValues,
  parseSearchToken,
  pickerInputMode,
  qualifier,
  REVIEWS_OPTIONS,
  searchWarnings,
  selectionCount,
  setFilterTokens,
  splitSearchTokens,
  STATE_OPTIONS,
  toggleLabel,
} from './prSearch';

describe('splitSearchTokens (the server splits the same way)', () => {
  const cases: [string, string[]][] = [
    ['', []],
    ['   ', []],
    ['a b', ['a', 'b']],
    ['  a \t b\n', ['a', 'b']],
    ['label:"good first issue" bug', ['label:"good first issue"', 'bug']],
    ['"two words" x', ['"two words"', 'x']],
    // An unterminated quote runs to the end.
    ['foo" repo:x/y', ['foo" repo:x/y']],
    ['label:"a b', ['label:"a b']],
    ['-label:"a b" c', ['-label:"a b"', 'c']],
    ['日本語 検索', ['日本語', '検索']],
    ['a　b', ['a', 'b']], // U+3000
    ['(repo:x/y)', ['(repo:x/y)']],
  ];
  for (const [input, expected] of cases) {
    it(JSON.stringify(input), () => expect(splitSearchTokens(input)).toEqual(expected));
  }
});

describe('parseSearchToken (the server reads keys the same way)', () => {
  const cases: [string, { negated: boolean; key: string | null; value: string }][] = [
    ['author:noi', { negated: false, key: 'author', value: 'noi' }],
    ['-author:noi', { negated: true, key: 'author', value: 'noi' }],
    // Only one `-` is the negation; the second stays in the key.
    ['--author:noi', { negated: true, key: '-author', value: 'noi' }],
    ['Label:Bug', { negated: false, key: 'label', value: 'Bug' }],
    ['IS:Open', { negated: false, key: 'is', value: 'Open' }],
    ['label:"a:b"', { negated: false, key: 'label', value: '"a:b"' }],
    ['sort:', { negated: false, key: 'sort', value: '' }],
    [':x', { negated: false, key: null, value: '' }],
    ['plain', { negated: false, key: null, value: '' }],
    ['"a:b"', { negated: false, key: null, value: '' }], // a quote before the colon
    ['a"b:c', { negated: false, key: null, value: '' }],
    ['review-requested:@me', { negated: false, key: 'review-requested', value: '@me' }],
    // ASCII only: `İ` (U+0130) is not touched by the lowercasing (`toLowerCase` would change it).
    ['İS:x', { negated: false, key: 'İs', value: 'x' }],
  ];
  for (const [input, expected] of cases) {
    it(JSON.stringify(input), () => expect(parseSearchToken(input)).toMatchObject(expected));
  }
});

describe('pickerInputMode', () => {
  it('tells empty, number and search apart', () => {
    expect(pickerInputMode('')).toBe('empty');
    expect(pickerInputMode('  ')).toBe('empty');
    expect(pickerInputMode('#')).toBe('empty');
    expect(pickerInputMode(' # ')).toBe('empty');
    expect(pickerInputMode('##')).toBe('search');
    expect(pickerInputMode('123')).toBe('number');
    expect(pickerInputMode(' #123 ')).toBe('number');
    expect(pickerInputMode('0')).toBe('search');
    expect(pickerInputMode('12a')).toBe('search');
    expect(pickerInputMode('is:open')).toBe('search');
    expect(pickerInputMode('123 456')).toBe('search');
  });
});

describe('searchWarnings', () => {
  it('warns about a key GitHub does not know', () => {
    expect(searchWarnings('autor:noi')).toEqual([{ kind: 'unknownKey', token: 'autor:' }]);
    expect(searchWarnings('-Autor:noi')).toEqual([{ kind: 'unknownKey', token: 'Autor:' }]);
  });
  it('knows the keys of GitHub and the ones the server fixes', () => {
    expect(
      searchWarnings('is:open author:noi label:"x y" -assignee:a review-requested:@me repo:a/b org:a user:a type:pr no:label created:>2026-01-01'),
    ).toEqual([]);
  });
  it('leaves plain words, times and quoted text alone', () => {
    expect(searchWarnings('fix the bug 10:30 "a:b" http://x.test')).toEqual([{ kind: 'unknownKey', token: 'http:' }]);
    expect(searchWarnings('fix the bug 10:30 "a:b"')).toEqual([]);
  });
  const bad: [string, string][] = [
    ['is:opened', 'is'],
    ['draft:yes', 'draft'],
    ['review:pending', 'review'],
    ['sort:bogus', 'sort'],
    ['sort:', 'sort'],
    ['-sort:bogus', 'sort'],
    ['no:reviewer', 'no'],
    ['archived:maybe', 'archived'],
    ['in:title,bogus', 'in'],
    ['draft:', 'draft'],
    ['state:merged', 'state'],
  ];
  for (const [q, key] of bad) {
    it(`warns about the value of ${q}`, () => expect(searchWarnings(q)).toEqual([{ kind: 'unknownValue', token: q, key }]));
  }
  const good = [
    'is:open', 'IS:Merged', 'is:closed is:unmerged', 'is:pr', 'draft:true', 'draft:FALSE', 'review:none', 'review:required',
    'review:changes_requested', 'sort:updated-desc', 'sort:best-match', 'sort:Comments-Asc', 'sort:reactions-desc',
    'sort:reactions-+1-desc', 'sort:interactions-asc', 'state:open', 'STATE:Closed', 'no:assignee', 'archived:false', 'in:title,body',
  ];
  for (const q of good) {
    it(`accepts ${q}`, () => expect(searchWarnings(q)).toEqual([]));
  }
  it('lists each in order', () => {
    expect(searchWarnings('autor:x is:nope')).toHaveLength(2);
  });
});

describe('filter tokens', () => {
  it('replaces the positive tokens of a key and appends the new one', () => {
    expect(setFilterTokens('is:open author:a fix author:b', 'author', ['author:c'])).toBe('is:open fix author:c');
    expect(setFilterTokens('fix', 'author', ['author:@me'])).toBe('fix author:@me');
    expect(setFilterTokens('', 'author', ['author:@me'])).toBe('author:@me');
  });
  it('keeps negated tokens', () => {
    expect(setFilterTokens('-author:x author:a', 'author', ['author:b'])).toBe('-author:x author:b');
    expect(setFilterTokens('-label:bug label:a', 'label', [])).toBe('-label:bug');
  });
  it('clears with no tokens', () => {
    expect(setFilterTokens('a author:x b', 'author', [])).toBe('a b');
  });
  it('Reviews owns review:, reviewed-by:, review-requested: and -reviewed-by:@me only', () => {
    const q = 'review:approved -reviewed-by:@me -reviewed-by:other review-requested:@me reviewed-by:x label:a';
    expect(setFilterTokens(q, 'reviews', ['review:none'])).toBe('-reviewed-by:other label:a review:none');
    expect(ownedTokens(q, 'reviews').map((t) => t.text)).toEqual([
      'review:approved',
      '-reviewed-by:@me',
      'review-requested:@me',
      'reviewed-by:x',
    ]);
  });
  it('State also owns a positive state: token, so Merged does not sit next to state:open', () => {
    expect(setFilterTokens('state:open fix', 'state', ['is:merged'])).toBe('fix is:merged');
    expect(setFilterTokens('-state:open', 'state', ['is:merged'])).toBe('-state:open is:merged');
  });
  it('State owns is:open / closed / merged / unmerged, not is:draft', () => {
    expect(setFilterTokens('is:draft is:open x', 'state', ['is:closed', 'is:unmerged'])).toBe('is:draft x is:closed is:unmerged');
    expect(setFilterTokens('is:merged', 'state', [])).toBe('');
  });
  it('matches an option exactly, and counts the owned tokens', () => {
    const closed = ownedTokens('is:closed is:unmerged', 'state');
    expect(matchOption(closed, STATE_OPTIONS)?.id).toBe('closed');
    expect(selectionCount(closed, STATE_OPTIONS)).toBe(1);
    const odd = ownedTokens('is:closed is:open', 'state');
    expect(matchOption(odd, STATE_OPTIONS)).toBeNull();
    expect(selectionCount(odd, STATE_OPTIONS)).toBe(2);
    expect(matchOption(ownedTokens('IS:Merged', 'state'), STATE_OPTIONS)?.id).toBe('merged');
    expect(matchOption(ownedTokens('-reviewed-by:@me', 'reviews'), REVIEWS_OPTIONS)?.id).toBe('notReviewedByMe');
    expect(selectionCount(ownedTokens('author:a author:b', 'author'), null)).toBe(2);
  });
  it('reads the sort: the last one with a value, the default without', () => {
    expect(currentSort('')).toBe('updated-desc');
    expect(currentSort('sort:')).toBe('updated-desc');
    expect(currentSort('sort:created-asc sort:')).toBe('created-asc');
    expect(currentSort('sort:best-match')).toBe('best-match');
    expect(currentSort('sort:bogus')).toBeNull();
    expect(currentSort('-sort:created-asc')).toBe('updated-desc');
  });
  it('reads and toggles labels, quoting a value with spaces', () => {
    expect(ownedValues('label:bug label:"good first issue" -label:wip', 'label')).toEqual(['bug', 'good first issue']);
    expect(toggleLabel('is:open', 'good first issue')).toBe('is:open label:"good first issue"');
    expect(toggleLabel('label:"Good First Issue" x', 'good first issue')).toBe('x');
    expect(toggleLabel('label:bug', 'docs')).toBe('label:bug label:docs');
  });
  it('quotes only a value with whitespace', () => {
    expect(qualifier('label', 'bug')).toBe('label:bug');
    expect(qualifier('label', 'a b')).toBe('label:"a b"');
  });
});
