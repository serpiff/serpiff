// What the Look around dialog of a bot says and checks (docs/design.md §84): the form as the owner edits it, the body sent, the line for the last look and the wording of the
// server's refusals. Pure, so the dialog and its tests share it.

import { ApiError } from '../api/client';
import type { BotLookAround, BotLookAroundBody, LookEvery } from '../api/types';
import type { Lang, T } from '../i18n';
import { BOT_PURPOSE_COUNT_FROM, BOT_PURPOSE_MAX, botPurposeLength } from './bots';
import { checkedAtText } from './botGithub';
import { outcomeText } from './schedules';

/** The three frequencies, in the order the dialog lists them. */
export const LOOK_EVERY: readonly LookEvery[] = ['weekdays_9_13', 'weekdays_9', 'weekdays_2h'];

/** What to watch for is checked as a bot's purpose is (§76): 1 to 1000 characters, the count from 800. */
export const LOOK_FOCUS_MAX = BOT_PURPOSE_MAX;
export const LOOK_FOCUS_COUNT_FROM = BOT_PURPOSE_COUNT_FROM;
export { botPurposeLength as focusLength };

export type LookAroundForm = BotLookAroundBody;

/** The form for what the server has. `focus: null` (the owner has written none) is the default sentence of the screen's language: it is sent with the rest when the owner saves, so
 * turning the look around on stores it, and the form follows the language until then. */
export function formOfLookAround(l: Pick<BotLookAround, 'enabled' | 'every' | 'focus'>, t: T): LookAroundForm {
  return { enabled: l.enabled, every: l.every, focus: l.focus ?? t('lookAround.focusDefault') };
}

/** Whether the owner changed anything from what was read. */
export function lookAroundEdited(form: LookAroundForm, base: LookAroundForm): boolean {
  return form.enabled !== base.enabled || form.every !== base.every || form.focus !== base.focus;
}

/** What the owner changed from `base`, field by field: a field put back is no change, so it follows what the server has again. */
export function lookAroundPatchOf(form: LookAroundForm, base: LookAroundForm): Partial<LookAroundForm> {
  const patch: Partial<LookAroundForm> = {};
  if (form.enabled !== base.enabled) patch.enabled = form.enabled;
  if (form.every !== base.every) patch.every = form.every;
  if (form.focus !== base.focus) patch.focus = form.focus;
  return patch;
}

/** The line for what to watch for when it cannot be sent, `null` when it can. */
export function focusProblem(focus: string, t: T): string | null {
  const n = botPurposeLength(focus);
  if (n === 0) return t('lookAround.error.focusRequired');
  return n > LOOK_FOCUS_MAX ? t('lookAround.error.focusTooLong', { max: LOOK_FOCUS_MAX, count: n }) : null;
}

/** How the last look ended, in words: the number of suggestions when it reported, the words of §77's runs otherwise (a failure carries its reason). */
export function lookOutcomeText(l: Pick<BotLookAround, 'last_outcome' | 'last_suggestions' | 'error'>, t: T): string | null {
  if (l.last_outcome === null) return null;
  const n = l.last_suggestions ?? 0;
  if (l.last_outcome === 'ok' && n > 0) return n === 1 ? t('lookAround.outcome.suggestions.one') : t('lookAround.outcome.suggestions', { n });
  if (l.last_outcome === 'denied' && n > 0) return t('lookAround.outcome.suggestionsDenied', { n });
  return outcomeText({ outcome: l.last_outcome, reason: l.error }, t);
}

/** The line for the last look: `Last: 11/28 13:00, 2 suggestions`, or that there was none yet. */
export function lookLastText(l: Pick<BotLookAround, 'last_at' | 'last_outcome' | 'last_suggestions' | 'error'>, now: Date, lang: Lang | string, t: T): string {
  const outcome = lookOutcomeText(l, t);
  if (l.last_at === null || outcome === null) return t('lookAround.never');
  return t('lookAround.last', { when: checkedAtText(l.last_at, now, lang), outcome });
}

/** The line for "Look around now" being refused: 409 `bot_busy`. */
export function lookNowErrorText(err: unknown, t: T): string {
  if (err instanceof ApiError && err.status === 409 && err.code === 'bot_busy') return t('lookAround.run.busy');
  return t('lookAround.run.failed', { message: err instanceof Error ? err.message : '' });
}

/** The line for a refused or failed save. */
export function lookSaveErrorText(err: unknown, t: T): string {
  return t('lookAround.saveFailed', { message: err instanceof Error ? err.message : '' });
}
