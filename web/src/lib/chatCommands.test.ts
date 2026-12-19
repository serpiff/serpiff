import { describe, expect, it } from 'vitest';

import { commandWord, filterCommands, insertCommand, splitDescription } from './chatCommands';
import type { SlashCommand } from './claudeChat';

const cmd = (name: string, aliases: string[] = [], description = ''): SlashCommand => ({ name, description, argument_hint: '', aliases });

describe('commandWord', () => {
  it('opens in the first word that starts with a slash', () => {
    expect(commandWord('/', 1)).toEqual({ query: '', end: 1 });
    expect(commandWord('/rev', 4)).toEqual({ query: 'rev', end: 4 });
    expect(commandWord('/rev', 2)).toEqual({ query: 'rev', end: 4 });
  });
  it('does not open without a leading slash, after a space, or with the caret outside the word', () => {
    expect(commandWord('hi /', 4)).toBeNull();
    expect(commandWord(' /a', 3)).toBeNull();
    expect(commandWord('/a b', 4)).toBeNull();
    expect(commandWord('/a\nb', 4)).toBeNull();
    expect(commandWord('/a', 0)).toBeNull();
  });
  it('keeps the word end when text follows', () => {
    expect(commandWord('/re foo', 3)).toEqual({ query: 're', end: 3 });
  });
});

describe('filterCommands', () => {
  const list = [
    cmd('docs'),
    cmd('anthropic-skills:docx'),
    cmd('code-review', ['review']),
    cmd('Review-pr'),
    cmd('rewind'),
    cmd('x', ['reset']),
  ];
  const names = (q: string) => filterCommands(list, q).map((m) => m.command.name);

  it('lists everything by name for an empty query', () => {
    expect(names('')).toEqual(['anthropic-skills:docx', 'code-review', 'docs', 'Review-pr', 'rewind', 'x']);
  });
  it('puts name prefixes first, then alias prefixes, then parts of a name; each by name', () => {
    expect(names('re')).toEqual(['Review-pr', 'rewind', 'code-review', 'x']);
    expect(names('doc')).toEqual(['docs', 'anthropic-skills:docx']);
  });
  it('ignores case', () => {
    expect(names('REV')).toEqual(['Review-pr', 'code-review']);
  });
  it('says which alias matched, only when the name did not', () => {
    const matches = filterCommands(list, 'rev');
    expect(matches.find((m) => m.command.name === 'code-review')?.alias).toBe('review');
    expect(matches.find((m) => m.command.name === 'Review-pr')?.alias).toBeNull();
    expect(filterCommands(list, 'reset')[0]).toMatchObject({ alias: 'reset' });
  });
  it('is empty when nothing matches', () => {
    expect(names('zzz')).toEqual([]);
  });
});

describe('splitDescription', () => {
  it('keeps the source mark apart', () => {
    expect(splitDescription('Review a change (user)')).toEqual({ text: 'Review a change', source: '(user)' });
  });
  it('takes the first line of the rest', () => {
    expect(splitDescription('First\nSecond (plugin:foo)')).toEqual({ text: 'First', source: '(plugin:foo)' });
  });
  it('does not take a parenthesis with spaces for a source', () => {
    expect(splitDescription('Do it (see docs)')).toEqual({ text: 'Do it (see docs)', source: '' });
  });
  it('handles an empty description', () => {
    expect(splitDescription('')).toEqual({ text: '', source: '' });
  });
});

describe('insertCommand', () => {
  it('replaces the word and adds one space after it, the caret at the end', () => {
    expect(insertCommand('/re', 3, 'review')).toEqual({ text: '/review ', caret: 8 });
  });
  it('uses the space that is already there', () => {
    expect(insertCommand('/re arg', 3, 'review')).toEqual({ text: '/review arg', caret: 8 });
  });
});
