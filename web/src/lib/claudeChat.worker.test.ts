// A bot's run for a worker's report in the chat's state (docs/design.md §80): the same run as a scheduled one (no schedule id, `trigger: "worker"`),
// told apart from a schedule's run of the same minute, and put back after its own turn when the screen is rebuilt from the transcript.

import { describe, expect, it } from 'vitest';

import { type ChatAction, type ChatState, chatReducer, decideSend, initialChatState, rewindErrorMessage, type ServerEvent, type StartedEnd } from './claudeChat';
import { translator } from '../i18n';
import { workerReportText } from './workerReportFixture';

const run = (state: ChatState, ...events: (ChatAction | ServerEvent)[]): ChatState =>
  events.reduce((s, a) => chatReducer(s, 'type' in a && ['server', 'open', 'closed', 'starting'].includes(a.type) ? (a as ChatAction) : ({ type: 'server', event: a as ServerEvent } as ChatAction)), state);
const ready = (over: Partial<ChatState> = {}): ChatState => ({ ...initialChatState(), ready: true, ...over });

const AT = '2026-11-28 14:05';
const workers = [{ name: 'a', end: 'finished' }];
const started: ServerEvent = { type: 'scheduled_run', phase: 'started', trigger: 'worker', due: AT, manual: false, workers };
const ended = (over: Partial<Extract<ServerEvent, { type: 'scheduled_run' }>> = {}): ServerEvent => ({ type: 'scheduled_run', phase: 'ended', trigger: 'worker', due: AT, manual: false, outcome: 'ok', workers, ...over });
const report = workerReportText(AT, [{ name: 'a', last: 'done' }]);
const text = (t: string): ServerEvent => ({ type: 'assistant', message_id: `m${t}`, content: [{ type: 'text', markdown: t, html: `<p>${t}</p>` }] });

describe('the run in the state', () => {
  it('is going from started to ended with no schedule, and holds a message like a schedule\'s run', () => {
    const s = run(ready({ running: true, sessionId: 's1' }), started);
    expect(s.scheduledRun).toMatchObject({ trigger: 'worker', scheduleId: null, due: AT, manual: false });
    expect(s.busy).toBe(true);
    expect(decideSend(s, 'hi')).toEqual({ action: 'queue', forRun: true });
  });

  it('ends with no process and keeps the end as an item', () => {
    const s = run(ready({ running: true, sessionId: 's1' }), started, { type: 'user', text: report }, ended({ outcome: 'failed', reason: 'timeout' }));
    expect(s.scheduledRun).toBeNull();
    expect(s.running).toBe(false);
    expect(s.items[s.items.length - 1]).toMatchObject({ kind: 'scheduled_end', trigger: 'worker', scheduleId: null, outcome: 'failed', reason: 'timeout' });
  });

  it('does not take a schedule\'s end of the same minute for its own', () => {
    const s = run(ready({ running: true }), started, { type: 'scheduled_run', phase: 'ended', schedule_id: 1, due: AT, manual: false, outcome: 'ok' });
    expect(s.scheduledRun).not.toBeNull();
    expect(s.items).toEqual([]);
  });

  it('reads an event with no trigger as a schedule\'s (a server from before)', () => {
    const s = run(ready(), { type: 'scheduled_run', phase: 'started', schedule_id: 3, due: AT, manual: false });
    expect(s.scheduledRun).toMatchObject({ trigger: 'schedule', scheduleId: 3 });
  });

  it('draws the same end once after a replay', () => {
    const e = ended({ outcome: 'failed', reason: 'timeout' });
    const s = run(ready(), started, { type: 'user', text: report }, e, e);
    expect(s.items.filter((i) => i.kind === 'scheduled_end')).toHaveLength(1);
  });
});

describe('the ends put back after a rebuild from the transcript', () => {
  it('puts a worker\'s end after its own turn, and a schedule\'s of the same minute after its own', () => {
    const scheduled = `[serpiff scheduled run · ${AT}]\nCheck\n\n---\nserpiff sent this on a schedule`;
    const ends: StartedEnd[] = [
      { trigger: 'schedule', schedule_id: 1, due: AT, manual: false, outcome: 'failed', reason: 'timeout', after: 'u1' },
      { trigger: 'worker', due: AT, manual: false, outcome: 'denied', denials: [{ tool: 'Edit', target: 'SOUL.md' }], workers, after: 'u2' },
    ];
    const turn = (uuid: string, user: string, n: string): ServerEvent[] => [{ type: 'user', text: user, uuid }, text(n)];
    const s = run(
      chatReducer(ready({ running: true, sessionId: 's1' }), { type: 'starting', paired: true, resume: { session_id: 's1', fork: false }, text: 'x', attachments: [] }),
      { type: 'started', resume: { session_id: 's1', fork: false }, ends },
      { type: 'history', events: [...turn('u1', scheduled, 'a'), ...turn('u2', report, 'b')] },
    );
    expect(s.items.map((i) => (i.kind === 'scheduled_end' ? `end:${i.trigger}` : i.kind))).toEqual(['user', 'assistant', 'end:schedule', 'user', 'assistant', 'end:worker']);
    expect(s.items.find((i) => i.kind === 'scheduled_end' && i.trigger === 'worker')).toMatchObject({ scheduleId: null, outcome: 'denied' });
  });
});

describe('two runs in the same minute', () => {
  const reportB = workerReportText(AT, [{ name: 'b', last: 'also' }]);
  const A: ServerEvent[] = [started, { type: 'user', text: report }, text('NO_REPLY'), ended({ outcome: 'failed', reason: 'timeout' })];
  const B: ServerEvent[] = [started, { type: 'user', text: reportB }, text('Hm.'), ended({ outcome: 'denied', denials: [{ tool: 'Edit', target: 'x' }] })];
  const endsOf = (s: ChatState) => s.items.filter((i) => i.kind === 'scheduled_end').map((i) => i.outcome);

  it('keeps the end of the first when the second ends', () => {
    expect(endsOf(run(ready({ running: true }), ...A, ...B))).toEqual(['failed', 'denied']);
  });

  it('keeps both when the screen is rebuilt from the transcript', () => {
    // Each end names its own turn by uuid, so two runs of one minute cannot be mixed up.
    const ends: StartedEnd[] = [
      { trigger: 'worker', due: AT, manual: false, outcome: 'failed', reason: 'timeout', workers, after: 'u1' },
      { trigger: 'worker', due: AT, manual: false, outcome: 'denied', denials: [{ tool: 'Edit', target: 'x' }], workers, after: 'u2' },
    ];
    let s = chatReducer(ready({ running: true, sessionId: 's1' }), { type: 'starting', paired: true, resume: { session_id: 's1', fork: false }, text: 'x', attachments: [] });
    s = run(s, { type: 'started', resume: { session_id: 's1', fork: false }, ends }, { type: 'history', events: [{ type: 'user', text: report, uuid: 'u1' }, text('NO_REPLY'), { type: 'user', text: reportB, uuid: 'u2' }, text('Hm.')] });
    expect(s.items.map((i) => (i.kind === 'scheduled_end' ? i.outcome : i.kind))).toEqual(['user', 'assistant', 'failed', 'user', 'assistant', 'denied']);
  });

  it('does not add an end when a reconnect replays both', () => {
    let s = run(ready(), { type: 'open' }, ...A, ...B);
    s = run({ ...s, ready: false }, { type: 'started', resume: null }, { type: 'history', events: [{ type: 'user', text: 'earlier' }] }, ...A, ...B);
    expect(endsOf(s)).toEqual(['failed', 'denied']);
  });

  it('keeps a manual and a timed run of one schedule apart too', () => {
    const sched = `[serpiff scheduled run · ${AT}]\nCheck\n\n---\nserpiff sent this on a schedule`;
    const go = (outcome: 'ok' | 'failed') => [
      { type: 'scheduled_run', phase: 'started', schedule_id: 1, due: AT, manual: false } as ServerEvent,
      { type: 'user', text: sched } as ServerEvent,
      { type: 'scheduled_run', phase: 'ended', schedule_id: 1, due: AT, manual: false, outcome, reason: outcome === 'failed' ? 'timeout' : undefined } as ServerEvent,
    ];
    expect(endsOf(run(ready({ running: true }), ...go('failed'), ...go('ok')))).toEqual(['failed', 'ok']);
  });
});

describe('the refusal during a run', () => {
  const refusal: ServerEvent = { type: 'error', status: 409, code: 'scheduled_running', message: 'run' };
  const en = translator('en');
  // The refusal of a rewind is the one the dialog keeps (a refused message is held and says nothing).
  const refused = (...before: ServerEvent[]) => {
    const s = chatReducer(run(ready({ running: true }), ...before), { type: 'rewindOpen', messageId: 'u1', text: 'x' });
    return run(s, refusal);
  };
  const said = (s: ChatState, t = en) => rewindErrorMessage(s.rewind!.error!, t);

  it('is worded for the kind of run that went when it was refused, and stays so when the run ends', () => {
    let s = refused(started);
    expect(said(s)).toBe('A worker report is being handled. Try again when it ends.');
    s = run(s, ended());
    expect(said(s)).toBe('A worker report is being handled. Try again when it ends.');
    expect(said(refused({ type: 'scheduled_run', phase: 'started', schedule_id: 1, due: AT, manual: false }))).toBe('A scheduled run is going. Try again when it ends.');
  });

  it('is worded for neither kind when the screen did not know of the run', () => {
    const s = refused();
    expect(said(s)).toBe('A run is going. Try again when it ends.');
    expect(said(s, translator('ja'))).toBe('実行の最中です。終わってからやり直してください。');
  });
});

describe('a run that sent no turn', () => {
  const A: ServerEvent[] = [started, { type: 'user', text: report }, text('x'), ended({ outcome: 'failed', reason: 'timeout' })];
  const endsOf = (s: ChatState) => s.items.filter((i) => i.kind === 'scheduled_end').map((i) => i.outcome);

  it('adds its own end and leaves the end of the run of that minute before it', () => {
    expect(endsOf(run(ready({ running: true }), ...A, started, ended({ outcome: 'failed', reason: 'stopped' })))).toEqual(['failed', 'failed']);
    expect(run(ready({ running: true }), ...A, started, ended({ outcome: 'failed', reason: 'bot_folder_missing' })).items.filter((i) => i.kind === 'scheduled_end').map((i) => i.kind === 'scheduled_end' && i.reason)).toEqual(['timeout', 'bot_folder_missing']);
  });

  it('is put by what it follows, not on the turn of the same minute, when the screen is rebuilt', () => {
    // The run that sent nothing had no message before it (`after` null: first); the next run's end follows its own turn.
    const ends: StartedEnd[] = [
      { trigger: 'worker', due: AT, manual: false, outcome: 'failed', reason: 'bot_folder_missing', workers, after: null },
      { trigger: 'worker', due: AT, manual: false, outcome: 'denied', denials: [{ tool: 'Edit', target: 'x' }], workers, after: 'u1' },
    ];
    let s = chatReducer(ready({ running: true, sessionId: 's1' }), { type: 'starting', paired: true, resume: { session_id: 's1', fork: false }, text: 'x', attachments: [] });
    s = run(s, { type: 'started', resume: { session_id: 's1', fork: false }, ends }, { type: 'history', events: [{ type: 'user', text: report, uuid: 'u1' }, text('x')] });
    expect(s.items.map((i) => (i.kind === 'scheduled_end' ? i.outcome : i.kind))).toEqual(['failed', 'user', 'assistant', 'denied']);
  });
});
