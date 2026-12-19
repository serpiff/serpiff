import { describe, expect, it } from 'vitest';

import { OTHER_REPO, REPO } from '../../.storybook/fixtures';
import { findRepoByOwnerName, parsePrInput } from './prInput';

describe('parsePrInput', () => {
  it('is empty for blank input', () => {
    expect(parsePrInput('')).toEqual({ kind: 'empty' });
    expect(parsePrInput('   ')).toEqual({ kind: 'empty' });
  });

  it('reads a number with or without #', () => {
    expect(parsePrInput('123')).toEqual({ kind: 'number', number: 123 });
    expect(parsePrInput(' #45 ')).toEqual({ kind: 'number', number: 45 });
  });

  it('rejects zero and partial input', () => {
    expect(parsePrInput('0')).toEqual({ kind: 'invalid' });
    expect(parsePrInput('12a')).toEqual({ kind: 'invalid' });
    expect(parsePrInput('abc')).toEqual({ kind: 'invalid' });
  });

  it('reads a pull request URL', () => {
    expect(parsePrInput('https://github.com/noi/serpiff/pull/12')).toEqual({ kind: 'url', owner: 'noi', name: 'serpiff', number: 12 });
  });

  it('ignores what follows the number', () => {
    const want = { kind: 'url', owner: 'noi', name: 'serpiff', number: 12 };
    expect(parsePrInput('https://github.com/noi/serpiff/pull/12/files')).toEqual(want);
    expect(parsePrInput('https://github.com/noi/serpiff/pull/12?diff=split')).toEqual(want);
    expect(parsePrInput('https://github.com/noi/serpiff/pull/12#issuecomment-1')).toEqual(want);
    expect(parsePrInput('  http://www.github.com/noi/serpiff/pull/12/commits/abc  ')).toEqual(want);
  });

  it('treats a lone # and the start of a URL as still empty', () => {
    for (const t of ['#', 'h', 'https:/', 'https://git', 'https://github.com/', 'github.c', 'www.git']) expect(parsePrInput(t), t).toEqual({ kind: 'empty' });
    for (const t of ['https://github.com/noi', 'https://github.com/owner/na', 'github.com/o/n/', 'https://github.com/o/n/pu', 'https://github.com/o/n/pull/']) expect(parsePrInput(t), t).toEqual({ kind: 'empty' });
    expect(parsePrInput('https://github.com/o/n/issues')).toEqual({ kind: 'invalid' });
    expect(parsePrInput('https://github.com/o/n/pull/1x')).toEqual({ kind: 'invalid' });
  });

  it('accepts a URL without the scheme', () => {
    const want = { kind: 'url', owner: 'noi', name: 'serpiff', number: 12 };
    expect(parsePrInput('github.com/noi/serpiff/pull/12')).toEqual(want);
    expect(parsePrInput('www.github.com/noi/serpiff/pull/12/files')).toEqual(want);
  });

  it('takes the first PR URL out of a pasted title and URL', () => {
    expect(parsePrInput('Fix the thing by mika\nhttps://github.com/noi/serpiff/pull/12\n')).toEqual({ kind: 'url', owner: 'noi', name: 'serpiff', number: 12 });
    expect(parsePrInput('see https://github.com/noi/a/issues/3 and https://github.com/noi/b/pull/4 or https://github.com/noi/c/pull/5')).toEqual({ kind: 'url', owner: 'noi', name: 'b', number: 4 });
    expect(parsePrInput('xgithub.com/noi/serpiff/pull/12')).toEqual({ kind: 'invalid' });
  });

  it('takes a URL right after ( < or [', () => {
    const want = { kind: 'url', owner: 'noi', name: 'serpiff', number: 12 };
    for (const t of ['(https://github.com/noi/serpiff/pull/12)', '<https://github.com/noi/serpiff/pull/12>', 'PR [https://github.com/noi/serpiff/pull/12]']) expect(parsePrInput(t), t).toEqual(want);
  });

  it('rejects other URLs', () => {
    expect(parsePrInput('https://github.com/noi/serpiff/issues/12')).toEqual({ kind: 'invalid' });
    expect(parsePrInput('https://github.com/noi/serpiff/pull/12x')).toEqual({ kind: 'invalid' });
    expect(parsePrInput('https://example.com/noi/serpiff/pull/12')).toEqual({ kind: 'invalid' });
  });
});

describe('findRepoByOwnerName', () => {
  it('matches without regard to case', () => {
    expect(findRepoByOwnerName([REPO, OTHER_REPO], 'NOI', 'Serpiff')).toBe(REPO);
    expect(findRepoByOwnerName([REPO, OTHER_REPO], 'stablyai', 'orca')).toBe(OTHER_REPO);
  });

  it('is undefined for an unregistered repository', () => {
    expect(findRepoByOwnerName([REPO], 'noi', 'other')).toBeUndefined();
  });
});
