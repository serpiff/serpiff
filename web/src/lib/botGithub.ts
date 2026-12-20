// What the GitHub dialog of a bot says and checks (docs/design.md §81): the form as the owner edits it, the body sent, and when Save has nothing to send.
// Pure, so the dialog and its tests share it.

import type { BotGithub, BotGithubBody } from '../api/types';
import type { Lang, T } from '../i18n';

/** The four kinds, in the order the dialog lists them. */
export const GITHUB_KINDS = ['review_requested', 'ci_failed', 'ci_passed', 'comment'] as const;
export type GithubKindKey = (typeof GITHUB_KINDS)[number];

/** The form: the four switches, and the repositories as the radio shows them (`selected` is kept when the owner goes back to `all`, so a choice is not lost). */
export interface GithubForm {
  review_requested: boolean;
  ci_failed: boolean;
  ci_passed: boolean;
  comment: boolean;
  scope: 'all' | 'selected';
  selected: number[];
}

/** The form for what the server has. `repos: []` (every repository the bot had chosen was deregistered) is "choose" with none chosen. */
export function formOfGithub(g: Pick<BotGithub, GithubKindKey | 'repos'>): GithubForm {
  return {
    review_requested: g.review_requested,
    ci_failed: g.ci_failed,
    ci_passed: g.ci_passed,
    comment: g.comment,
    scope: g.repos === 'all' ? 'all' : 'selected',
    selected: g.repos === 'all' ? [] : [...g.repos],
  };
}

/** Whether any kind is on. */
export function anyKindOn(form: GithubForm): boolean {
  return GITHUB_KINDS.some((k) => form[k]);
}

/** The chosen repositories that are registered still (one deregistered meanwhile would be refused by the server). */
export function chosenRepos(form: GithubForm, registered: readonly number[]): number[] {
  return form.selected.filter((id) => registered.includes(id));
}

/** Whether the form can be saved: with some kind on, "choose" needs at least one repository (the server answers 400 otherwise). With all four off nothing is looked at, so any repositories do. */
export function canSaveGithub(form: GithubForm, registered: readonly number[]): boolean {
  return !(anyKindOn(form) && form.scope === 'selected' && chosenRepos(form, registered).length === 0);
}

/** The body of the `PUT`. */
export function githubBodyOf(form: GithubForm, registered: readonly number[]): BotGithubBody {
  return {
    review_requested: form.review_requested,
    ci_failed: form.ci_failed,
    ci_passed: form.ci_passed,
    comment: form.comment,
    repos: form.scope === 'all' ? 'all' : chosenRepos(form, registered),
  };
}

/** Whether the owner changed anything from what was read (the repositories compared as sets; a choice kept behind "all" does not count). */
export function githubEdited(form: GithubForm, base: GithubForm): boolean {
  if (GITHUB_KINDS.some((k) => form[k] !== base[k]) || form.scope !== base.scope) return true;
  if (form.scope === 'all') return false;
  const a = new Set(form.selected);
  const b = new Set(base.selected);
  return a.size !== b.size || [...a].some((id) => !b.has(id));
}

/** What the owner changed from `base`, field by field (the repositories as a set): a field put back is no change, so it follows what the server has again. */
export function githubPatchOf(form: GithubForm, base: GithubForm): Partial<GithubForm> {
  const patch: Partial<GithubForm> = {};
  for (const k of GITHUB_KINDS) if (form[k] !== base[k]) patch[k] = form[k];
  if (form.scope !== base.scope) patch.scope = form.scope;
  const a = new Set(form.selected);
  const b = new Set(base.selected);
  if (a.size !== b.size || [...a].some((id) => !b.has(id))) patch.selected = form.selected;
  return patch;
}

/** `20:12` for a look of today, `11/27 20:12` for another day (`iso` is the server's UTC timestamp, shown in local time). */
export function checkedAtText(iso: string, now: Date, lang: Lang | string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return time;
  if (lang === 'ja') return `${d.getMonth() + 1}/${d.getDate()} ${time}`;
  return `${d.toLocaleString('en', { month: 'short' })} ${d.getDate()} ${time}`;
}

/** The line for the last look: its time, or that there was none yet while something is on. `null` when there is nothing to say. */
export function lastLookText(checkedAt: string | null, anyOn: boolean, now: Date, lang: Lang | string, t: T): string | null {
  if (checkedAt !== null) return t('github.checked', { when: checkedAtText(checkedAt, now, lang) });
  return anyOn ? t('github.notChecked') : null;
}
