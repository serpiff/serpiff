// The scheduled run in the chat (docs/design.md §77): the marker line, the quiet word, what is held back while it is written, the grouping of
// the timeline, and the lines' words.

import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import type { ChatItem } from './claudeChat';
import {
  denialsText,
  dividerText,
  endsWithNoReply,
  failureLineText,
  groupTimeline,
  holdBackNoReply,
  inOpenRun,
  parseScheduledMarker,
  quietLineText,
  stripNoReply,
  stripNoReplyHtml,
} from './scheduledRun';

const en = translator('en');
const ja = translator('ja');
const NOW = new Date(2026, 10, 28, 12, 0);

const MARKER = '[serpiff scheduled run · 2026-11-28 09:00]\nCheck the PRs\nand CI\n\n---\nserpiff sent this on a schedule; your owner is not watching this run. End your reply with the single word NO_REPLY.';

describe('parseScheduledMarker', () => {
  it('reads the due time and the owner\'s prompt up to the separator', () => {
    expect(parseScheduledMarker(MARKER)).toEqual({ due: '2026-11-28 09:00', prompt: 'Check the PRs\nand CI' });
  });
  it('takes the rest as the prompt when there is no separator', () => {
    expect(parseScheduledMarker('[serpiff scheduled run · 2026-11-28 09:00]\nJust this')).toEqual({ due: '2026-11-28 09:00', prompt: 'Just this' });
  });
  it('cuts at the server\'s own note, so a rule inside the owner\'s prompt stays', () => {
    const text = '[serpiff scheduled run · 2026-11-28 09:00]\nPart one\n\n---\nPart two\n\n---\nserpiff sent this on a schedule; end with NO_REPLY.';
    expect(parseScheduledMarker(text)?.prompt).toBe('Part one\n\n---\nPart two');
  });
  it('is not a marker unless the text starts with the line', () => {
    expect(parseScheduledMarker('hello\n[serpiff scheduled run · 2026-11-28 09:00]\nx')).toBeNull();
    expect(parseScheduledMarker('[serpiff scheduled run · 2026-11-28 09:00] x')).toBeNull();
    expect(parseScheduledMarker('[serpiff scheduled run · tomorrow]\nx')).toBeNull();
    expect(parseScheduledMarker('')).toBeNull();
  });
});

describe('the quiet word', () => {
  it.each(['NO_REPLY', 'Nothing new.\nNO_REPLY', 'done `NO_REPLY`', 'done **NO_REPLY**', 'done NO_REPLY.', 'done _NO_REPLY_!  \n'])('ends with it: %j', (text) => {
    expect(endsWithNoReply(text)).toBe(true);
  });
  it.each(['', 'NO_REPLY is the word', 'XNO_REPLY', 'NO_REPLYX', 'NO REPLY', 'no_reply'])('does not: %j', (text) => {
    expect(endsWithNoReply(text)).toBe(false);
  });
  it('strips it with the white space before it', () => {
    expect(stripNoReply('Nothing new.\n\nNO_REPLY')).toBe('Nothing new.');
    expect(stripNoReply('NO_REPLY')).toBe('');
    expect(stripNoReply('a `NO_REPLY`.')).toBe('a');
  });
  it('strips it from the server\'s HTML, in its own paragraph or after text', () => {
    expect(stripNoReplyHtml('<p>Nothing new.</p>\n<p>NO_REPLY</p>')).toBe('<p>Nothing new.</p>');
    expect(stripNoReplyHtml('<p>Nothing new. <code>NO_REPLY</code></p>')).toBe('<p>Nothing new. </p>');
    expect(stripNoReplyHtml('<p>Nothing new. NO_REPLY</p>')).toBe('<p>Nothing new. </p>');
    expect(stripNoReplyHtml('<p>No marker here</p>')).toBe('<p>No marker here</p>');
  });
});

describe('holdBackNoReply', () => {
  it.each([
    ['', ''],
    ['Checking', 'Checking'],
    ['Checking. N', 'Checking. '],
    ['Checking. NO', 'Checking. '],
    ['Checking. NO_', 'Checking. '],
    ['Checking. NO_REP', 'Checking. '],
    ['Checking. NO_REPLY', 'Checking. '],
    ['Checking. `NO_REPLY`', 'Checking. '],
    ['Checking. NO_REPLY  ', 'Checking. '],
    ['N', ''],
    ['NO_REPLY', ''],
    ['Checking. NOTE', 'Checking. NOTE'],
    ['Checking. NO_X', 'Checking. NO_X'],
    ['Checking. NO_REPLY then more', 'Checking. NO_REPLY then more'],
    ['Checking. No', 'Checking. No'],
  ])('%j shows as %j', (partial, shown) => {
    expect(holdBackNoReply(partial)).toBe(shown);
  });
});

let id = 0;
const user = (text: string): ChatItem => ({ kind: 'user', id: ++id, text, attachments: [] });
const assistant = (markdown: string): ChatItem => ({ kind: 'assistant', id: ++id, markdown, html: `<p>${markdown}</p>` });
const tool = (): ChatItem => ({ kind: 'tool', id: ++id, toolUseId: `t${id}`, name: 'Read', input: {}, result: null, fromHistory: false });
const end = (over: Partial<Extract<ChatItem, { kind: 'scheduled_end' }>> = {}): ChatItem => ({
  kind: 'scheduled_end',
  id: ++id,
  trigger: 'schedule',
  scheduleId: 1,
  due: '2026-11-28 09:00',
  manual: false,
  outcome: 'ok',
  reason: null,
  denials: [],
  disabled: false,
  ...over,
});

describe('groupTimeline', () => {
  it('leaves an end of another due after a turn as its own line, not the turn\'s end', () => {
    const other = end({ due: '2026-11-28 09:05', outcome: 'failed', reason: 'timeout' });
    const entries = groupTimeline([user(MARKER), assistant('Found 2 PRs.'), other], false);
    expect(entries.map((e) => e.kind)).toEqual(['run', 'item']);
    expect(entries[0]).toMatchObject({ kind: 'run', end: null, quiet: false });
    expect((entries[0] as { items: ChatItem[] }).items).toHaveLength(1);
    expect(entries[1]).toMatchObject({ kind: 'item', item: other });
  });

  it('leaves an end of another kind of run of the same minute as its own line too', () => {
    const worker = end({ trigger: 'worker', scheduleId: null, outcome: 'failed', reason: 'bot_folder_missing' });
    const entries = groupTimeline([user(MARKER), assistant('Found 2 PRs.'), worker], false);
    expect(entries.map((e) => e.kind)).toEqual(['run', 'item']);
    expect(entries[0]).toMatchObject({ kind: 'run', end: null });
  });

  it('leaves an owner\'s turn as it is', () => {
    const items = [user('hi'), assistant('hello NO_REPLY')];
    const entries = groupTimeline(items, false);
    expect(entries.map((e) => e.kind)).toEqual(['item', 'item']);
  });

  it('makes a turn of a marker message to the next user message', () => {
    const items = [user(MARKER), tool(), assistant('Found 2 PRs.'), user('thanks')];
    const entries = groupTimeline(items, false);
    expect(entries.map((e) => e.kind)).toEqual(['run', 'item']);
    const run = entries[0];
    if (run.kind !== 'run') throw new Error();
    expect(run.items).toHaveLength(2);
    expect(run.quiet).toBe(false);
  });

  it('folds a turn whose last text is only the word (without an end, once settled)', () => {
    const entries = groupTimeline([user(MARKER), tool(), assistant('Checking the PRs.'), tool(), assistant('NO_REPLY')], false);
    expect(entries[0]).toMatchObject({ kind: 'run', quiet: true });
  });

  it('folds on the end\'s no_reply even with no text at all', () => {
    const entries = groupTimeline([user(MARKER), end({ outcome: 'no_reply' })], false);
    expect(entries[0]).toMatchObject({ kind: 'run', quiet: true });
  });

  it('does not fold a turn still being written', () => {
    const entries = groupTimeline([user(MARKER), assistant('NO_REPLY')], true);
    expect(entries[0]).toMatchObject({ kind: 'run', quiet: false });
    expect(inOpenRun(entries)).toBe(true);
  });

  it('folds once it has ended, busy or not', () => {
    const entries = groupTimeline([user(MARKER), assistant('NO_REPLY'), end({ outcome: 'no_reply' })], true);
    expect(entries[0]).toMatchObject({ kind: 'run', quiet: true });
    expect(inOpenRun(entries)).toBe(false);
  });

  it('folds a no_reply run even when text comes before the word; the text is kept without the word', () => {
    const text = assistant('Two PRs wait.\n\nNO_REPLY');
    const entries = groupTimeline([user(MARKER), text, end({ outcome: 'no_reply' })], false);
    const run = entries[0];
    if (run.kind !== 'run') throw new Error();
    expect(run.quiet).toBe(true);
    expect(run.stripped.get(text.id)?.markdown).toBe('Two PRs wait.');
  });

  it('folds a history with no end whose last text ends with the word, whatever comes before', () => {
    const entries = groupTimeline([user(MARKER), assistant('No new PRs since last check.\n\nNO_REPLY')], false);
    expect(entries[0]).toMatchObject({ kind: 'run', quiet: true });
  });

  it('with an end, only its no_reply folds; a denied run strips the word from its text', () => {
    const t = assistant('NO_REPLY');
    const denied = groupTimeline([user(MARKER), t, end({ outcome: 'ok' })], false)[0];
    if (denied.kind !== 'run') throw new Error();
    expect(denied.quiet).toBe(false);
    expect(denied.stripped.get(t.id)?.markdown).toBe('');
    const t2 = assistant('Could not.\nNO_REPLY');
    const d2 = groupTimeline([user(MARKER), t2, end({ outcome: 'denied', denials: [{ tool: 'Edit', target: 'SOUL.md' }] })], false)[0];
    if (d2.kind !== 'run') throw new Error();
    expect(d2.quiet).toBe(false);
    expect(d2.stripped.get(t2.id)?.markdown).toBe('Could not.');
  });

  it('strips the word from an unsettled turn\'s text, so it never flashes', () => {
    const t = assistant('Looking. NO_REPLY');
    const open = groupTimeline([user(MARKER), t], true)[0];
    if (open.kind !== 'run') throw new Error();
    expect(open.stripped.get(t.id)?.markdown).toBe('Looking.');
  });

  it('never folds a failure or a turn with refusals', () => {
    expect(groupTimeline([user(MARKER), assistant('NO_REPLY'), end({ outcome: 'failed', reason: 'timeout' })], false)[0]).toMatchObject({ quiet: false });
    expect(groupTimeline([user(MARKER), assistant('NO_REPLY'), end({ outcome: 'denied', denials: [{ tool: 'Edit', target: 'SOUL.md' }] })], false)[0]).toMatchObject({ quiet: false });
  });

  it('ends a run at its end item: what follows is the owner\'s own timeline', () => {
    const entries = groupTimeline([user(MARKER), assistant('Report'), end(), assistant('A turn of its own')], false);
    expect(entries.map((e) => e.kind)).toEqual(['run', 'item']);
  });

  it('makes one run of each marker message', () => {
    const entries = groupTimeline([user(MARKER), assistant('NO_REPLY'), user(MARKER.replace('09:00', '10:00')), assistant('Report')], false);
    expect(entries.map((e) => e.kind)).toEqual(['run', 'run']);
    expect(entries.map((e) => e.kind === 'run' && e.quiet)).toEqual([true, false]);
  });
});

describe('the words', () => {
  it('words the divider and the quiet line, with the date when it is not today', () => {
    expect(dividerText('2026-11-28 09:00', NOW, 'ja', ja)).toBe('9:00の定期実行');
    expect(dividerText('2026-11-27 09:00', NOW, 'ja', ja)).toBe('11/27 9:00の定期実行');
    expect(dividerText('2026-11-28 09:00', NOW, 'en', en)).toBe('Scheduled run, 9:00');
    expect(dividerText('2026-11-27 09:00', NOW, 'en', en)).toBe('Scheduled run, Nov 27 9:00');
    expect(quietLineText('2026-11-28 09:00', NOW, 'ja', ja)).toBe('9:00の定期実行：報告なし');
    expect(quietLineText('2026-11-28 09:00', NOW, 'en', en)).toBe('Scheduled run, 9:00: nothing to report');
  });

  it('words a failure with its reason', () => {
    expect(failureLineText('2026-11-28 09:00', 'timeout', NOW, 'ja', ja)).toBe('9:00の定期実行は失敗しました（時間切れ）');
    expect(failureLineText('2026-11-28 09:00', 'timeout', NOW, 'en', en)).toBe('The scheduled run at 9:00 failed (timed out)');
    expect(failureLineText('2026-11-28 09:00', 'result text as it is', NOW, 'en', en)).toBe('The scheduled run at 9:00 failed (result text as it is)');
  });

  it('lists what was refused', () => {
    expect(denialsText([{ tool: 'Edit', target: 'SOUL.md' }, { tool: 'Bash', target: 'touch t.txt' }])).toBe('Edit SOUL.md, Bash touch t.txt');
  });
});
