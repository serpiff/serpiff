// The time under a chat message (docs/design.md §47 "発言の時刻"): the text, and which messages carry it. Pure, so the timeline and its tests share it.

import type { Lang } from '../i18n';
import type { ChatItem } from './claudeChat';
import type { TimelineEntry } from './scheduledRun';
import { localParts, shortMonth, whenOfParts } from './schedules';

/** `at` (UTC, ISO 8601) as the line under a bubble: `9:41` today, `11/27 9:41` another day, `2025/11/27 9:41` another year (en `Nov 27 9:41`, `Nov 27, 2025 9:41`), in the local time. `null` when `at` is not a time. */
export function messageTimeText(at: string, now: Date, lang: Lang | string): string | null {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? null : whenOfParts(localParts(d), now, lang);
}

/** `at` to the second, for the line's `title`: `2026/12/3 9:41:12`, en `Dec 3, 2026 9:41:12`. `null` when `at` is not a time. */
export function messageTimeTitle(at: string, lang: Lang | string): string | null {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  const p = localParts(d);
  const time = `${p.hour}:${String(p.minute).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  if (lang === 'ja') return `${p.year}/${p.month}/${p.day} ${time}`;
  return `${shortMonth(p.month)} ${p.day}, ${p.year} ${time}`;
}

/**
 * The ids of the assistant items that carry a time: the last text bubble of each turn that has ended.
 * A turn is what follows a user message up to the next one, or up to a `turnEnd` mark (the live `result`; a turn the parent begins by itself after it is another turn, §65); it has ended when another message follows it,
 * or when nothing is in progress (`busy` false: the `result` came, or it is a history). The turns of a
 * scheduled run, a worker's report, a GitHub run and a look around (`run` entries) carry none: their divider says when.
 */
export function timedAssistantIds(entries: readonly TimelineEntry[], busy: boolean): Set<number> {
  const ids = new Set<number>();
  const held: { item: ChatItem | null } = { item: null };
  // After a run entry, until the next message: its leftovers are not a turn of the user's.
  let skipping = false;
  const close = (ended: boolean) => {
    const last = held.item;
    if (last !== null && ended && last.kind === 'assistant' && last.at !== undefined) ids.add(last.id);
    held.item = null;
  };
  for (const entry of entries) {
    if (entry.kind === 'run') {
      close(true);
      skipping = true;
    } else if (entry.item.kind === 'user') {
      close(true);
      skipping = false;
    } else if (entry.item.kind === 'assistant' && !skipping) {
      held.item = entry.item;
      if (entry.item.turnEnd === true) close(true);
    }
  }
  close(!busy);
  return ids;
}
