// A bot's scheduled run in the chat's state (docs/design.md §77): the run is tracked from `started` to `ended`, the end leaves no process,
// a message is held for the run and starts the conversation (resuming) once it ends, and a `scheduled_running` refusal puts the message back.

import { describe, expect, it } from 'vitest';

import {
  type ChatAction,
  type ChatState,
  chatErrorMessage,
  chatReducer,
  decideSend,
  initialChatState,
  nextQueued,
  rewindDisabledReason,
  type ServerEvent,
  type StartedEnd,
} from './claudeChat';
import { translator } from '../i18n';

const run = (state: ChatState, ...actions: (ChatAction | ServerEvent)[]): ChatState =>
  actions.reduce((s, a) => chatReducer(s, 'type' in a && ['server', 'open', 'closed'].includes(a.type) ? (a as ChatAction) : ({ type: 'server', event: a as ServerEvent } as ChatAction)), state);

const started: ServerEvent = { type: 'scheduled_run', phase: 'started', schedule_id: 3, due: '2026-11-28 09:00', manual: false };
const ended = (over: Partial<Extract<ServerEvent, { type: 'scheduled_run' }>> = {}): ServerEvent => ({ type: 'scheduled_run', phase: 'ended', schedule_id: 3, due: '2026-11-28 09:00', manual: false, outcome: 'ok', ...over });
const ready = (over: Partial<ChatState> = {}): ChatState => ({ ...initialChatState(), ready: true, ...over });
const marker = '[serpiff scheduled run · 2026-11-28 09:00]\nCheck\n\n---\nnote';

describe('the run in the state', () => {
  it('is going from started to ended, and busy meanwhile', () => {
    const s = run(ready({ running: true, sessionId: 's1' }), started);
    expect(s.scheduledRun).toMatchObject({ trigger: 'schedule', scheduleId: 3, due: '2026-11-28 09:00', manual: false });
    expect(s.busy).toBe(true);
  });

  it('ends with no process: running false, not busy, the end kept as an item', () => {
    const s = run(ready({ running: true, sessionId: 's1' }), started, { type: 'user', text: marker }, { type: 'partial', text: 'abc' }, ended({ outcome: 'failed', reason: 'timeout', denials: [{ tool: 'Edit', target: 'SOUL.md' }], disabled: true }));
    expect(s.scheduledRun).toBeNull();
    expect(s.running).toBe(false);
    expect(s.busy).toBe(false);
    expect(s.partial).toBe('');
    expect(s.sessionId).toBe('s1');
    expect(s.items[s.items.length - 1]).toMatchObject({ kind: 'scheduled_end', outcome: 'failed', reason: 'timeout', disabled: true, denials: [{ tool: 'Edit', target: 'SOUL.md' }] });
  });

  it('takes an ended without a started', () => {
    const s = run(ready({ running: true }), ended({ outcome: 'no_reply' }));
    expect(s.scheduledRun).toBeNull();
    expect(s.running).toBe(false);
    expect(s.items).toHaveLength(1);
  });

  it('is seen again by a replay (events kept by the server) and is gone with the connection', () => {
    let s = run(ready(), { type: 'open' }, started, { type: 'replayed', running: true, busy: true, session_id: 's1', model: 'opus', permission_mode: 'default', effort: null });
    expect(s.scheduledRun).not.toBeNull();
    s = run(s, { type: 'closed' });
    expect(s.scheduledRun).toBeNull();
  });
});

describe('sending during a run', () => {
  it('holds the message for the run, whatever running says', () => {
    const s = run(ready({ running: true, sessionId: 's1' }), started);
    expect(decideSend(s, 'hi')).toEqual({ action: 'queue', forRun: true });
    expect(decideSend({ ...s, running: false }, 'hi')).toEqual({ action: 'queue', forRun: true });
  });

  it('starts the conversation, resuming, for a held message once the run ended', () => {
    let s = run(ready({ running: true, sessionId: 's1' }), started);
    s = chatReducer(s, { type: 'queue', text: 'hi', attachments: [], forRun: true });
    expect(nextQueued(s)).toBeNull();
    s = run(s, ended());
    expect(nextQueued(s)).toMatchObject({ text: 'hi', forRun: true });
    expect(s.running).toBe(false);
    expect(decideSend(s, 'again')).toEqual({ action: 'start', resume: { session_id: 's1', fork: false } });
  });

  it('does not start for a message that waited for a permission (it is never held without a process)', () => {
    const s = chatReducer(ready({ running: false }), { type: 'queue', text: 'hi' });
    expect(nextQueued(s)).toBeNull();
    expect(nextQueued({ ...s, running: true })).toMatchObject({ text: 'hi' });
  });
});

describe('a scheduled_running refusal', () => {
  const refusal: ServerEvent = { type: 'error', status: 409, code: 'scheduled_running', message: 'a scheduled run is going' };

  it('puts a refused send back into the queue instead of an error, and holds it until the run is known', () => {
    let s = ready({ running: true, sessionId: 's1' });
    s = chatReducer(s, { type: 'sent', text: 'hello' });
    s = run(s, refusal);
    expect(s.error).toBeNull();
    expect(s.queued).toEqual([{ text: 'hello', attachments: [], forRun: true }]);
    expect(s.runRefused).toBe(true);
    // Not sent again until a run event says where it stands.
    expect(nextQueued(s)).toBeNull();
    s = run(s, started, ended());
    expect(nextQueued(s)).toMatchObject({ text: 'hello' });
  });

  it('is not an error for a send the echo of which came', () => {
    let s = ready({ running: true });
    s = chatReducer(s, { type: 'sent', text: 'hello' });
    s = run(s, { type: 'user', text: 'hello' }, refusal);
    expect(s.queued).toEqual([]);
    expect(s.error).toBeNull();
  });

  it('puts a refused start of a message back too, and ignores the paired send\'s refusal', () => {
    let s = ready({ running: false, sessionId: 's1' });
    s = chatReducer(s, { type: 'starting', paired: true, resume: { session_id: 's1', fork: false }, text: 'hello', attachments: [] });
    s = run(s, refusal);
    expect(s.starts).toBe(0);
    expect(s.running).toBe(false);
    expect(s.queued).toEqual([{ text: 'hello', attachments: [], forRun: true }]);
    expect(s.error).toBeNull();
    s = run(s, refusal);
    expect(s.queued).toHaveLength(1);
    expect(s.error).toBeNull();
    expect(s.pairedSends).toBe(0);
  });

  it('says nothing for what is not a message (set_model, permission, rewind)', () => {
    const s = run(ready({ running: true }), refusal);
    expect(s.error).toBeNull();
    expect(s.queued).toEqual([]);
  });

  it('is worded when it does show (a picked conversation was refused)', () => {
    const s = chatReducer(ready(), { type: 'select', target: { session_id: 'x', fork: false } });
    const refused = run(s, refusal);
    expect(refused.error).toMatchObject({ code: 'scheduled_running' });
    expect(chatErrorMessage(refused.error!, translator('en'))).toBe('A run is going. Try again when it ends.');
  });
});

describe('review fixes', () => {
  const stopped = (over = {}): ServerEvent => ended({ outcome: 'failed', reason: 'stopped', ...over });

  it('cannot rewind while a run holds the conversation, even when busy is false', () => {
    const t = translator('en');
    const s = run(ready({ running: true }), started);
    expect(rewindDisabledReason({ ...s, busy: false }, t)).toBe(t('claudeChat.rewind.busy'));
    expect(rewindDisabledReason(ready({ running: true }), t)).toBeNull();
  });

  it('shows a refusal of the rewind in the dialog instead of waiting for ever', () => {
    let s = ready({ running: true });
    s = chatReducer(s, { type: 'rewindOpen', messageId: 'u1', text: 'x' });
    s = run(s, { type: 'error', status: 409, code: 'scheduled_running', message: 'run' });
    expect(s.rewind?.error).toMatchObject({ code: 'scheduled_running' });
    s = chatReducer({ ...s, rewind: { ...s.rewind!, error: null, preview: { can_rewind: true, changed: [], insertions: 0, deletions: 0 } } }, { type: 'rewindSubmit', choice: 'both' });
    s = run(s, { type: 'error', status: 409, code: 'scheduled_running', message: 'run' });
    expect(s.rewind?.busy).toBe(false);
    expect(s.rewind?.error).toMatchObject({ code: 'scheduled_running' });
  });

  it('replaces an end that comes twice instead of adding one', () => {
    const e = ended({ outcome: 'failed', reason: 'timeout' });
    const s = run(ready(), { type: 'user', text: marker }, e, e);
    expect(s.items.filter((i) => i.kind === 'scheduled_end')).toHaveLength(1);
  });

  it('keeps both ends of two manual runs of one schedule in the same minute', () => {
    const e = ended({ manual: true, outcome: 'failed', reason: 'timeout' });
    const m = { ...started, manual: true };
    const withMarker = run(ready(), m, { type: 'user', text: marker }, e, m, { type: 'user', text: marker }, e);
    expect(withMarker.items.map((i) => i.kind)).toEqual(['user', 'scheduled_end', 'user', 'scheduled_end']);
    const bare = run(ready(), m, e, m, e);
    expect(bare.items.map((i) => i.kind)).toEqual(['scheduled_end', 'scheduled_end']);
    expect(new Set(bare.items.map((i) => i.id)).size).toBe(2);
  });

  it('does not replace a same-key end that sits before the last marker of that due', () => {
    const e = ended({ outcome: 'failed', reason: 'timeout' });
    const s = run(ready(), { type: 'user', text: marker }, e, { type: 'user', text: marker }, e);
    expect(s.items.map((i) => i.kind)).toEqual(['user', 'scheduled_end', 'user', 'scheduled_end']);
  });

  it('ignores the end of another run than the one going', () => {
    const s = run(ready({ running: true }), { ...started, schedule_id: 2, due: '2026-11-28 10:00' }, ended({ schedule_id: 1, outcome: 'failed', reason: 'stopped' }));
    expect(s.scheduledRun).toMatchObject({ scheduleId: 2 });
    expect(s.items).toEqual([]);
  });

  it('adds no item for a stopped end the screen has no run for', () => {
    const s = run(ready({ running: true }), stopped());
    expect(s.items).toEqual([]);
    // Untouched: the stop settled running and busy already.
    expect(s.running).toBe(true);
    const seen = run(ready({ running: true }), started, stopped());
    expect(seen.items).toHaveLength(1);
  });

  it('does not drop inFlight for a not_running that answers a rewind', () => {
    let s = chatReducer(ready({ running: true }), { type: 'sent', text: 'one' });
    s = chatReducer(s, { type: 'rewindOpen', messageId: 'u', text: 'x' });
    s = run(s, { type: 'error', status: 409, code: 'not_running', message: 'x' });
    expect(s.inFlight).toHaveLength(1);
  });

  it('keeps inFlight straight: a refused send drops its head, history does not shift it, started and exited clear it', () => {
    let s = ready({ running: true });
    s = chatReducer(s, { type: 'sent', text: 'one' });
    s = run(s, { type: 'error', status: 409, code: 'not_running', message: 'x' });
    expect(s.inFlight).toEqual([]);
    s = chatReducer(s, { type: 'sent', text: 'two' });
    s = run(s, { type: 'history', events: [{ type: 'user', text: 'old' }] });
    expect(s.inFlight).toEqual([{ text: 'two', attachments: [] }]);
    s = run(s, { type: 'error', status: 409, code: 'scheduled_running', message: 'x' });
    expect(s.queued).toEqual([{ text: 'two', attachments: [], forRun: true }]);
    s = chatReducer(ready({ running: true, inFlight: [{ text: 'x', attachments: [] }] }), { type: 'server', event: { type: 'exited', code: 0, reason: '' } });
    expect(s.inFlight).toEqual([]);
    s = run(ready({ running: true, inFlight: [{ text: 'x', attachments: [] }] }), { type: 'started', resume: null });
    expect(s.inFlight).toEqual([]);
  });
});

describe('the ends a start carries (#1384)', () => {
  const resume = { session_id: 's1', fork: false };
  const asst = (n: string): ServerEvent => ({ type: 'assistant', message_id: n, content: [{ type: 'text', markdown: n, html: n }] });
  const user = (uuid: string, text = marker): ServerEvent => ({ type: 'user', text, uuid });
  const turn = (uuid: string, text = marker): ServerEvent[] => [user(uuid, text), asst(`a-${uuid}`)];
  const endOf = (after: string | null, over: Partial<StartedEnd> = {}): StartedEnd => ({ schedule_id: 3, due: '2026-11-28 09:00', manual: false, outcome: 'ok', after, ...over });
  const label = (i: ChatState['items'][number]) => (i.kind === 'scheduled_end' ? `end:${i.reason ?? i.outcome}` : i.kind === 'user' ? `user:${i.uuid}` : i.kind);
  const owner = (s: ChatState, ends?: StartedEnd[], ...events: ServerEvent[]) =>
    run(chatReducer(s, { type: 'starting', paired: true, resume, text: 'x', attachments: [] }), { type: 'started', resume, ends }, { type: 'history', events });
  const reconnect = (s: ChatState, ends: StartedEnd[] | undefined, ...events: ServerEvent[]) =>
    run({ ...s, ready: false }, { type: 'open' }, { type: 'started', resume, ends }, { type: 'history', events }, { type: 'replayed', running: false, busy: false, session_id: 's1', model: 'opus', permission_mode: 'default', effort: null });

  it('places the ends of the owner\'s start by uuid: after the marker\'s turn, and after the owner\'s message for a run that failed before its prompt', () => {
    const ends = [endOf('u1', { reason: undefined }), endOf('o1', { outcome: 'failed', reason: 'bot_folder_missing' })];
    const events = [...turn('u1'), ...turn('o1', 'hello')];
    const s = owner(ready({ running: true, sessionId: 's1' }), ends, ...events);
    expect(s.items.map(label)).toEqual(['user:u1', 'assistant', 'end:ok', 'user:o1', 'assistant', 'end:bot_folder_missing']);
    expect(s.endsKept).toEqual([]);
    expect(new Set(s.items.map((i) => i.id)).size).toBe(s.items.length);
  });

  it('gives a reconnect after the start the same items', () => {
    const ends = [endOf('u1'), endOf('o1', { outcome: 'failed', reason: 'bot_folder_missing' })];
    const events = [...turn('u1'), ...turn('o1', 'hello')];
    const a = owner(ready({ running: true, sessionId: 's1' }), ends, ...events);
    const b = reconnect(a, ends, ...events);
    expect(b.items.map(label)).toEqual(a.items.map(label));
    expect(b.items.filter((i) => i.kind === 'scheduled_end')).toHaveLength(2);
  });

  it('puts two ends of the same schedule and due, each after its own marker uuid', () => {
    const ends = [endOf('u1', { manual: true, reason: 'first', outcome: 'failed' }), endOf('u2', { manual: true, reason: 'second', outcome: 'failed' })];
    const s = reconnect(ready(), ends, ...turn('u1'), ...turn('u2'));
    expect(s.items.map(label)).toEqual(['user:u1', 'assistant', 'end:first', 'user:u2', 'assistant', 'end:second']);
  });

  it('keeps ends of one place in order and skips the lines already placed', () => {
    const ends = [endOf('u1', { reason: 'one', outcome: 'failed' }), endOf('u1', { reason: 'two', outcome: 'failed' })];
    const s = reconnect(ready(), ends, ...turn('u1'), user('u2', 'hi'));
    expect(s.items.map(label)).toEqual(['user:u1', 'assistant', 'end:one', 'end:two', 'user:u2']);
  });

  it('drops an end whose message is not in the history', () => {
    const s = owner(ready({ running: true }), [endOf('gone'), endOf('u1', { reason: 'kept', outcome: 'failed' })], ...turn('u1'));
    expect(s.items.map(label)).toEqual(['user:u1', 'assistant', 'end:kept']);
  });

  it('puts after null right after the line before it in the list, and first when there is none or it was dropped', () => {
    const ends = [endOf(null, { reason: 'a', outcome: 'failed' }), endOf(null, { reason: 'b', outcome: 'failed' }), endOf('u1'), endOf(null, { reason: 'c', outcome: 'failed' })];
    const s = owner(ready({ running: true }), ends, ...turn('u1'));
    expect(s.items.map(label)).toEqual(['end:a', 'end:b', 'user:u1', 'assistant', 'end:ok', 'end:c']);
    const dropped = owner(ready({ running: true }), [endOf('gone'), endOf(null, { reason: 'a', outcome: 'failed' })], ...turn('u1'));
    expect(dropped.items.map(label)).toEqual(['end:a', 'user:u1', 'assistant']);
  });

  it('treats an `after` that is missing like null, not as a match for a user message with no uuid', () => {
    const missing = { ...endOf(null, { reason: 'a', outcome: 'failed' }) } as Partial<StartedEnd>;
    delete missing.after;
    const events: ServerEvent[] = [{ type: 'user', text: 'no uuid' }, ...turn('u1')];
    const s = owner(ready({ running: true }), [missing as StartedEnd], ...events);
    // First, as for null; not right after the first user message (which has no uuid).
    expect(s.items.map(label)).toEqual(['end:a', 'user:undefined', 'user:u1', 'assistant']);
  });

  it('builds the line like an ended event does', () => {
    const s = owner(ready({ running: true }), [endOf('u1', { outcome: 'denied', denials: [{ tool: 'Edit', target: 'SOUL.md' }], disabled: true, manual: true })], ...turn('u1'));
    expect(s.items[2]).toMatchObject({ kind: 'scheduled_end', scheduleId: 3, outcome: 'denied', reason: null, denials: [{ tool: 'Edit', target: 'SOUL.md' }], disabled: true, manual: true });
  });

  it('places them for a start begun elsewhere (the API) and for a rewind\'s restart', () => {
    const ends = [endOf('u1')];
    const elsewhere = run(ready({ running: true }), { type: 'started', resume, ends }, { type: 'history', events: turn('u1') });
    expect(elsewhere.items.map(label)).toEqual(['user:u1', 'assistant', 'end:ok']);
    const rewinding = chatReducer(ready({ running: true }), { type: 'rewindOpen', messageId: 'u9', text: 'x' });
    const s = run({ ...rewinding, rewind: { ...rewinding.rewind!, busy: true } }, { type: 'started', resume, ends }, { type: 'history', events: turn('u1') });
    expect(s.items.map(label)).toEqual(['user:u1', 'assistant', 'end:ok']);
  });

  it('puts nothing back for a start with no ends: the lines of the previous conversation are not carried', () => {
    const before = run(ready({ running: true, sessionId: 's1' }), started, user('u1'), ended());
    expect(before.items.some((i) => i.kind === 'scheduled_end')).toBe(true);
    const s = owner(before, undefined, ...turn('u1'));
    expect(s.items.map(label)).toEqual(['user:u1', 'assistant']);
  });

  it('lays the ends out in the list\'s order when the history is unavailable, then drops them', () => {
    const ends = [endOf('u1', { reason: 'a', outcome: 'failed' }), endOf(null, { reason: 'b', outcome: 'failed' })];
    let s = run(chatReducer(ready({ running: true }), { type: 'starting', paired: true, resume, text: 'x', attachments: [] }), { type: 'started', resume, ends });
    expect(s.endsKept).toHaveLength(2);
    s = run(s, { type: 'history_unavailable' });
    expect(s.items.map(label)).toEqual(['end:a', 'end:b']);
    expect(s.endsKept).toEqual([]);
    expect(s.historyUnavailable).toBe(true);
  });

  it('keeps an older end from the list and draws a newer run once across a reconnect (the server\'s order)', () => {
    const old = endOf('u1', { schedule_id: 1, due: '2026-11-28 08:00', reason: 'old', outcome: 'failed' });
    const newMarker = '[serpiff scheduled run · 2026-11-28 09:00]\nCheck\n\n---\nnote';
    const newRun: ServerEvent[] = [started, user('u2', newMarker), asst('new'), ended()];
    // The owner's start (the list has the old run), then a new run live.
    let s = owner(ready({ running: true, sessionId: 's1' }), [old], ...turn('u1', '[serpiff scheduled run · 2026-11-28 08:00]\nx'));
    s = run(s, ...newRun);
    const live = s.items.map(label);
    expect(live).toEqual(['user:u1', 'assistant', 'end:old', 'user:u2', 'assistant', 'end:ok']);
    // A reconnect: the replay is started (the list), the history as of the start (no new marker yet), then the kept events of the new run.
    s = run({ ...s, ready: false }, { type: 'open' }, { type: 'started', resume, ends: [old] }, { type: 'history', events: turn('u1', '[serpiff scheduled run · 2026-11-28 08:00]\nx') }, ...newRun,
      { type: 'replayed', running: false, busy: false, session_id: 's1', model: 'opus', permission_mode: 'default', effort: null });
    expect(s.items.map(label)).toEqual(live);
    expect(s.items.filter((i) => i.kind === 'scheduled_end')).toHaveLength(2);
  });

  it('does not draw an end twice when the replay holds the same conversation again', () => {
    const ends = [endOf('u1')];
    let s = owner(ready({ running: true, sessionId: 's1' }), ends, ...turn('u1'));
    s = reconnect(s, ends, ...turn('u1'));
    s = reconnect(s, ends, ...turn('u1'));
    expect(s.items.filter((i) => i.kind === 'scheduled_end')).toHaveLength(1);
  });
});

