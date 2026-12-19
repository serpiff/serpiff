// A bot's scheduled run as the chat sees it (docs/design.md §77): the marker line the server puts first in the run's user message, the
// quiet word `NO_REPLY` that ends a run with nothing to report, and the words of the lines drawn for a run. Derived from the text, so a
// live message and a transcript read after a restart (§67) are drawn alike. Pure.

import type { ScheduleDenial } from '../api/types';
import type { ChatItem } from './claudeChat';
import type { T } from '../i18n';
import { parseGithubMarker, parseLookAroundMarker, parseScheduledMarker, parseWorkerMarker, type GithubEvent, type RunTrigger, type ScheduledMarker, type WorkerReport } from './scheduleMarker';
import { parseSuggestions, type Suggestion, withoutSuggestionFence, withoutSuggestionFenceHtml } from './lookAround';
import { failureReasonText, whenText } from './schedules';

export { parseGithubMarker, parseScheduledMarker, parseWorkerMarker, type GithubEvent, type RunTrigger, type ScheduledMarker, type WorkerReport };
import type { Lang } from '../i18n';

/** The end of a reply that says there is nothing to report (Orca's check): the word, with the marks Markdown may put around it and a stop after it. */
const NO_REPLY_END = /(?:^|\s)[`*_]*NO_REPLY[`*_.!]*\s*$/;

/** Whether `text` ends with the quiet word. */
export function endsWithNoReply(text: string): boolean {
  return NO_REPLY_END.test(text);
}

/** `text` without the quiet word at its end (and the white space before it). */
export function stripNoReply(text: string): string {
  return text.replace(NO_REPLY_END, '').trimEnd();
}

/** The server's HTML of the same text, without the word at its end: the marks may be `<code>`, `<em>` or `<strong>`, and the word may be a paragraph of its own. */
export function stripNoReplyHtml(html: string): string {
  const mark = '(?:<(?:code|em|strong)>|[`*_])*NO_REPLY(?:<\\/(?:code|em|strong)>|[`*_.!])*';
  const end = new RegExp(`(^|\\s|>)${mark}\\s*(<\\/p>)?\\s*$`);
  return html.replace(end, '$1$2').replace(/<p>\s*<\/p>\s*$/, '').trimEnd();
}

/** The text being written, without a trailing word that may be growing into `NO_REPLY` (`N`, `NO_RE`, ...) or already is: it is shown only once it turns out to be something else. */
export function holdBackNoReply(partial: string): string {
  const m = /(^|\s)([`*_]*([A-Z_]+)[`*_.!]*)\s*$/.exec(partial);
  if (m === null || !'NO_REPLY'.startsWith(m[3])) return partial;
  return partial.slice(0, m.index + m[1].length);
}

/** `9:00` for a run of today, `11/27 9:00` for another day. */
export function runWhen(due: string, now: Date, lang: Lang | string): string {
  return whenText(due, now, lang);
}

/** The line a run's turn folds into when it had nothing to report. */
export function quietLineText(due: string, now: Date, lang: Lang | string, t: T, promptHead = ''): string {
  const when = runWhen(due, now, lang);
  return promptHead === '' ? t('scheduledRun.quiet', { when }) : t('scheduledRun.quietPrompt', { when, prompt: promptHead });
}

/** The divider line for the run's user message. */
export function dividerText(due: string, now: Date, lang: Lang | string, t: T): string {
  return t('scheduledRun.divider', { when: runWhen(due, now, lang) });
}

/** The names of a report's workers on one line, cut to `max` characters (`、` between them in Japanese). */
export function workerNames(workers: readonly WorkerReport[], lang: Lang | string, max = 40): string {
  const chars = [...workers.map((w) => w.name).join(lang === 'ja' ? '、' : ', ')];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/** The divider line of a worker's report. */
export function workerDividerText(due: string, now: Date, lang: Lang | string, t: T): string {
  return t('workerRun.divider', { when: runWhen(due, now, lang) });
}

/** The line a worker's report folds into when the bot had nothing to say about it. */
export function workerQuietLineText(due: string, now: Date, lang: Lang | string, t: T, workers: readonly WorkerReport[]): string {
  const when = runWhen(due, now, lang);
  const names = workerNames(workers, lang);
  return names === '' ? t('workerRun.quiet', { when }) : t('workerRun.quietNames', { when, names });
}

/** The failure line of a worker's run, with its reason in words. */
export function workerFailureLineText(due: string, reason: string | null, now: Date, lang: Lang | string, t: T): string {
  return t('workerRun.failed', { when: runWhen(due, now, lang), reason: failureReasonText(reason, t) });
}

/** How a worker ended, in words (`Exited: <reason>`). */
export function workerEndText(w: Pick<WorkerReport, 'end' | 'reason'>, t: T): string {
  switch (w.end) {
    case 'finished':
      return t('workerRun.end.finished');
    case 'exited':
      if (w.reason === null || w.reason === '') return t('workerRun.end.exitedPlain');
      return t('workerRun.end.exited', { reason: w.reason === 'account_error' ? t('schedules.reason.account_error') : w.reason });
    case 'stopped':
      return t('workerRun.end.stopped');
    case 'removed':
      return t('workerRun.end.removed');
    case 'interrupted':
      return t('workerRun.end.interrupted');
    default:
      return w.end;
  }
}

/** What one event is called in the folded line: `#1390のCI`, `#1390のコメント` (`#9のレビュー依頼`); the heading as written for a kind this version does not know. */
function githubShortName(e: GithubEvent, t: T): string {
  switch (e.kind) {
    case 'review_requested':
      return t('githubRun.short.review_requested', { number: e.number });
    case 'ci_failed':
    case 'ci_passed':
      return t('githubRun.short.ci', { number: e.number });
    case 'comment':
    case 'review':
    case 'review_comment':
      return t('githubRun.short.comment', { number: e.number });
    default:
      return t('githubRun.short.other', { number: e.number, heading: e.heading });
  }
}

/** The events of a GitHub run on one line, without repeats, cut to `max` characters (`、` between them in Japanese). */
export function githubNames(events: readonly GithubEvent[], lang: Lang | string, t: T, max = 40): string {
  const names = [...new Set(events.map((e) => githubShortName(e, t)))];
  const chars = [...names.join(lang === 'ja' ? '、' : ', ')];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/** The divider line of a GitHub run. */
export function githubDividerText(due: string, now: Date, lang: Lang | string, t: T): string {
  return t('githubRun.divider', { when: runWhen(due, now, lang) });
}

/** The line a GitHub run folds into when the bot had nothing to say about it. */
export function githubQuietLineText(due: string, now: Date, lang: Lang | string, t: T, events: readonly GithubEvent[]): string {
  const when = runWhen(due, now, lang);
  const names = githubNames(events, lang, t);
  return names === '' ? t('githubRun.quiet', { when }) : t('githubRun.quietNames', { when, names });
}

/** The failure line of a GitHub run, with its reason in words. */
export function githubFailureLineText(due: string, reason: string | null, now: Date, lang: Lang | string, t: T): string {
  return t('githubRun.failed', { when: runWhen(due, now, lang), reason: failureReasonText(reason, t) });
}

/** What kind an event is, in words (`CI失敗`, `aliceのコメント`; a bot's name has `(bot)`). */
export function githubKindText(e: GithubEvent, t: T): string {
  const who = e.author === null ? t('githubRun.someone') : e.bot ? `${e.author}(bot)` : e.author;
  switch (e.kind) {
    case 'review_requested':
      return t('githubRun.kind.review_requested');
    case 'ci_failed':
      return t('githubRun.kind.ci_failed');
    case 'ci_passed':
      return t('githubRun.kind.ci_passed');
    case 'comment':
      return t('githubRun.kind.comment', { who });
    case 'review': {
      const state = e.state === 'APPROVED' ? t('githubRun.review.approved') : e.state === 'CHANGES_REQUESTED' ? t('githubRun.review.changes') : t('githubRun.review.commented');
      return t('githubRun.kind.review', { who, state });
    }
    case 'review_comment':
      return t('githubRun.kind.review_comment', { who });
    default:
      return e.heading;
  }
}

/** The divider line of a look around. */
export function lookAroundDividerText(due: string, now: Date, lang: Lang | string, t: T): string {
  return t('lookRun.divider', { when: runWhen(due, now, lang) });
}

/** The line a look around folds into when the bot had nothing to report. */
export function lookAroundQuietLineText(due: string, now: Date, lang: Lang | string, t: T): string {
  return t('lookRun.quiet', { when: runWhen(due, now, lang) });
}

/** The failure line of a look around, with its reason in words. */
export function lookAroundFailureLineText(due: string, reason: string | null, now: Date, lang: Lang | string, t: T): string {
  return t('lookRun.failed', { when: runWhen(due, now, lang), reason: failureReasonText(reason, t) });
}

/** `Edit SOUL.md, Bash touch t.txt`. */
export function denialsText(denials: readonly ScheduleDenial[]): string {
  return denials.map((d) => `${d.tool} ${d.target}`.trim()).join(', ');
}

/** The failure line of a run, with its reason in words. */
export function failureLineText(due: string, reason: string | null, now: Date, lang: Lang | string, t: T): string {
  return t('scheduledRun.failed', { when: runWhen(due, now, lang), reason: failureReasonText(reason, t) });
}

// ---- The timeline's grouping --------------------------------------------------------------

type UserItem = Extract<ChatItem, { kind: 'user' }>;
type EndItem = Extract<ChatItem, { kind: 'scheduled_end' }>;

/** One entry of the timeline: an item as it is, or a scheduled run's turn (from its marker message to its end, or to the next user message). */
export type TimelineEntry =
  | { kind: 'item'; item: ChatItem }
  | {
      kind: 'run';
      user: UserItem;
      /** What woke the bot (§77 a schedule, §80 workers that stopped, §81 events on GitHub). */
      trigger: RunTrigger;
      /** A schedule's: the due time and the owner's prompt. A worker's: the report time and no prompt (the cards say it). */
      marker: ScheduledMarker;
      /** The cards of a worker's report, one per worker (none for a schedule). */
      workers: WorkerReport[];
      /** The cards of a GitHub run, one per event (none for the others). */
      events: GithubEvent[];
      /** The suggestion cards of a look around (docs/design.md §84): after the assistant item `itemId`, the last reply of a run that has ended well (none while it goes on, and none for another kind of run). */
      suggestions: { itemId: number; cards: Suggestion[] } | null;
      /** What the turn did, after the marker message (and up to its end). */
      items: ChatItem[];
      end: EndItem | null;
      /** Nothing to report: the whole turn folds into one line. */
      quiet: boolean;
      /** The assistant items whose text ends with the quiet word and has more before it: shown without the word. */
      stripped: Map<number, { markdown: string; html: string }>;
    };

/** Splits the items into entries. `busy`: a turn is in progress, so a run still open is not settled and nothing folds yet.
 * A turn is quiet (one folded line) when the run ended `no_reply` or, without an end, it is settled and its last text ends with the word,
 * whatever text comes before the word. Its text is shown without the word wherever it is shown. */
export function groupTimeline(items: readonly ChatItem[], busy: boolean): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    const scheduled = item.kind === 'user' ? parseScheduledMarker(item.text) : null;
    const reported = item.kind === 'user' && scheduled === null ? parseWorkerMarker(item.text) : null;
    const github = item.kind === 'user' && scheduled === null && reported === null ? parseGithubMarker(item.text) : null;
    const look = item.kind === 'user' && scheduled === null && reported === null && github === null ? parseLookAroundMarker(item.text) : null;
    const marker: ScheduledMarker | null =
      scheduled ?? (reported === null ? (github === null ? (look === null ? null : { due: look.due, prompt: '' }) : { due: github.due, prompt: '' }) : { due: reported.due, prompt: '' });
    if (item.kind !== 'user' || marker === null) {
      entries.push({ kind: 'item', item });
      i++;
      continue;
    }
    const inner: ChatItem[] = [];
    let end: EndItem | null = null;
    let j = i + 1;
    const trigger: RunTrigger = reported !== null ? 'worker' : github !== null ? 'github' : look !== null ? 'look_around' : 'schedule';
    while (j < items.length && items[j].kind !== 'user') {
      const next = items[j];
      // The end of another run (a different due or kind of run: one that failed before sending its prompt, put after this turn) is its own line, not this turn's.
      if (next.kind === 'scheduled_end' && (next.due !== marker.due || next.trigger !== trigger)) break;
      inner.push(next);
      j++;
      if (next.kind === 'scheduled_end') {
        end = next;
        break;
      }
    }
    const reachesEnd = j >= items.length;
    const settled = end !== null || !(reachesEnd && busy);
    let lastText: Extract<ChatItem, { kind: 'assistant' }> | null = null;
    for (const x of inner) if (x.kind === 'assistant') lastText = x;
    const stripped = new Map<number, { markdown: string; html: string }>();
    let quiet = false;
    const clean = end === null || (end.outcome !== 'failed' && end.denials.length === 0);
    const said = lastText !== null && endsWithNoReply(lastText.markdown);
    // With an end, the server's word on it decides; the text alone decides only for a history that has no end.
    const folds = clean && settled && (end !== null ? end.outcome === 'no_reply' : said);
    const rest = lastText === null ? '' : stripNoReply(lastText.markdown);
    // A run that had nothing to report folds even when its reply says something before the word: the text shows when it is opened.
    if (folds) quiet = true;
    if (said && lastText !== null) stripped.set(lastText.id, { markdown: rest, html: stripNoReplyHtml(lastText.html) });
    // The suggestions of a look around: the last closed fence of its last reply is not shown as text, and, once the run has ended well, is drawn as cards (a failed run's reply is shown as it is).
    let suggestions: { itemId: number; cards: Suggestion[] } | null = null;
    if (trigger === 'look_around' && lastText !== null && !said && !(end !== null && end.outcome === 'failed')) {
      const without = withoutSuggestionFence(lastText.markdown);
      if (without !== null) {
        stripped.set(lastText.id, { markdown: without, html: withoutSuggestionFenceHtml(lastText.html, lastText.markdown) });
        const cards = settled ? parseSuggestions(lastText.markdown) : [];
        if (cards.length > 0) suggestions = { itemId: lastText.id, cards };
      }
    }
    entries.push({ kind: 'run', user: item, trigger, marker, workers: reported?.workers ?? [], events: github?.events ?? [], items: inner, end, quiet, stripped, suggestions });
    i = j;
  }
  return entries;
}

/** Whether the run being written is a look around (the last entry, with no end yet): a suggestions fence in the answer is held back. */
export function inOpenLookAround(entries: readonly TimelineEntry[]): boolean {
  const last = entries[entries.length - 1];
  return last !== undefined && last.kind === 'run' && last.end === null && last.trigger === 'look_around';
}

/** Whether the run being written (the last entry, with no end yet) is where the answer in progress goes: its trailing `NO_R…` is held back. */
export function inOpenRun(entries: readonly TimelineEntry[]): boolean {
  const last = entries[entries.length - 1];
  return last !== undefined && last.kind === 'run' && last.end === null;
}
