import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { canSaveGithub, checkedAtText, formOfGithub, githubBodyOf, githubEdited, lastLookText } from './botGithub';

const off = { review_requested: false, ci_failed: false, ci_passed: false, comment: false };
const REGISTERED = [1, 2, 3];

describe('the form', () => {
  it('is read from what the server has', () => {
    expect(formOfGithub({ ...off, ci_failed: true, repos: 'all' })).toEqual({ ...off, ci_failed: true, scope: 'all', selected: [] });
    expect(formOfGithub({ ...off, comment: true, repos: [2] })).toEqual({ ...off, comment: true, scope: 'selected', selected: [2] });
  });

  it('is "choose" with none chosen when every chosen repository was deregistered', () => {
    const form = formOfGithub({ ...off, comment: true, repos: [] });
    expect(form).toMatchObject({ scope: 'selected', selected: [] });
    expect(canSaveGithub(form, REGISTERED)).toBe(false);
  });
});

describe('Save', () => {
  it('is off when a kind is on and "choose" has no repository', () => {
    const base = formOfGithub({ ...off, comment: true, repos: [1] });
    expect(canSaveGithub(base, REGISTERED)).toBe(true);
    expect(canSaveGithub({ ...base, selected: [] }, REGISTERED)).toBe(false);
  });

  it('does not count a chosen repository that is not registered any more', () => {
    const base = formOfGithub({ ...off, ci_passed: true, repos: [9] });
    expect(canSaveGithub(base, REGISTERED)).toBe(false);
    expect(githubBodyOf({ ...base, selected: [9, 2] }, REGISTERED).repos).toEqual([2]);
  });

  it('is on with all four off, whichever repositories (the server accepts an empty list then)', () => {
    const base = formOfGithub({ ...off, repos: [] });
    expect(canSaveGithub(base, REGISTERED)).toBe(true);
    expect(githubBodyOf(base, REGISTERED)).toEqual({ ...off, repos: [] });
  });

  it('is on with "all", and sends the word', () => {
    const base = formOfGithub({ ...off, review_requested: true, repos: [1] });
    const all = { ...base, scope: 'all' as const };
    expect(canSaveGithub(all, REGISTERED)).toBe(true);
    expect(githubBodyOf(all, REGISTERED)).toEqual({ ...off, review_requested: true, repos: 'all' });
  });
});

describe('an edit', () => {
  const base = formOfGithub({ ...off, comment: true, repos: [1, 2] });
  it('is seen in a kind, in the scope and in the repositories (as a set)', () => {
    expect(githubEdited(base, base)).toBe(false);
    expect(githubEdited({ ...base, ci_failed: true }, base)).toBe(true);
    expect(githubEdited({ ...base, scope: 'all' }, base)).toBe(true);
    expect(githubEdited({ ...base, selected: [2, 1] }, base)).toBe(false);
    expect(githubEdited({ ...base, selected: [1] }, base)).toBe(true);
  });
});

describe('the last look', () => {
  const now = new Date(2026, 10, 28, 21, 0);
  const local = (d: Date) => d.toISOString();
  it('is a time of today, or with the day for another', () => {
    expect(checkedAtText(local(new Date(2026, 10, 28, 20, 12)), now, 'ja')).toBe('20:12');
    expect(checkedAtText(local(new Date(2026, 10, 27, 9, 5)), now, 'ja')).toBe('11/27 09:05');
    expect(checkedAtText(local(new Date(2026, 10, 27, 9, 5)), now, 'en')).toBe('Nov 27 09:05');
    expect(checkedAtText('nonsense', now, 'ja')).toBe('nonsense');
  });

  it('is worded with no space around English or numbers in Japanese', () => {
    const ja = translator('ja');
    const en = translator('en');
    expect(lastLookText(local(new Date(2026, 10, 28, 20, 12)), true, now, 'ja', ja)).toBe('最後の確認：20:12');
    expect(lastLookText(local(new Date(2026, 10, 28, 20, 12)), true, now, 'en', en)).toBe('Last checked 20:12');
    expect(lastLookText(null, true, now, 'ja', ja)).toBe('まだ確認していません');
    expect(lastLookText(null, false, now, 'ja', ja)).toBeNull();
  });
});
