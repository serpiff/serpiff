import { describe, expect, it } from 'vitest';

import { messageTimeText, messageTimeTitle, timedAssistantIds } from './chatTimes';
import type { ChatItem } from './claudeChat';
import { groupTimeline } from './scheduledRun';

const AT = '2026-12-03T01:11:02.000Z';
/** `AT` in the local time, and the end of the same local day (so that "today" does not depend on the zone). */
const local = new Date(AT);
const sameDay = new Date(local.getFullYear(), local.getMonth(), local.getDate(), 23, 59);

describe('messageTimeText', () => {
  const clock = `${local.getHours()}:${String(local.getMinutes()).padStart(2, '0')}`;
  const md = `${local.getMonth() + 1}/${local.getDate()}`;
  it('is the clock alone for today', () => {
    expect(messageTimeText(AT, sameDay, 'ja')).toBe(clock);
    expect(messageTimeText(AT, sameDay, 'en')).toBe(clock);
  });
  it('adds the date for another day of the year', () => {
    // Another day of the same year, whatever the zone: the 1st, or the 2nd when `AT` is the 1st.
    const later = new Date(local.getFullYear(), local.getMonth(), local.getDate() === 1 ? 2 : 1, 8, 0);
    expect(messageTimeText(AT, later, 'ja')).toBe(`${md} ${clock}`);
    expect(messageTimeText(AT, later, 'en')).toMatch(/^[A-Z][a-z]{2} \d+ \d+:\d\d$/);
  });
  it('adds the year for another year', () => {
    const next = new Date(local.getFullYear() + 1, 5, 1);
    expect(messageTimeText(AT, next, 'ja')).toBe(`${local.getFullYear()}/${md} ${clock}`);
    expect(messageTimeText(AT, next, 'en')).toMatch(new RegExp(`^[A-Z][a-z]{2} \\d+, ${local.getFullYear()} ${clock}$`));
  });
  it('is null for what is not a time', () => {
    expect(messageTimeText('yesterday', sameDay, 'en')).toBeNull();
  });
});

describe('messageTimeTitle', () => {
  const sec = String(local.getSeconds()).padStart(2, '0');
  const hm = `${local.getHours()}:${String(local.getMinutes()).padStart(2, '0')}`;
  it('has the seconds and the date in full', () => {
    expect(messageTimeTitle(AT, 'ja')).toBe(`${local.getFullYear()}/${local.getMonth() + 1}/${local.getDate()} ${hm}:${sec}`);
    expect(messageTimeTitle(AT, 'en')).toMatch(new RegExp(`^[A-Z][a-z]{2} ${local.getDate()}, ${local.getFullYear()} ${hm}:${sec}$`));
    expect(messageTimeTitle('x', 'en')).toBeNull();
  });
});

let id = 0;
const user = (text = 'hi', at: string | undefined = AT): ChatItem => ({ kind: 'user', id: ++id, text, attachments: [], ...(at !== undefined ? { at } : {}) });
const say = (at: string | null = AT): ChatItem => ({ kind: 'assistant', id: ++id, markdown: 'a', html: '<p>a</p>', ...(at !== null ? { at } : {}) });
const tool = (): ChatItem => ({ kind: 'tool', id: ++id, toolUseId: `t${id}`, name: 'Read', input: {}, result: null, fromHistory: false });
const ended = (item: ChatItem): ChatItem => ({ ...item, turnEnd: true }) as ChatItem;
const timed = (items: ChatItem[], busy: boolean) => timedAssistantIds(groupTimeline(items, busy), busy);
const MARKER = '[serpiff scheduled run · 2026-12-03 09:00]\nCheck\n\n---\nserpiff sent this on a schedule.';

describe('timedAssistantIds', () => {
  it('is the last text of a turn, with tool rows between the texts', () => {
    const a = say();
    const b = say();
    expect([...timed([user(), a, tool(), b, tool()], false)]).toEqual([b.id]);
  });
  it('is none while the turn is in progress, for the last turn only', () => {
    const a1 = say();
    const a2 = say();
    expect([...timed([user(), a1, user(), a2], true)]).toEqual([a1.id]);
  });
  it('is one per turn when it has ended', () => {
    const a1 = say();
    const a2 = say();
    expect([...timed([user(), a1, user(), a2], false)]).toEqual([a1.id, a2.id]);
  });
  it('is a history that starts with Claude, and none without a time', () => {
    const a = say();
    expect([...timed([a, user(), say(null)], false)]).toEqual([a.id]);
  });
  it('is none in a scheduled run, but the next turn of the owner has it', () => {
    const inRun = say();
    const mine = say();
    expect([...timed([user(MARKER), inRun, user('later'), mine], false)]).toEqual([mine.id]);
  });
  it('is split at a turnEnd mark: a turn the parent begins by itself after a result is another turn', () => {
    const first = ended(say());
    const second = say();
    expect([...timed([user(), first, second], false)]).toEqual([first.id, second.id]);
    // The second is still in progress: only the first.
    expect([...timed([user(), first, second], true)]).toEqual([first.id]);
  });
  it('is none after a run cut by the end of another due, up to the next message', () => {
    const run = [user(MARKER), say()];
    const leftover = say();
    const later = say();
    const other: ChatItem = { kind: 'scheduled_end', id: ++id, trigger: 'schedule', scheduleId: 1, due: '2026-12-02 09:00', manual: false, outcome: 'failed', reason: 'timeout', denials: [], disabled: false };
    expect([...timed([...run, other, leftover, user('later'), later], false)]).toEqual([later.id]);
  });
});
