import { describe, expect, it } from 'vitest';

import type { BranchPickerEntry, PullRequestPickerEntry } from '../../api/types';
import { parsePrNumber } from './prLookup';
import { filterBranches, filterPullRequests } from './pickerFilter';

const pr = (number: number, title: string) => ({ number, title }) as PullRequestPickerEntry;
const PRS = [pr(123, 'Restore tabs'), pr(412, 'Fix the 123 bug'), pr(1230, 'Rename Thing')];

const br = (name: string) => ({ name }) as BranchPickerEntry;
const BRANCHES = [br('main'), br('Noi/Feature-X'), br('mika/restore-tabs')];

describe('filterPullRequests', () => {
  it('keeps everything for an empty or blank query', () => {
    expect(filterPullRequests(PRS, '')).toEqual(PRS);
    expect(filterPullRequests(PRS, '  ')).toEqual(PRS);
    expect(filterPullRequests(PRS, '#')).toEqual(PRS);
  });
  it('matches the number by prefix, not by substring', () => {
    expect(filterPullRequests(PRS, '12').map((e) => e.number)).toEqual([123, 1230]);
    expect(filterPullRequests(PRS, '41').map((e) => e.number)).toEqual([412]);
    // Nothing starts with "23" (412 has it in its title only, and titles are searched, not filtered).
    expect(filterPullRequests(PRS, '23')).toEqual([]);
  });
  it('ignores a leading # and surrounding whitespace', () => {
    expect(filterPullRequests(PRS, ' #123 ').map((e) => e.number)).toEqual([123, 1230]);
  });
  it('does not match the title: a title is searched through GitHub', () => {
    expect(filterPullRequests(PRS, 'THING')).toEqual([]);
  });
  it('returns nothing when nothing matches', () => {
    expect(filterPullRequests(PRS, 'zzz')).toEqual([]);
  });
});

describe('filterBranches', () => {
  it('keeps everything for an empty query', () => {
    expect(filterBranches(BRANCHES, ' ')).toEqual(BRANCHES);
  });
  it('matches a case-insensitive substring of the name', () => {
    expect(filterBranches(BRANCHES, 'feature').map((e) => e.name)).toEqual(['Noi/Feature-X']);
    expect(filterBranches(BRANCHES, ' TABS ').map((e) => e.name)).toEqual(['mika/restore-tabs']);
  });
  it('returns nothing when nothing matches', () => {
    expect(filterBranches(BRANCHES, 'nope')).toEqual([]);
  });
});

describe('parsePrNumber', () => {
  it('accepts positive integers, with an optional # and whitespace', () => {
    expect(parsePrNumber('123')).toBe(123);
    expect(parsePrNumber(' #45 ')).toBe(45);
  });
  it('rejects everything else', () => {
    for (const raw of ['', '0', '-1', '1.5', '1e3', '0x10', 'abc', '12a', '#', '##1']) {
      expect(parsePrNumber(raw)).toBeUndefined();
    }
  });
});
