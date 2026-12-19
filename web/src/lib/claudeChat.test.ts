// The Claude chat's pure side (docs/design.md §47): the reducer that builds the screen from the
// server's events, what a send does, and the small wordings.

import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import type { ChatAttachment } from './chatAttachments';
import {
  type ChatAction,
  type ChatState,
  chatErrorMessage,
  chatModeOf,
  chatModeValue,
  chatModelOf,
  chatReducer,
  type ClaudeSessionSummary,
  conversationLabel,
  conversationValue,
  heldByOtherChat,
  decideSend,
  effortLevelsOf,
  isEmptyConversation,
  exitedMessage,
  formatCost,
  formatDuration,
  hasPendingPermission,
  initialChatState,
  inputText,
  isSendKey,
  type ModelEffort,
  nextQueued,
  parseConversationValue,
  parseServerEvent,
  permissionSummary,
  relativeToCwd,
  resultLine,
  resultSummary,
  rewindErrorMessage,
  roundEffort,
  type ServerEvent,
  selectedConversation,
  toolTarget,
} from './claudeChat';

const en = translator('en');
const ja = translator('ja');

const ACTION_TYPES: ReadonlySet<string> = new Set([
  'open',
  'newConversation',
  'commandsRequested',
  'starting',
  'select',
  'closed',
  'resynced',
  'queue',
  'unqueue',
  'restoredTaken',
  'answered',
  'setModel',
  'setEffort',
  'setMode',
  'clearError',
]);

function run(events: (ServerEvent | ChatAction)[], from: ChatState = initialChatState()): ChatState {
  return events.reduce<ChatState>(
    (s, e) => chatReducer(s, ACTION_TYPES.has(e.type) ? (e as ChatAction) : { type: 'server', event: e as ServerEvent }),
    from,
  );
}

const init: ServerEvent = { type: 'init', session_id: 's1', model: 'claude-opus-4-8', permission_mode: 'default', cwd: '/w' };
const replayed = (over: Partial<Extract<ServerEvent, { type: 'replayed' }>> = {}): ServerEvent => ({
  type: 'replayed',
  running: false,
  busy: false,
  session_id: null,
  model: null,
  permission_mode: null,
  effort: null,
  ...over,
});
const permission = (id: string, always: string | null = 'acceptEdits'): ServerEvent => ({
  type: 'permission_request',
  request_id: id,
  tool_name: 'Bash',
  tool_use_id: 't1',
  description: 'List',
  input: { command: 'ls' },
  always_mode: always,
});

describe('chatReducer', () => {
  it('starts empty and not ready', () => {
    const s = initialChatState();
    expect(s.items).toEqual([]);
    expect(s.ready).toBe(false);
  });

  it('builds the conversation: user, partials replaced by the assistant, a tool and its result', () => {
    const s = run([
      init,
      { type: 'user', text: 'hi' },
      { type: 'partial', text: 'He' },
      { type: 'partial', text: 'llo' },
    ]);
    expect(s.partial).toBe('Hello');
    expect(s.busy).toBe(true);
    const done = run(
      [
        {
          type: 'assistant',
          message_id: 'm1',
          content: [
            { type: 'text', markdown: 'Hello **x**', html: '<p>Hello <strong>x</strong></p>' },
            { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/w/src/a.rs' } },
          ],
        },
        { type: 'tool_result', tool_use_id: 'tu1', content: 'fn main', truncated: false, is_error: false },
        { type: 'result', subtype: 'success', is_error: false, duration_ms: 1500, cost_usd: 0.02, message: null },
      ],
      s,
    );
    expect(done.partial).toBe('');
    expect(done.busy).toBe(false);
    expect(done.items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool']);
    const tool = done.items[2];
    expect(tool.kind === 'tool' && tool.result).toEqual({ content: 'fn main', truncated: false, isError: false });
    expect(done.lastResult).toEqual({ isError: false, subtype: 'success', durationMs: 1500, costUsd: 0.02, message: null });
    expect(done.model).toBe('claude-opus-4-8');
    expect(done.cwd).toBe('/w');
  });

  it('keeps ids unique and ignores a result for an unknown tool', () => {
    const s = run([
      { type: 'assistant', message_id: 'm', content: [{ type: 'text', markdown: 'a', html: 'a' }] },
      { type: 'assistant', message_id: 'm', content: [{ type: 'text', markdown: 'b', html: 'b' }] },
      { type: 'tool_result', tool_use_id: 'nope', content: 'x', truncated: false, is_error: false },
    ]);
    expect(new Set(s.items.map((i) => i.id)).size).toBe(2);
    expect(s.items).toHaveLength(2);
  });

  it('replayed gives the server state; running false drops nothing else', () => {
    const s = run([init, { type: 'user', text: 'q' }, replayed({ running: true, busy: true, session_id: 's1', model: 'claude-sonnet-5-5', permission_mode: 'plan' })]);
    expect(s).toMatchObject({ ready: true, running: true, busy: true, sessionId: 's1', model: 'claude-sonnet-5-5', mode: 'plan' });
    const idle = run([{ type: 'open' }, replayed()]);
    expect(idle).toMatchObject({ ready: true, running: false, busy: false, sessionId: null });
  });

  it('open forgets everything so a replay does not draw twice', () => {
    const s = run([{ type: 'user', text: 'q' }, { type: 'open' }]);
    expect(s.items).toEqual([]);
    expect(s.ready).toBe(false);
  });

  it('a permission request is a card, answered once, and "always" switches the mode', () => {
    let s = run([init, permission('r1'), permission('r1')]);
    expect(s.items.filter((i) => i.kind === 'permission')).toHaveLength(1);
    expect(hasPendingPermission(s)).toBe(true);
    s = run([{ type: 'answered', requestId: 'r1', allow: true, always: true }], s);
    expect(hasPendingPermission(s)).toBe(false);
    expect(s.items[0]).toMatchObject({ status: 'always' });
    // The mode changes when claude says so (the `mode` event), not on our word.
    expect(s.mode).toBe('default');
    expect(run([{ type: 'mode', mode: 'acceptEdits' }], s).mode).toBe('acceptEdits');
    const denied = run([permission('r2'), { type: 'answered', requestId: 'r2', allow: false, always: true }]);
    expect(denied.items[0]).toMatchObject({ status: 'denied' });
  });

  it('a cancelled request, a result and an exit close the cards still waiting', () => {
    const cancelled = run([permission('r1'), { type: 'permission_cancelled', request_id: 'r1' }]);
    expect(cancelled.items[0]).toMatchObject({ status: 'cancelled' });
    const afterResult = run([permission('r1'), { type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: null, cost_usd: null, message: null }]);
    expect(afterResult.items[0]).toMatchObject({ status: 'cancelled' });
    const exited = run([init, permission('r1'), { type: 'exited', code: 1, reason: 'boom' }]);
    expect(exited).toMatchObject({ running: false, busy: false, exited: { code: 1, reason: 'boom' } });
    expect(exited.items[0]).toMatchObject({ status: 'cancelled' });
    // An answered one is left alone.
    const kept = run([permission('r1'), { type: 'answered', requestId: 'r1', allow: true, always: false }, { type: 'exited', code: null, reason: 'stopped' }]);
    expect(kept.items[0]).toMatchObject({ status: 'allowed' });
  });

  it('a replay draws each card as it was answered', () => {
    const result: ServerEvent = { type: 'result', subtype: 'success', is_error: false, duration_ms: null, cost_usd: null, message: null };
    for (const answer of ['allowed', 'always', 'denied'] as const) {
      const s = run([{ type: 'open' }, permission('r1'), { type: 'permission_answered', request_id: 'r1', answer }, result, replayed()]);
      expect(s.items[0]).toMatchObject({ status: answer });
    }
    // No answer before the result: cancelled.
    expect(run([{ type: 'open' }, permission('r1'), result, replayed()]).items[0]).toMatchObject({ status: 'cancelled' });
    // Still waiting in a running conversation: pending.
    const waiting = run([{ type: 'open' }, permission('r1'), replayed({ running: true, busy: true })]);
    expect(waiting.items[0]).toMatchObject({ status: 'pending' });
    // Answered, and the reply still running when the screen reconnects: the answer stays.
    const answeredBusy = run([{ type: 'open' }, permission('r1'), { type: 'permission_answered', request_id: 'r1', answer: 'always' }, replayed({ running: true, busy: true })]);
    expect(answeredBusy.items[0]).toMatchObject({ status: 'always' });
    expect(hasPendingPermission(answeredBusy)).toBe(false);
    // Cancelled by the server, then the process ended.
    const stopped = run([{ type: 'open' }, permission('r1'), { type: 'permission_cancelled', request_id: 'r1' }, { type: 'exited', code: null, reason: 'stopped' }]);
    expect(stopped.items[0]).toMatchObject({ status: 'cancelled' });
  });

  it('permission_answered changes only a card still waiting', () => {
    const answered = run([permission('r1'), { type: 'answered', requestId: 'r1', allow: true, always: false }]);
    const again = run([{ type: 'permission_answered', request_id: 'r1', answer: 'denied' }], answered);
    expect(again.items[0]).toMatchObject({ status: 'allowed' });
    const cancelled = run([permission('r1'), { type: 'permission_cancelled', request_id: 'r1' }, { type: 'permission_answered', request_id: 'r1', answer: 'allowed' }]);
    expect(cancelled.items[0]).toMatchObject({ status: 'cancelled' });
    const unknown = run([permission('r1'), { type: 'permission_answered', request_id: 'zz', answer: 'allowed' }]);
    expect(unknown.items[0]).toMatchObject({ status: 'pending' });
    const bad = run([permission('r1'), { type: 'permission_answered', request_id: 'r1', answer: 'maybe' } as unknown as ServerEvent]);
    expect(bad.items[0]).toMatchObject({ status: 'pending' });
  });

  it('history replaces what was drawn and leaves busy alone; unavailable is a flag', () => {
    const s = run([
      { type: 'user', text: 'old' },
      {
        type: 'history',
        events: [
          { type: 'user', text: 'a' },
          { type: 'assistant', message_id: 'm', content: [{ type: 'text', markdown: 'b', html: '<p>b</p>' }] },
        ],
      },
    ]);
    expect(s.items.map((i) => i.kind)).toEqual(['user', 'assistant']);
    expect(s.busy).toBe(true); // the live message before it is still unanswered
    const fresh = run([
      { type: 'history', events: [{ type: 'user', text: 'a' }] },
    ]);
    expect(fresh.busy).toBe(false);
    expect(run([{ type: 'history_unavailable' }]).historyUnavailable).toBe(true);
    expect(run([{ type: 'omitted' }]).omitted).toBe(true);
  });

  it('exited clears the queue and keeps the session id for the next message', () => {
    const s = run([init, { type: 'queue', text: 'later' }, { type: 'exited', code: null, reason: 'stopped' }]);
    expect(s.queued).toEqual([]);
    expect(s.sessionId).toBe('s1');
    expect(s.running).toBe(false);
  });

  it('errors are kept until dismissed; starting and conversations reset sensibly', () => {
    let s = run([{ type: 'error', status: 409, code: 'not_running', message: 'x' }]);
    expect(s.error).toMatchObject({ code: 'not_running' });
    s = chatReducer(s, { type: 'clearError' });
    expect(s.error).toBeNull();
    s = run([init, { type: 'user', text: 'q' }, { type: 'newConversation' }], run([replayed()]));
    expect(s).toMatchObject({ items: [], sessionId: null, ready: true, running: false });
    expect(chatReducer(initialChatState(), { type: 'starting', paired: false, resume: null })).toMatchObject({ running: true, exited: null });
  });

  describe('ending the conversation (docs/design.md §47, Issue #1174)', () => {
    const running = () => run([replayed({ running: true, session_id: 's1' }), init, { type: 'user', text: 'q' }]);

    const stopped: ServerEvent = { type: 'stopped' };

    it('shows a new conversation at once and drops what comes before the answer to the stop', () => {
      let s = chatReducer(running(), { type: 'newConversation' });
      expect(s).toMatchObject({ items: [], sessionId: null, running: false, stops: 1 });
      // The old conversation's late events, its `init` and its `exited` are not drawn in the new one.
      s = run([{ type: 'partial', text: 'late' }, init, { type: 'exited', code: null, reason: 'stopped' }], s);
      expect(s).toMatchObject({ items: [], partial: '', sessionId: null, running: false, exited: null, stops: 1 });
      s = run([stopped], s);
      expect(s.stops).toBe(0);
      expect(isEmptyConversation(s)).toBe(true);
    });

    it('counts a stop with no process too, so a later exit is shown', () => {
      let s = run([replayed({ session_id: 's1' }), { type: 'newConversation' }]);
      expect(s.stops).toBe(1);
      s = run([stopped, { type: 'started', resume: null }, { type: 'exited', code: 1, reason: 'boom' }], s);
      expect(s.exited).toEqual({ code: 1, reason: 'boom' });
    });

    it('an exit for another reason before the answer is dropped too', () => {
      const s = run([{ type: 'exited', code: 1, reason: 'account_error' }, stopped], chatReducer(running(), { type: 'newConversation' }));
      expect(s).toMatchObject({ stops: 0, exited: null, running: false });
    });

    it('a start sent before the stop does not bring its conversation back', () => {
      // A pick, then the end at once: the server starts the pick, then stops it.
      let s = run([{ type: 'select', target: { session_id: 'b', fork: false } }, { type: 'newConversation' }], running());
      s = run([{ type: 'started', resume: { session_id: 'b', fork: false } }, { type: 'history', events: [{ type: 'user', text: 'old' }] }], s);
      s = run([{ type: 'exited', code: null, reason: 'stopped' }, stopped], s);
      expect(s).toMatchObject({ items: [], running: false, selection: null, exited: null, starts: 0, stops: 0 });
      expect(isEmptyConversation(s)).toBe(true);
    });

    it('a refused start before the stop shows no error in the new conversation', () => {
      let s = run([{ type: 'select', target: { session_id: 'b', fork: false } }, { type: 'newConversation' }], running());
      s = run([err('session_running'), stopped], s);
      expect(s).toMatchObject({ error: null, stops: 0, starts: 0 });
    });

    it('a start after the stop runs once the stop is answered', () => {
      let s = chatReducer(running(), { type: 'newConversation' });
      s = chatReducer(s, { type: 'starting', paired: true, resume: null, text: 'hi' });
      s = run([{ type: 'exited', code: null, reason: 'stopped' }, stopped], s);
      expect(s).toMatchObject({ running: true, exited: null, stops: 0, starts: 1 });
      s = run([{ type: 'started', resume: null }, { type: 'user', text: 'hi' }], s);
      expect(s.items).toHaveLength(1);
    });

    it('a conversation forgotten by a stop of an earlier connection becomes a new one', () => {
      const s = run([{ type: 'exited', code: null, reason: 'x' }, { type: 'forgotten' }], running());
      expect(s).toMatchObject({ items: [], sessionId: null, running: false, exited: null, stops: 0 });
      expect(isEmptyConversation(s)).toBe(true);
      // A start of ours replaces it anyway.
      const picked = run([{ type: 'select', target: { session_id: 'b', fork: false } }, { type: 'forgotten' }], running());
      expect(picked).toMatchObject({ running: true, starts: 1, selection: { session_id: 'b', fork: false } });
    });

    it('messages held for a permission answer go back to the message box', () => {
      const s = chatReducer(run([{ type: 'queue', text: 'later' }], running()), { type: 'newConversation' });
      expect(s.queued).toEqual([]);
      expect(s.restored).toEqual({ seq: 1, text: 'later', attachments: [] });
    });

    it('a reconnect forgets the count', () => {
      const s = chatReducer(chatReducer(running(), { type: 'newConversation' }), { type: 'closed' });
      expect(s.stops).toBe(0);
    });

    it('is empty only for a fresh new conversation', () => {
      expect(isEmptyConversation(run([replayed()]))).toBe(true);
      expect(isEmptyConversation(running())).toBe(false);
      // Stopped but still remembered (a session id, a pick, or what is on screen).
      expect(isEmptyConversation(run([replayed({ session_id: 's1' }), init, { type: 'exited', code: null, reason: 'x' }]))).toBe(false);
      expect(isEmptyConversation({ ...initialChatState(), selection: { session_id: 'a', fork: false } })).toBe(false);
      expect(isEmptyConversation(run([init, { type: 'user', text: 'q' }, { type: 'exited', code: null, reason: 'x' }]))).toBe(false);
      expect(isEmptyConversation(run([replayed(), err('spawn_failed')]))).toBe(false);
    });
  });

  it('local model and mode changes are shown at once', () => {
    const s = run([{ type: 'setModel', model: 'sonnet' }, { type: 'setMode', mode: 'plan' }]);
    expect(s).toMatchObject({ model: 'sonnet', mode: 'plan' });
  });
});

const err = (code: string, message = 'm'): ServerEvent => ({ type: 'error', status: 409, code, message });
const started: ServerEvent = { type: 'started', resume: null };

describe('a start that is refused', () => {
  const idle = (): ChatState => ({ ...initialChatState(), ready: true });

  it('goes back to not running, keeps the first error and asks for a resync', () => {
    let s = run([{ type: 'starting', paired: true, resume: { session_id: 'x', fork: false } }], idle());
    expect(s).toMatchObject({ running: true, starts: 1, pairedSends: 1 });
    s = run([err('session_running', 'busy')], s);
    expect(s).toMatchObject({ running: false, starts: 0, resync: true, error: { code: 'session_running' }, selection: null });
    // The send that went with it is refused too: that must not replace the error.
    s = run([err('not_running')], s);
    expect(s.error?.code).toBe('session_running');
    expect(s.pairedSends).toBe(0);
    expect(chatReducer(s, { type: 'resynced' }).resync).toBe(false);
  });

  it('gives the message back to the box when its start is refused', () => {
    let s = run([{ type: 'starting', paired: true, resume: { session_id: 'x', fork: false }, text: 'hello' }, err('session_running')], idle());
    expect(s.restored).toEqual({ seq: 1, text: 'hello', attachments: [] });
    // A start that works lets the message go.
    s = run([{ type: 'starting', paired: true, resume: null, text: 'hi' }, started, err('control_failed')], idle());
    expect(s.restored).toBeNull();
    expect(s.startText).toBeNull();
  });

  // A bot's start refused for its folder (§76), and a start whose chat was gone: no process, so no `started` (the box must come back).
  it.each(['bot_folder_missing', 'bot_folder_failed', 'chat_folder_missing', 'chat_folder_failed', 'session_gone'])('lets go of the start refused with %s, gives the text back and lets the next send start again', (code) => {
    let s = run([{ type: 'starting', paired: true, resume: null, text: 'hello' }], idle());
    expect(s).toMatchObject({ running: true, starts: 1 });
    s = run([err(code, 'why')], s);
    expect(s).toMatchObject({ running: false, busy: false, starts: 0, resync: true, error: { code } });
    expect(s.restored).toEqual({ seq: 1, text: 'hello', attachments: [] });
    expect(decideSend({ ...s, ready: true }, 'again', false)).toMatchObject({ action: 'start' });
    // The resync reconnects and replays: the words of the refusal stay on the screen.
    s = run([{ type: 'resynced' }, { type: 'open' }, replayed()], s);
    expect(s.error?.code).toBe(code);
    expect(s.running).toBe(false);
  });

  it.each(['bot_folder_missing', 'bot_folder_failed', 'chat_folder_missing', 'chat_folder_failed'])('shows %s in the rewind dialog that waits for its preview, not as a rewindable conversation', (code) => {
    const open = chatReducer({ ...idle(), running: true }, { type: 'rewindOpen', messageId: 'u1', text: 'hi' });
    const s = run([err(code, 'why')], open);
    expect(s.rewind).toMatchObject({ error: { code }, previewError: null });
  });

  it('shows a not_running that has no start behind it', () => {
    expect(run([err('not_running')], { ...idle(), running: true }).error?.code).toBe('not_running');
  });

  it('forgets a pick that was refused, back to the one before', () => {
    const before = { session_id: 'old', fork: false };
    let s = run([{ type: 'select', target: { session_id: 'new', fork: true } }], { ...idle(), selection: before });
    expect(s.selection).toEqual({ session_id: 'new', fork: true });
    s = run([err('invalid_request')], s);
    expect(s.selection).toEqual(before);
  });

  it('a start that works clears the count; its paired send is echoed', () => {
    let s = run([{ type: 'starting', paired: true, resume: null }, started], idle());
    expect(s).toMatchObject({ starts: 0, running: true });
    s = run([{ type: 'user', text: 'q' }], s);
    expect(s.pairedSends).toBe(0);
  });

  it('a spawn failure swallows the paired send\'s not_running', () => {
    let s = run([{ type: 'starting', paired: true, resume: null }, started, { type: 'exited', code: null, reason: 'claude not found' }], idle());
    s = run([err('not_running')], s);
    expect(s.error).toBeNull();
    expect(s.exited?.reason).toBe('claude not found');
  });
});

describe('review follow-ups', () => {
  const ready = (over: Partial<ChatState> = {}): ChatState => ({ ...initialChatState(), ready: true, ...over });

  it('started of a replay leaves the error and the pick alone; the answer to our start clears them', () => {
    const err0 = { status: 409, code: 'session_running', message: 'm' };
    // a replay runs before `replayed`, so the screen is not ready yet
    const replay = run([started], ready({ ready: false, error: err0 }));
    expect(replay.error).toEqual(err0);
    const ours = run([started], ready({ starts: 1, error: err0 }));
    expect(ours.error).toBeNull();
  });

  it('the pick is what started says the start continued, live or in a replay', () => {
    const fork = { session_id: 'b2', fork: true };
    const live = run([{ type: 'started', resume: fork }], ready({ starts: 1 }));
    expect(live.selection).toEqual(fork);
    // A reconnect before init: open keeps nothing the server did not say; the replay restores it.
    const replay = run([{ type: 'open' }, { type: 'started', resume: fork }, replayed({ running: true })]);
    expect(selectedConversation(replay.sessionId, [], replay.selection)).toBe('fork:b2');
    const ended = run([{ type: 'exited', code: null, reason: 'stopped' }], replay);
    expect(decideSend({ ...ended, ready: true }, 'hi')).toEqual({ action: 'start', resume: fork });
    // A resume (not a branch) is known by its id at once.
    const resumed = run([{ type: 'started', resume: { session_id: 'a1', fork: false } }, replayed({ running: true, session_id: 'a1' })]);
    expect(selectedConversation(resumed.sessionId, [], resumed.selection)).toBe('current');
    expect(decideSend({ ...run([{ type: 'exited', code: null, reason: 'x' }], resumed), ready: true }, 'hi')).toEqual({
      action: 'start',
      resume: { session_id: 'a1', fork: false },
    });
  });

  it('the mode event updates the mode', () => {
    expect(run([{ type: 'mode', mode: 'acceptEdits' }]).mode).toBe('acceptEdits');
  });

  it('history keeps the paired send count and marks its tools as without results', () => {
    const s = run(
      [
        {
          type: 'history',
          events: [
            { type: 'user', text: 'old' },
            { type: 'assistant', message_id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] },
          ],
        },
      ],
      ready({ pairedSends: 1 }),
    );
    expect(s.pairedSends).toBe(1);
    expect(s.items[1]).toMatchObject({ kind: 'tool', fromHistory: true });
    // The start fails to run: the paired send's refusal is still swallowed.
    const failed = run([{ type: 'exited', code: null, reason: 'claude not found' }, err('not_running')], s);
    expect(failed.error).toBeNull();
  });

  it('restored keeps counting across a new conversation, a pick and a close', () => {
    let s = run([{ type: 'queue', text: 'a' }, { type: 'exited', code: null, reason: 'x' }], ready({ running: true }));
    expect(s.restored?.seq).toBe(1);
    s = run([{ type: 'newConversation' }, { type: 'stopped' }, { type: 'queue', text: 'b' }, { type: 'exited', code: null, reason: 'x' }], s);
    expect(s.restored).toEqual({ seq: 2, text: 'b', attachments: [] });
    s = run([{ type: 'select', target: null }, { type: 'queue', text: 'c' }, { type: 'closed' }], s);
    expect(s.restored).toEqual({ seq: 3, text: 'c', attachments: [] });
    expect(s.queued).toEqual([]);
  });

  it('two picks in a row wait for two starteds, and history waits too', () => {
    let s = run([{ type: 'select', target: null }, { type: 'select', target: { session_id: 'a', fork: false } }], ready());
    expect(s.starts).toBe(2);
    s = run([{ type: 'history', events: [{ type: 'user', text: 'old' }] }, { type: 'history_unavailable' }], s);
    expect(s.items).toEqual([]);
    expect(s.historyUnavailable).toBe(false);
    s = run([started, { type: 'history', events: [{ type: 'user', text: 'old' }] }], s);
    expect(s.starts).toBe(1);
    expect(s.items).toEqual([]);
    s = run([started, { type: 'history', events: [{ type: 'user', text: 'new' }] }], s);
    expect(s.items).toHaveLength(1);
  });

  describe('the values sent around started (§47)', () => {
    const values: ServerEvent[] = [
      { type: 'model', model: 'opus' },
      { type: 'mode', mode: 'plan' },
      { type: 'effort', effort: 'high' },
    ];
    const old = (): ChatState => ready({ running: true, sessionId: 'old', model: 'claude-sonnet-4-6', mode: 'default', effort: 'low' });

    it('a conversation begun elsewhere replaces the model, mode and effort', () => {
      const s = run([started, ...values], old());
      expect(s.starts).toBe(0);
      expect(s).toMatchObject({ model: 'opus', mode: 'plan', effort: 'high' });
    });

    it('a stale init, model, mode and effort before started leave the picked conversation alone', () => {
      const staleInit: ServerEvent = { type: 'init', session_id: 'x', model: 'sonnet', permission_mode: 'default', cwd: '/old' };
      const stale: ServerEvent[] = [staleInit, { type: 'model', model: 'sonnet' }, { type: 'mode', mode: 'default' }, { type: 'effort', effort: 'low' }];
      const picked = run([{ type: 'select', target: null, model: 'opus', effort: 'high' }], old());
      expect(picked).toMatchObject({ starts: 1, model: 'opus', effort: 'high', sessionId: null });
      let s = run(stale, picked);
      expect(s).toEqual(picked);
      s = run([started, { type: 'model', model: 'haiku' }, { type: 'mode', mode: 'acceptEdits' }, { type: 'effort', effort: 'max' }], s);
      expect(s).toMatchObject({ starts: 0, model: 'haiku', mode: 'acceptEdits', effort: 'max' });
    });

    it('a start sent with the message drops the stale values too, and takes those after started', () => {
      const starting = run([{ type: 'starting', paired: true, resume: null, model: 'opus', effort: 'high' }], old());
      expect(starting.starts).toBe(1);
      const stale: ServerEvent[] = [{ type: 'init', session_id: 'x', model: 'sonnet', permission_mode: 'default', cwd: '/old' }, { type: 'model', model: 'sonnet' }, { type: 'mode', mode: 'default' }, { type: 'effort', effort: 'low' }];
      expect(run(stale, starting)).toEqual(starting);
      const s = run([started, ...values], starting);
      expect(s).toMatchObject({ starts: 0, model: 'opus', mode: 'plan', effort: 'high' });
    });

    it('a refused start returns starts to 0, and the values that follow apply', () => {
      let s = run([{ type: 'starting', paired: true, resume: null }, err('session_running', 'busy')], old());
      expect(s.starts).toBe(0);
      s = run([{ type: 'model', model: 'opus' }, { type: 'effort', effort: 'high' }], s);
      expect(s).toMatchObject({ model: 'opus', effort: 'high' });
    });

    it('two starts: the values after the first started are dropped, those after the second apply', () => {
      let s = run([{ type: 'select', target: null }, { type: 'select', target: { session_id: 'a', fork: false } }], old());
      expect(s.starts).toBe(2);
      const kept = { model: s.model, mode: s.mode, effort: s.effort };
      s = run([started, ...values], s);
      expect(s).toMatchObject({ starts: 1, ...kept });
      s = run([started, { type: 'model', model: 'haiku' }, { type: 'mode', mode: 'acceptEdits' }, { type: 'effort', effort: 'max' }], s);
      expect(s).toMatchObject({ starts: 0, model: 'haiku', mode: 'acceptEdits', effort: 'max' });
    });
  });

  it('only the start\'s own refusals undo a start', () => {
    const s = run([err('control_failed', 'x')], ready({ starts: 1, running: true }));
    expect(s.starts).toBe(1);
    expect(s.running).toBe(true);
  });
});

describe('the boundary between conversations', () => {
  it('drops the old conversation\'s events until started', () => {
    let s = run([{ type: 'select', target: null }], { ...initialChatState(), ready: true, running: true });
    s = run(
      [
        { type: 'user', text: 'old' },
        { type: 'partial', text: 'old' },
        { type: 'assistant', message_id: 'm', content: [{ type: 'text', markdown: 'old', html: 'old' }] },
        { type: 'result', subtype: 'success', is_error: false, duration_ms: 1, cost_usd: null, message: null },
        permission('r-old'),
      ],
      s,
    );
    expect(s.items).toEqual([]);
    expect(s.lastResult).toBeNull();
    s = run([started, { type: 'user', text: 'new' }], s);
    expect(s.items).toHaveLength(1);
    expect(s.starts).toBe(0);
  });

  it('drops permission answers and cancellations while a start is out', () => {
    const waiting = run([permission('r1')]);
    const during = run(
      [
        { type: 'permission_answered', request_id: 'r1', answer: 'allowed' },
        { type: 'permission_cancelled', request_id: 'r1' },
      ],
      { ...waiting, starts: 1 },
    );
    expect(during.items[0]).toMatchObject({ status: 'pending' });
  });

  it('started clears what the old conversation left', () => {
    const s = run([{ type: 'user', text: 'q' }, { type: 'omitted' }, started]);
    expect(s).toMatchObject({ items: [], omitted: false, busy: false, running: true, sessionId: null });
  });
});

const resultEvent = (duration_ms: number | null, cost_usd: number | null): ServerEvent => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms,
  cost_usd,
  message: null,
});

describe('a conversation started by the API and turns the parent begins by itself (§65)', () => {
  const ready = (over: Partial<ChatState> = {}): ChatState => ({ ...initialChatState(), ready: true, ...over });

  it('a started we did not send replaces the conversation on screen, while connected', () => {
    const old = run([init, { type: 'user', text: 'old' }, resultEvent(10, 0.01)], ready({ running: true }));
    expect(old.items).toHaveLength(1);
    const s = run([started, { type: 'user', text: 'new' }], old);
    expect(s).toMatchObject({ running: true, sessionId: null, lastResult: null, selection: null, busy: true });
    expect(s.items).toEqual([expect.objectContaining({ kind: 'user', text: 'new' })]);
  });

  it('a started in a replay builds the conversation from nothing', () => {
    const before = run([init, { type: 'user', text: 'previous' }, resultEvent(1, null)], ready({ running: true }));
    expect(before.items).toHaveLength(1);
    const s = run([
      { type: 'open' },
      started,
      init,
      { type: 'user', text: 'task' },
      { type: 'assistant', message_id: 'm1', content: [{ type: 'text', markdown: 'ok', html: '<p>ok</p>' }] },
      resultEvent(5, null),
      replayed({ running: true, session_id: 's1' }),
    ], before);
    expect(s.items).not.toContainEqual(expect.objectContaining({ text: 'previous' }));
    expect(s.items).toHaveLength(2);
    expect(s).toMatchObject({ ready: true, running: true, busy: false, sessionId: 's1' });
  });

  it('an outside started closes the rewind dialog and the error strip, except in a rewind or a replay', () => {
    const dialog = { messageId: 'u1', text: 'q', preview: null, busy: false, sent: null, error: null, previewError: null };
    const error = { status: 500, code: 'x', message: 'old' };
    const open = ready({ running: true, error, rewind: dialog });
    expect(run([started], open)).toMatchObject({ rewind: null, error: null });
    // a rewind in progress restarts the conversation itself: its `rewound` still needs the dialog
    const rewinding = ready({ running: true, error, rewind: { ...dialog, busy: true, sent: 'both' } });
    expect(run([started], rewinding)).toMatchObject({ rewind: { busy: true }, error });
    // a replay (not ready yet) keeps both
    expect(run([started], { ...open, ready: false })).toMatchObject({ rewind: dialog, error });
    // the answer to our own start only clears the error, as before
    expect(run([started], { ...open, starts: 1 })).toMatchObject({ rewind: dialog, error: null });
  });

  it('a history holding only an assistant leaves busy false', () => {
    const s = run([
      started,
      { type: 'history', events: [{ type: 'assistant', message_id: 'm1', content: [{ type: 'text', markdown: 'a', html: 'a' }] }] },
    ]);
    expect(s.items).toHaveLength(1);
    expect(s.busy).toBe(false);
  });

  it('result, assistant, result: the second turn is busy and each result shows its own line', () => {
    const text = (m: string): ServerEvent => ({ type: 'assistant', message_id: 'm1', content: [{ type: 'text', markdown: m, html: m }] });
    let s = run([started, init, { type: 'user', text: 'go' }, text('a'), resultEvent(1000, 0.5)]);
    expect(s.busy).toBe(false);
    expect(s.lastResult).toMatchObject({ durationMs: 1000, costUsd: 0.5 });
    s = run([text('subagent done')], s);
    expect(s.busy).toBe(true);
    s = run([resultEvent(3000, 0.25)], s);
    expect(s.busy).toBe(false);
    expect(s.lastResult).toMatchObject({ durationMs: 3000, costUsd: 0.25 });
    expect(resultLine(s.lastResult!)).toBe('3.0s · $0.25');
  });

  it('a partial or a permission request after a result is busy again', () => {
    const done = run([started, init, { type: 'user', text: 'go' }, resultEvent(1, null)]);
    expect(run([{ type: 'partial', text: 'x' }], done).busy).toBe(true);
    const asked = run([permission('r1')], done);
    expect(asked.busy).toBe(true);
    expect(run([resultEvent(1, null)], asked)).toMatchObject({ busy: false });
  });

  it('an empty result of 2 ms does not break the screen', () => {
    const s = run([started, init, resultEvent(2, null)]);
    expect(s.busy).toBe(false);
    expect(resultLine(s.lastResult!)).toBe('2ms');
    const after = run([{ type: 'assistant', message_id: 'm1', content: [] }, resultEvent(2, null)], s);
    expect(after.busy).toBe(false);
  });
});

describe('the picked conversation', () => {
  const ready = (over: Partial<ChatState> = {}): ChatState => ({ ...initialChatState(), ready: true, ...over });
  const fork = { session_id: 'b2', fork: true };

  it('is the one shown and continued before init comes', () => {
    const s = run([{ type: 'select', target: fork }], ready());
    expect(selectedConversation(s.sessionId, [], s.selection)).toBe('fork:b2');
    // The process ended before it ever said init: the next message branches again.
    const ended = run([{ type: 'started', resume: fork }, { type: 'exited', code: null, reason: 'stopped' }], s);
    expect(decideSend(ended, 'hi')).toEqual({ action: 'start', resume: fork });
  });

  it('gives way to the session init names', () => {
    const s = run([{ type: 'select', target: fork }, started, init], ready());
    expect(selectedConversation(s.sessionId, [], s.selection)).toBe('current');
    const ended = run([{ type: 'exited', code: null, reason: 'x' }], s);
    expect(decideSend(ended, 'hi')).toEqual({ action: 'start', resume: { session_id: 's1', fork: false } });
  });

  it('a start after an exit remembers what it resumed', () => {
    const resume = { session_id: 's1', fork: false };
    const s = run([{ type: 'starting', paired: true, resume }, { type: 'started', resume }, { type: 'exited', code: null, reason: 'boom' }], ready({ sessionId: 's1' }));
    expect(decideSend(s, 'hi')).toEqual({ action: 'start', resume });
  });
});

describe('connection state', () => {
  it('a closed connection is not ready, and nothing sent in it is taken', () => {
    const s = run([{ type: 'closed' }], { ...initialChatState(), ready: true, running: true });
    expect(s.ready).toBe(false);
    expect(decideSend(s, 'hi')).toEqual({ action: 'ignore' });
  });

  it('open keeps the pick and the error a refused start left', () => {
    const s = run([{ type: 'open' }], { ...initialChatState(), selection: { session_id: 'a', fork: false }, error: { status: 409, code: 'x', message: 'm' }, items: [{ kind: 'user', id: 1, text: 'q', attachments: [] }] });
    expect(s.selection).toEqual({ session_id: 'a', fork: false });
    expect(s.error?.code).toBe('x');
    expect(s.items).toEqual([]);
  });
});

describe('model and mode changes', () => {
  const running = (): ChatState => ({ ...initialChatState(), ready: true, running: true, model: 'claude-opus-4-8', mode: 'default' });

  it('stay as picked when the server confirms the same value', () => {
    const s = run([{ type: 'setModel', model: 'sonnet' }, { type: 'model', model: 'sonnet' }, { type: 'setMode', mode: 'plan' }, { type: 'mode', mode: 'plan' }], running());
    expect(s).toMatchObject({ model: 'sonnet', mode: 'plan', error: null });
  });

  it('go back to the server\'s value after the error when claude refuses', () => {
    let s = run([{ type: 'setModel', model: 'sonnet' }], running());
    s = run([err('control_failed', 'no such model')], s);
    expect(s).toMatchObject({ model: 'sonnet', error: { code: 'control_failed' } });
    s = run([{ type: 'model', model: 'claude-opus-4-8' }], s);
    expect(s.model).toBe('claude-opus-4-8');
    s = run([{ type: 'setMode', mode: 'plan' }, err('control_failed'), { type: 'mode', mode: 'default' }], running());
    expect(s.mode).toBe('default');
  });

  it('settle on the server\'s value when the second of two quick changes fails', () => {
    // The web does not guess which change failed; it follows the settled value (the server's tests cover that it is right).
    const s = run(
      [
        { type: 'setModel', model: 'sonnet' },
        { type: 'setModel', model: 'haiku' },
        err('control_failed', 'no such model'),
        { type: 'model', model: 'sonnet' },
      ],
      running(),
    );
    expect(s).toMatchObject({ model: 'sonnet', error: { code: 'control_failed' } });
  });

  it('a model event with no name keeps the model', () => {
    expect(run([{ type: 'model', model: '' }], running()).model).toBe('claude-opus-4-8');
  });
});

describe('queued messages of an ended conversation', () => {
  it('are put back for the message box', () => {
    const s = run([{ type: 'queue', text: 'a' }, { type: 'queue', text: 'b' }, { type: 'exited', code: 1, reason: 'x' }], { ...initialChatState(), ready: true, running: true });
    expect(s.restored).toEqual({ seq: 1, text: 'a\n\nb', attachments: [] });
    expect(s.queued).toEqual([]);
    const again = run([{ type: 'queue', text: 'c' }, { type: 'exited', code: 1, reason: 'x' }], s);
    expect(again.restored?.seq).toBe(2);
  });
});

describe('decideSend and the queue', () => {
  const ready = (over: Partial<ChatState> = {}): ChatState => ({ ...initialChatState(), ready: true, ...over });

  it('ignores blank text and a state not known yet', () => {
    expect(decideSend(ready(), '  \n')).toEqual({ action: 'ignore' });
    expect(decideSend(initialChatState(), 'hi')).toEqual({ action: 'ignore' });
  });

  it('starts a conversation when none runs, continuing the known one', () => {
    expect(decideSend(ready(), 'hi')).toEqual({ action: 'start', resume: null });
    expect(decideSend(ready({ sessionId: 's1' }), 'hi')).toEqual({ action: 'start', resume: { session_id: 's1', fork: false } });
  });

  it('sends while a process runs and queues while a request waits', () => {
    expect(decideSend(ready({ running: true }), 'hi')).toEqual({ action: 'send' });
    const waiting = run([permission('r1')], ready({ running: true }));
    expect(decideSend(waiting, 'hi')).toEqual({ action: 'queue' });
  });

  it('releases the queue only once nothing waits', () => {
    let s = run([permission('r1'), { type: 'queue', text: 'a' }, { type: 'queue', text: 'b' }], ready({ running: true }));
    expect(nextQueued(s)).toBeNull();
    s = chatReducer(s, { type: 'answered', requestId: 'r1', allow: true, always: false });
    expect(nextQueued(s)).toEqual({ text: 'a', attachments: [] });
    s = chatReducer(s, { type: 'unqueue' });
    expect(nextQueued(s)).toEqual({ text: 'b', attachments: [] });
    expect(nextQueued({ ...s, running: false })).toBeNull();
  });
});

const pic: ChatAttachment = { name: 'a.png', kind: 'image', size: 10, media_type: 'image/png', data: 'AAAA', thumbnail: 'data:image/jpeg;base64,xx' };

describe('attachments in the chat state', () => {
  const ready = (over: Partial<ChatState> = {}): ChatState => ({ ...initialChatState(), ready: true, ...over });

  it('a user event keeps its attachments (none when the key is absent, nulls from a history)', () => {
    const s = run([
      { type: 'user', text: 'a', attachments: [{ name: 'a.png', kind: 'image', size: 10, thumbnail: 't' }] },
      { type: 'user', text: 'b' },
      { type: 'user', text: '', attachments: [{ name: null, kind: 'image', size: null, thumbnail: null }] },
    ]);
    expect(s.items.map((i) => (i.kind === 'user' ? i.attachments.length : -1))).toEqual([1, 0, 1]);
    expect(s.items[2]).toMatchObject({ text: '', attachments: [{ name: null, size: null, thumbnail: null }] });
  });

  it('parses a user frame with attachments', () => {
    const ev = parseServerEvent(JSON.stringify({ type: 'user', text: 'x', attachments: [{ name: 'a.pdf', kind: 'pdf', size: 1, thumbnail: null }] }));
    expect(ev).toMatchObject({ type: 'user', attachments: [{ kind: 'pdf' }] });
  });

  it('queues a message with its files and puts both back when the conversation ends', () => {
    let s = run([{ type: 'queue', text: '', attachments: [pic] }, { type: 'queue', text: 'b' }], ready({ running: true }));
    expect(s.queued).toEqual([{ text: '', attachments: [pic] }, { text: 'b', attachments: [] }]);
    expect(nextQueued(s)).toEqual({ text: '', attachments: [pic] });
    s = run([{ type: 'exited', code: 1, reason: 'x' }], s);
    expect(s.restored).toEqual({ seq: 1, text: 'b', attachments: [pic] });
  });

  it('a refused start gives its files back with its text', () => {
    let s = run([{ type: 'starting', paired: true, resume: null, text: '', attachments: [pic] }], ready());
    s = run([err('session_running')], s);
    expect(s.restored).toEqual({ seq: 1, text: '', attachments: [pic] });
  });

  it('restoredTaken drops the files from restored and keeps the rest', () => {
    let s = run([{ type: 'queue', text: 'b', attachments: [pic] }, { type: 'exited', code: 1, reason: 'x' }], ready({ running: true }));
    s = run([{ type: 'restoredTaken' }], s);
    expect(s.restored).toEqual({ seq: 1, text: 'b', attachments: [] });
    expect(run([{ type: 'restoredTaken' }], s)).toBe(s);
  });

  it('decideSend takes a message with only files, but not an empty one', () => {
    expect(decideSend(ready(), '  ', true)).toEqual({ action: 'start', resume: null });
    expect(decideSend(ready({ running: true }), '', true)).toEqual({ action: 'send' });
    expect(decideSend(ready({ running: true }), '', false)).toEqual({ action: 'ignore' });
  });

  it('shows an attachment_invalid refusal as an error with the server message', () => {
    const s = run([{ type: 'error', status: 400, code: 'attachment_invalid', message: 'too big' }], ready({ running: true }));
    expect(s.error?.code).toBe('attachment_invalid');
  });

  it('a refused paired send gives its count back (no user event comes)', () => {
    let s = run([{ type: 'starting', paired: true, resume: null }, started], ready());
    expect(s.pairedSends).toBe(1);
    s = run([{ type: 'error', status: 400, code: 'attachment_invalid', message: 'bad' }], s);
    expect(s.pairedSends).toBe(0);
    expect(s.error?.code).toBe('attachment_invalid');
  });
});

describe('modes and models', () => {
  it('maps the screen modes to claude and back', () => {
    expect(chatModeValue('manual')).toBe('default');
    expect(chatModeValue('bypass')).toBe('bypassPermissions');
    expect(chatModeValue('acceptEdits')).toBe('acceptEdits');
    expect(chatModeOf('default')).toBe('manual');
    expect(chatModeOf('bypassPermissions')).toBe('bypass');
    expect(chatModeOf('dontAsk')).toBeNull();
    expect(chatModeOf(null)).toBeNull();
  });

  it('finds the alias in a model name', () => {
    expect(chatModelOf('claude-fable-5-1')).toBe('fable');
    expect(chatModelOf('claude-opus-4-8')).toBe('opus');
    expect(chatModelOf('claude-sonnet-5-5')).toBe('sonnet');
    expect(chatModelOf('haiku')).toBe('haiku');
    expect(chatModelOf('gpt')).toBeNull();
    expect(chatModelOf(null)).toBeNull();
  });
});

describe('tool targets', () => {
  it('names the file, relative to the worktree', () => {
    expect(toolTarget('Read', { file_path: '/w/src/a.rs' }, '/w')).toBe('src/a.rs');
    expect(toolTarget('Edit', { file_path: '/elsewhere/a.rs' }, '/w')).toBe('/elsewhere/a.rs');
    expect(toolTarget('Write', { file_path: '/w/a' })).toBe('/w/a');
    expect(relativeToCwd('/w/a', '/w/')).toBe('a');
  });

  it('uses the first line of a command, the pattern of a search, the url of a fetch', () => {
    expect(toolTarget('Bash', { command: 'ls -la\necho hi' })).toBe('ls -la');
    expect(toolTarget('Grep', { pattern: 'foo', path: '/w/src' }, '/w')).toBe('foo');
    expect(toolTarget('Glob', { pattern: '**/*.rs' })).toBe('**/*.rs');
    expect(toolTarget('WebFetch', { url: 'https://example.com' })).toBe('https://example.com');
    expect(toolTarget('WebSearch', { query: 'rust' })).toBe('rust');
  });

  it('falls back to a likely field, or nothing', () => {
    expect(toolTarget('Task', { description: 'Explore', prompt: 'long' })).toBe('Explore');
    expect(toolTarget('TodoWrite', { todos: [] })).toBe('');
    expect(toolTarget('X', null)).toBe('');
    expect(toolTarget('Bash', { command: 'x'.repeat(200) })).toHaveLength(80);
  });

  it('summarises a permission input', () => {
    expect(permissionSummary('Bash', { command: 'rm -rf x' })).toBe('rm -rf x');
    expect(permissionSummary('Custom', { a: 1 })).toBe('{"a":1}');
    expect(permissionSummary('Custom', {})).toBe('');
    expect(permissionSummary('Custom', null)).toBe('');
  });

  it('shows an input as indented JSON, cut', () => {
    expect(inputText({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(Array.from(inputText({ a: 'x'.repeat(5000) })).length).toBe(2000);
  });
});

describe('footer and keys', () => {
  it('words the duration and the cost', () => {
    expect(formatDuration(850)).toBe('850ms');
    expect(formatDuration(3200)).toBe('3.2s');
    expect(formatDuration(65_000)).toBe('1m 5s');
    expect(formatCost(0.0123)).toBe('$0.01');
    expect(formatCost(0.00123)).toBe('$0.0012');
    expect(resultLine({ isError: false, subtype: 'success', durationMs: 3200, costUsd: 0.25, message: null })).toBe('3.2s · $0.25');
    expect(resultLine({ isError: false, subtype: 'success', durationMs: null, costUsd: null, message: null })).toBe('');
    const failed = { isError: true, subtype: 'error_during_execution', durationMs: 3200, costUsd: null, message: 'boom' };
    expect(resultSummary(failed, en)).toBe('Stopped or failed · 3.2s');
    expect(resultSummary(failed, ja)).toBe('中断または失敗 · 3.2s');
    expect(resultSummary({ ...failed, durationMs: null }, en)).toBe('Stopped or failed');
  });

  it('sends on Enter and ⌘/Ctrl+Enter by default; Shift+Enter is a new line; an IME composition never sends', () => {
    const key = { key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false };
    expect(isSendKey(key, false)).toBe(true);
    expect(isSendKey({ ...key, metaKey: true }, false)).toBe(true);
    expect(isSendKey({ ...key, ctrlKey: true }, false)).toBe(true);
    expect(isSendKey({ ...key, shiftKey: true }, false)).toBe(false);
    expect(isSendKey({ ...key, isComposing: true }, false)).toBe(false);
    expect(isSendKey({ ...key, keyCode: 229 }, false)).toBe(false);
    expect(isSendKey({ ...key, metaKey: true, isComposing: true }, false)).toBe(false);
    expect(isSendKey({ ...key, altKey: true }, false)).toBe(false);
    expect(isSendKey({ ...key, metaKey: true, shiftKey: true }, false)).toBe(true);
    expect(isSendKey({ ...key, ctrlKey: true, shiftKey: true }, false)).toBe(true);
    expect(isSendKey({ ...key, key: 'a' }, false)).toBe(false);
  });

  it('with ⌘+Enter only, Enter and Shift+Enter are new lines; an IME composition never sends', () => {
    const key = { key: 'Enter', ctrlKey: false, metaKey: true, shiftKey: false, isComposing: false };
    expect(isSendKey(key, true)).toBe(true);
    expect(isSendKey({ ...key, metaKey: false, ctrlKey: true }, true)).toBe(true);
    expect(isSendKey({ ...key, metaKey: false }, true)).toBe(false);
    expect(isSendKey({ ...key, metaKey: false, shiftKey: true }, true)).toBe(false);
    expect(isSendKey({ ...key, isComposing: true }, true)).toBe(false);
    expect(isSendKey({ ...key, keyCode: 229 }, true)).toBe(false);
    expect(isSendKey({ ...key, metaKey: true, shiftKey: true }, true)).toBe(true);
    expect(isSendKey({ ...key, metaKey: false, ctrlKey: true, shiftKey: true }, true)).toBe(true);
    expect(isSendKey({ ...key, metaKey: false, altKey: true }, true)).toBe(false);
    expect(isSendKey({ ...key, key: 'a' }, true)).toBe(false);
  });
});

describe('server frames', () => {
  it('parses a known event and refuses anything else', () => {
    expect(parseServerEvent('{"type":"partial","text":"a"}')).toEqual({ type: 'partial', text: 'a' });
    expect(parseServerEvent('{"type":"permission_answered","request_id":"r1","answer":"always"}')).toEqual({ type: 'permission_answered', request_id: 'r1', answer: 'always' });
    expect(parseServerEvent('{"type":"nope"}')).toBeNull();
    expect(parseServerEvent('not json')).toBeNull();
    expect(parseServerEvent('3')).toBeNull();
  });
});

describe('the conversation picker', () => {
  const idle: ClaudeSessionSummary = { session_id: 'a1', first_prompt: 'Fix the bug', updated_at: '2026-10-27T00:00:00Z', running: false, chat_id: null };
  const busy: ClaudeSessionSummary = { ...idle, session_id: 'b2', running: true };

  it('encodes resume and fork', () => {
    expect(conversationValue(idle)).toBe('resume:a1');
    expect(conversationValue(busy)).toBe('fork:b2');
    expect(parseConversationValue('new')).toBeNull();
    expect(parseConversationValue('resume:a1')).toEqual({ session_id: 'a1', fork: false });
    expect(parseConversationValue('fork:b2')).toEqual({ session_id: 'b2', fork: true });
    expect(parseConversationValue('current')).toBeUndefined();
  });

  it('shows the conversation the chat runs', () => {
    expect(selectedConversation(null, [idle])).toBe('new');
    expect(selectedConversation('a1', [idle, busy])).toBe('resume:a1');
    expect(selectedConversation('zz', [idle])).toBe('current');
  });

  it('labels a running session as branch-only', () => {
    expect(conversationLabel(busy, en, '1d ago')).toBe('Running · Fix the bug — continue as a branch');
    expect(conversationLabel(idle, en, '1d ago')).toBe('Fix the bug · 1d ago');
    expect(conversationLabel({ ...idle, first_prompt: ' ' }, en, 'x')).toBe('(no message) · x');
    expect(conversationLabel(busy, ja, 'x')).toBe('実行中 · Fix the bug（分岐して続ける）');
  });

  it('a conversation another chat holds can only be branched, and says so (docs/design.md §59)', () => {
    const held = { ...idle, chat_id: 5 };
    expect(heldByOtherChat(held, 6, null)).toBe(true);
    // Its own chat's, one nobody holds, and the one this chat runs are not.
    expect(heldByOtherChat(held, 5, null)).toBe(false);
    expect(heldByOtherChat(idle, 6, null)).toBe(false);
    expect(heldByOtherChat(held, undefined, 'a1')).toBe(false);
    // The right panel (no chat id) cannot tell the default chat's id: another conversation held is "other",
    // unless it is the one just picked to resume (the chat claimed it before `init`).
    expect(heldByOtherChat(held, undefined, null)).toBe(true);
    expect(conversationValue(held, true)).toBe('fork:a1');
    expect(conversationLabel(held, en, 'x', true)).toBe('Open in another session · Fix the bug — continue as a branch');
    expect(conversationLabel(held, ja, 'x', true)).toBe('別のセッションで開いています · Fix the bug（分岐して続ける）');
    expect(chatErrorMessage({ code: 'conversation_in_other_chat', message: 'm', status: 409 }, en)).toContain('Continue it as a branch');
  });
});

describe('a late rewound (docs/design.md §61)', () => {
  const dialog = (over: Partial<NonNullable<ChatState['rewind']>> = {}): ChatState => ({
    ...initialChatState(),
    rewind: { messageId: 'u1', text: 't', preview: null, busy: false, sent: 'both', error: null, previewError: null, ...over },
  });
  const timeout = { status: 500, code: 'rewind_timeout', message: 'slow' };
  const late: ServerEvent = { type: 'rewound', user_message_id: 'u1', files_changed: 2, late: true };

  it('closes the dialog of the same message that shows a failure, without the strip or the box', () => {
    const s = run([late], dialog({ error: timeout }));
    expect(s.rewind).toBeNull();
    expect(s.error).toBeNull();
    expect(s.prefill).toBeNull();
  });

  it('closes the dialog of a rewind stopped while waiting', () => {
    const s = run([late], dialog({ error: { status: 409, code: 'not_running', message: 'x' } }));
    expect(s.rewind).toBeNull();
  });

  it('leaves a dialog still waiting for its preview', () => {
    const from = dialog({ sent: null });
    expect(run([late], from)).toBe(from);
  });

  it('leaves a dialog that shows a failed start, for the rewound of that attempt to move to the strip', () => {
    const failed = { status: 500, code: 'rewind_start_failed', message: 'x' };
    const mid = run([late], dialog({ error: failed }));
    expect(mid.rewind?.error).toEqual(failed);
    const s = run([{ type: 'rewound', user_message_id: 'u1', files_changed: 1 }], mid);
    expect(s.rewind).toBeNull();
    expect(s.error).toEqual(failed);
  });

  it('closes a dialog whose preview failed, but not while a rewind is out', () => {
    const previewError = { status: 500, code: 'rewind_timeout', message: 'slow' };
    expect(run([late], dialog({ sent: null, previewError })).rewind).toBeNull();
    const busy = dialog({ busy: true, previewError });
    expect(run([late], busy)).toBe(busy);
  });

  it('leaves the dialog of another message', () => {
    const from = dialog({ messageId: 'u2', error: timeout });
    expect(run([late], from)).toBe(from);
  });

  it('leaves a dialog that shows no failure', () => {
    const from = dialog({ busy: true });
    expect(run([late], from)).toBe(from);
  });

  it('does nothing without a dialog', () => {
    const from = initialChatState();
    expect(run([late], from)).toBe(from);
  });

  it('closes the dialog and moves the failure to the strip when not late', () => {
    const s = run([{ type: 'rewound', user_message_id: 'u9', files_changed: 1 }], dialog({ error: timeout }));
    expect(s.rewind).toBeNull();
    expect(s.error).toEqual(timeout);
  });
});

describe('API failures (docs/design.md §47, Issue #1148)', () => {
  const failure: ServerEvent = { type: 'api_error', error: 'authentication_failed', message: 'Not logged in · Please run /login' };
  const result = (message: string | null): ServerEvent => ({
    type: 'result',
    subtype: 'success',
    is_error: true,
    duration_ms: 10,
    cost_usd: null,
    message,
  });
  const apiErrors = (s: ChatState) => s.items.filter((i) => i.kind === 'api_error');

  it('draws an api_error as its own item and drops the answer being written', () => {
    const s = run([replayed({ running: true }), { type: 'partial', text: 'Hel' }, failure]);
    expect(s.partial).toBe('');
    expect(apiErrors(s)).toEqual([{ kind: 'api_error', id: 1, error: 'authentication_failed', message: 'Not logged in · Please run /login' }]);
    expect(s.items.some((i) => i.kind === 'assistant')).toBe(false);
  });

  it('draws an api_error of a history too', () => {
    const s = run([{ type: 'history', events: [failure] }]);
    expect(apiErrors(s)).toHaveLength(1);
  });

  it('does not repeat the error under it as the result message', () => {
    expect(run([failure, result(failure.message)]).lastResult?.message).toBeNull();
    expect(run([failure, result(`${failure.message}\n`)]).lastResult?.message).toBeNull();
    expect(run([failure, result('other')]).lastResult?.message).toBe('other');
    expect(run([result(failure.message)]).lastResult?.message).toBe(failure.message);
  });

  it('continues in a new process after an account_error exit', () => {
    const s = run([
      replayed({ running: true }),
      init,
      failure,
      result(failure.message),
      { type: 'exited', code: null, reason: 'account_error' },
    ]);
    expect(s.running).toBe(false);
    expect(decideSend(s, 'again')).toEqual({ action: 'start', resume: { session_id: 's1', fork: false } });
  });

  it('drops an api_error that belongs to the conversation a start replaces', () => {
    const s = run([{ type: 'starting', paired: false, resume: null }, failure]);
    expect(apiErrors(s)).toHaveLength(0);
  });

  it('keeps the uuids around an api_error in a history', () => {
    const u = (uuid: string): ServerEvent => ({ type: 'user', text: uuid, uuid });
    const s = run([{ type: 'history', events: [u('a'), failure, u('b')] }]);
    expect(s.items.map((i) => (i.kind === 'user' ? i.uuid : i.kind))).toEqual(['a', 'api_error', 'b']);
  });

  it('draws a replay: no repeated message, the exit stays', () => {
    const s = run([
      failure,
      result(failure.message),
      { type: 'exited', code: null, reason: 'account_error' },
      replayed({ running: false }),
    ]);
    expect(s.lastResult?.message).toBeNull();
    expect(s.exited).toEqual({ code: null, reason: 'account_error' });
  });

  it('keeps the process of an error that does not stop it', () => {
    const s = run([replayed({ running: true }), { type: 'api_error', error: 'rate_limit', message: 'Slow down' }, result('Slow down')]);
    expect(s.running).toBe(true);
    expect(s.exited).toBeNull();
  });
});

describe('wordings', () => {
  it('words known errors and passes the rest through', () => {
    expect(chatErrorMessage({ status: 409, code: 'session_running', message: 'x' }, en)).toContain('branch');
    expect(chatErrorMessage({ status: 500, code: 'control_failed', message: 'bad model' }, en)).toBe('Claude refused the change: bad model');
    expect(chatErrorMessage({ status: 400, code: 'attachment_invalid', message: 'x' }, en)).toBe("Couldn't send the attachments (x)");
    expect(chatErrorMessage({ status: 400, code: 'invalid_request', message: 'Unknown mode.' }, en)).toBe('Unknown mode.');
  });

  it('words a bot whose folder is gone, in both languages (docs/design.md §76), not with the server\'s message and its path', () => {
    const error = { status: 409, code: 'bot_folder_missing', message: "The bot's folder is missing: /x/y. Restore it, or delete the bot." };
    expect(chatErrorMessage(error, en)).toBe("The bot's folder is missing, so the chat cannot start. Put the folder back, or delete the bot.");
    expect(chatErrorMessage(error, ja)).toBe('botのフォルダが見つからないため、チャットを始められません。フォルダを元に戻すか、botを削除してください。');
    const failed = { status: 500, code: 'bot_folder_failed', message: 'permission denied' };
    expect(chatErrorMessage(failed, en)).toBe("The bot's folder could not be prepared, so the chat cannot start (permission denied).");
    expect(chatErrorMessage(failed, ja)).toBe('botのフォルダを用意できないため、チャットを始められません（permission denied）。');
    // A standalone chat's (docs/design.md §104).
    const chatMissing = { status: 409, code: 'chat_folder_missing', message: "The chat's folder is missing: /x/y. Restore it, or delete the chat." };
    expect(chatErrorMessage(chatMissing, en)).toBe("The chat's folder is missing, so the conversation cannot start. Delete the chat, or put the folder back.");
    const chatFailed = { status: 500, code: 'chat_folder_failed', message: 'permission denied' };
    expect(chatErrorMessage(chatFailed, en)).toBe("The chat's folder could not be prepared, so the conversation cannot start (permission denied).");
    expect(chatErrorMessage(chatFailed, ja)).toBe('チャットのフォルダを用意できないため、会話を始められません（permission denied）。');
  });

  it('words a rewind timeout by whether Rewind was pressed', () => {
    const e = { status: 500, code: 'rewind_timeout', message: 'slow' };
    expect(rewindErrorMessage(e, en)).toBe('Claude did not answer in time. Try again.');
    expect(rewindErrorMessage(e, en, true)).toBe("Claude didn't answer in time. If it restores the files later, you'll be told.");
    expect(rewindErrorMessage(e, ja, true)).toBe('Claudeが時間内に答えませんでした。後でファイルが戻ったときは知らせます');
  });

  it('words how the process ended', () => {
    expect(exitedMessage({ code: null, reason: 'stopped' }, en)).toContain('ended');
    expect(exitedMessage({ code: 127, reason: 'claude not found' }, en)).toBe('Claude exited: claude not found');
    expect(exitedMessage({ code: 1, reason: '' }, en)).toBe('Claude exited.');
    expect(exitedMessage({ code: null, reason: 'account_error' }, en)).toContain('claude auth login');
    expect(exitedMessage({ code: null, reason: 'account_error' }, ja)).toContain('続きから話せます');
  });
});

describe('the skill list of the completion (§73)', () => {
  const skill = { name: 'a', description: '', argument_hint: '', aliases: [] };
  const withList = () => run([replayed(), { type: 'commands', commands: [skill] }]);

  it('stays through a new conversation, a forgotten one and a pick', () => {
    for (const action of [{ type: 'newConversation' }, { type: 'forgotten' }, { type: 'select', target: { session_id: 'b', fork: false } }] as const) {
      expect(run([action], withList()).commands).toEqual({ status: 'ready', list: [skill] });
    }
  });
  it('keeps a list when a failure comes after it', () => {
    expect(run([{ type: 'commands', commands: null }], withList()).commands).toEqual({ status: 'ready', list: [skill] });
    expect(run([{ type: 'commands', commands: null }]).commands).toEqual({ status: 'failed' });
  });
  it('goes with the connection', () => {
    expect(run([{ type: 'open' }], withList()).commands).toEqual({ status: 'none' });
  });
  it('drops items without a name', () => {
    const s = run([{ type: 'commands', commands: [skill, null, { description: 'x' }] as never }]);
    expect(s.commands).toEqual({ status: 'ready', list: [skill] });
  });
  it('is asked for only from none or failed', () => {
    expect(run([{ type: 'commandsRequested' }]).commands.status).toBe('loading');
    expect(run([{ type: 'commandsRequested' }], withList()).commands.status).toBe('ready');
  });
});

describe('efforts', () => {
  const models: ModelEffort[] = [
    { value: 'opus', resolved_model: 'claude-opus-4-8', effort_levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'sonnet', resolved_model: 'claude-sonnet-5-5', effort_levels: ['low', 'medium', 'high', 'max'] },
    { value: 'haiku', resolved_model: 'claude-haiku-4-5', effort_levels: [] },
    { value: 'opus[1m]', resolved_model: 'claude-opus-4-8[1m]', effort_levels: ['medium', 'high'] },
  ];

  it('rounds to the highest level below, else the lowest', () => {
    expect(roundEffort('xhigh', ['low', 'medium', 'high', 'max'])).toBe('high');
    expect(roundEffort('medium', ['medium', 'high'])).toBe('medium');
    expect(roundEffort('low', ['medium', 'high'])).toBe('medium');
    expect(roundEffort('max', ['low', 'medium'])).toBe('medium');
    expect(roundEffort('high', [])).toBe('high');
  });

  it('finds the levels by the reported model (value, then resolved_model), else by the alias', () => {
    expect(effortLevelsOf(models, 'claude-sonnet-5-5', 'opus')).toEqual(['low', 'medium', 'high', 'max']);
    expect(effortLevelsOf(models, 'sonnet', 'opus')).toEqual(['low', 'medium', 'high', 'max']);
    expect(effortLevelsOf(models, null, 'sonnet')).toEqual(['low', 'medium', 'high', 'max']);
    expect(effortLevelsOf(models, 'claude-unknown-9', 'sonnet')).toEqual(['low', 'medium', 'high', 'max']);
  });

  it('ignores a trailing [...] on either side', () => {
    expect(effortLevelsOf(models, 'claude-sonnet-5-5[1m]', 'opus')).toEqual(['low', 'medium', 'high', 'max']);
    expect(effortLevelsOf(models, 'claude-haiku-4-5[1m]', 'opus')).toEqual([]);
    expect(effortLevelsOf(models, null, 'opus')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('gives all five without a list or for a model it does not list, and none for a model without effort', () => {
    expect(effortLevelsOf(null, 'claude-haiku-4-5', 'haiku')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(effortLevelsOf(models, null, 'fable')).toHaveLength(5);
    expect(effortLevelsOf(models, 'claude-haiku-4-5', 'opus')).toEqual([]);
    expect(effortLevelsOf(models, null, 'haiku')).toEqual([]);
  });

  it('matches a name exactly before ignoring a trailing [...], whatever the order of the list', () => {
    const list: ModelEffort[] = [
      { value: 'opus[1m]', resolved_model: 'claude-opus-4-8[1m]', effort_levels: ['medium', 'high'] },
      { value: 'opus', resolved_model: 'claude-opus-4-8', effort_levels: ['low', 'max'] },
    ];
    expect(effortLevelsOf(list, 'opus', 'sonnet')).toEqual(['low', 'max']);
    expect(effortLevelsOf(list, 'opus[1m]', 'sonnet')).toEqual(['medium', 'high']);
    expect(effortLevelsOf(list, 'claude-opus-4-8', 'sonnet')).toEqual(['low', 'max']);
    expect(effortLevelsOf(list, 'claude-opus-4-8[1m]', 'sonnet')).toEqual(['medium', 'high']);
    expect(effortLevelsOf(list, 'claude-opus-4-8[2m]', 'sonnet')).toEqual(['medium', 'high']);
  });

  it('does not keep the earlier conversation\'s effort through a select, a new conversation or a forgotten', () => {
    const running = run([{ type: 'started', resume: null }, { type: 'effort', effort: 'max' }]);
    expect(run([{ type: 'select', target: null }], running).effort).toBeNull();
    expect(run([{ type: 'newConversation' }], running).effort).toBeNull();
    expect(run([{ type: 'forgotten' }], running).effort).toBeNull();
  });

  it('shows what a start asked for (model and effort) from the moment it is sent', () => {
    const old = run([init, { type: 'effort', effort: 'max' }]);
    expect(old.model).toBe('claude-opus-4-8');
    const picked = run([{ type: 'select', target: { session_id: 's9', fork: false }, model: 'haiku', effort: 'low' }], old);
    expect(picked).toMatchObject({ model: 'haiku', effort: 'low' });
    const starting = run([{ type: 'starting', paired: true, resume: null, model: 'sonnet', effort: 'high' }], old);
    expect(starting).toMatchObject({ model: 'sonnet', effort: 'high' });
    expect(run([{ type: 'starting', paired: true, resume: null }], old).effort).toBeNull();
    // `started`, then the start's own `model` (the alias) replaces it, and `init` names it in full.
    const alias = run([started, { type: 'model', model: 'sonnet' }], starting);
    expect(alias.model).toBe('sonnet');
    expect(run([init], alias).model).toBe('claude-opus-4-8');
  });

  it('drops an `effort` while a stop is in flight, and takes one that follows a refused set_effort', () => {
    const s = run([{ type: 'newConversation' }, { type: 'effort', effort: 'max' }]);
    expect(s.effort).toBeNull();
    expect(run([{ type: 'setEffort', effort: 'xhigh' }, { type: 'error', status: 400, code: 'invalid_request', message: 'no' }, { type: 'effort', effort: 'medium' }]).effort).toBe('medium');
  });

  it('keeps what `effort` and `replayed` say, and leaves it when `replayed` has none', () => {
    expect(run([{ type: 'effort', effort: 'high' }]).effort).toBe('high');
    expect(run([{ type: 'effort', effort: 'high' }, replayed({ effort: 'max' })]).effort).toBe('max');
    expect(run([{ type: 'effort', effort: 'high' }, replayed()]).effort).toBe('high');
    expect(run([replayed()]).effort).toBeNull();
    expect(run([{ type: 'started', resume: null }, { type: 'effort', effort: 'low' }]).effort).toBe('low');
    expect(run([{ type: 'setEffort', effort: 'xhigh' }]).effort).toBe('xhigh');
  });

  it('keeps the list of models through a start, a stop, a new conversation and a reconnect, and takes it while they are in flight', () => {
    const list: ModelEffort[] = [{ value: 'haiku', resolved_model: '', effort_levels: [] }];
    let s = run([{ type: 'models', models: list }]);
    expect(s.models).toEqual(list);
    s = run([{ type: 'newConversation' }], s);
    expect(s.models).toEqual(list);
    s = run([{ type: 'select', target: null }], s);
    expect(s.models).toEqual(list);
    s = run([{ type: 'started', resume: null }], s);
    expect(s.models).toEqual(list);
    s = run([{ type: 'closed' }, { type: 'open' }], s);
    expect(s.models).toEqual(list);
    const other: ModelEffort[] = [{ value: 'opus', resolved_model: '', effort_levels: ['low'] }];
    expect(run([{ type: 'newConversation' }, { type: 'models', models: other }], s).models).toEqual(other);
    expect(run([{ type: 'select', target: null }, { type: 'models', models: other }], s).models).toEqual(other);
  });
});

describe("a user message's html (Issue #1433)", () => {
  const item = (s: ChatState) => s.items.find((i) => i.kind === 'user');
  it('is kept on the item, live and in a history', () => {
    const live = run([{ type: 'user', text: '**a**', html: '<p><strong>a</strong></p>' }]);
    expect(item(live)).toMatchObject({ text: '**a**', html: '<p><strong>a</strong></p>' });
    // The server's own shape: the HTML ends with a newline.
    const old = run([{ type: 'history', events: [{ type: 'user', text: 'earlier question', html: '<p>earlier question</p>\n' }] }]);
    expect(item(old)).toMatchObject({ text: 'earlier question', html: '<p>earlier question</p>\n' });
  });
});
