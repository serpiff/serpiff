// @vitest-environment happy-dom
//
// `useClaudeChat` against a fake WebSocket (docs/design.md §47): events of a replaced socket are
// dropped, nothing is sent over a closed one, a refused start puts `running` back and
// reconnects, a refused model change is undone, and the old conversation's events are dropped
// until `started`.

import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { currentT } from '../../i18n';
import { chatErrorMessage } from '../../lib/claudeChat';
import { BOT_CHAT_MODE_KEY, CHAT_MODE_KEY, forgetChatPrefs } from '../../lib/claudeChatPrefs';
import type { ChatOwner } from '../../lib/claudeChatConnection';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import { RECONNECT_DELAYS_MS } from '../../lib/terminalConnection';
import { useAppStore } from '../../store';
import { type ClaudeChatApi, useClaudeChat } from './useClaudeChat';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  // -- the test's side --
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(event: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }
}

let container: HTMLDivElement;
let root: Root;
const holder = {} as { api: ClaudeChatApi };

let owner: ChatOwner = 1;

function Harness() {
  const current = useClaudeChat(owner, 'tok');
  useEffect(() => {
    holder.api = current;
  });
  return null;
}

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const last = () => FakeSocket.instances[FakeSocket.instances.length - 1];
const replayed = (over: Record<string, unknown> = {}) => ({
  type: 'replayed',
  running: false,
  busy: false,
  session_id: null,
  model: null,
  permission_mode: null,
  effort: null,
  ...over,
});
const types = (s: FakeSocket) => s.sent.map((m) => m.type);

async function connect(over: Record<string, unknown> = {}): Promise<FakeSocket> {
  await tick();
  const sock = last();
  act(() => {
    sock.open();
    sock.say(replayed(over));
  });
  return sock;
}

beforeEach(() => {
  owner = 1;
  localStorage.clear();
  forgetChatPrefs();
  FakeSocket.instances = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(Harness)));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useClaudeChat', () => {
  it('starts a conversation and sends the first message with it', async () => {
    const sock = await connect();
    let taken = false;
    act(() => {
      taken = holder.api.send('hello');
    });
    expect(taken).toBe(true);
    expect(types(sock)).toEqual(['start', 'send']);
    expect(sock.sent[0]).toMatchObject({ model: 'opus', mode: 'auto', effort: 'medium' });
  });

  describe('effort', () => {
    const models = [
      { value: 'opus', resolved_model: 'claude-opus-4-8', effort_levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'sonnet', resolved_model: 'claude-sonnet-5-5', effort_levels: ['low', 'medium', 'high', 'max'] },
      { value: 'haiku', resolved_model: 'claude-haiku-4-5', effort_levels: [] },
    ];

    it('starts with the saved effort, rounded to what the model offers; the saved one stays', async () => {
      const sock = await connect();
      act(() => sock.say({ type: 'models', models }));
      act(() => {
        holder.api.changeEffort('xhigh');
        holder.api.changeModel('sonnet');
      });
      act(() => void holder.api.send('hi'));
      expect(sock.sent.find((m) => m.type === 'start')).toMatchObject({ model: 'sonnet', effort: 'high' });
      expect(holder.api.effort).toBe('xhigh');
      expect(localStorage.getItem('serpiff-claude-chat-effort')).toBe('xhigh');
    });

    it('sends the saved effort as it is for a model without effort', async () => {
      const sock = await connect();
      act(() => sock.say({ type: 'models', models }));
      act(() => {
        holder.api.changeEffort('max');
        holder.api.changeModel('haiku');
      });
      act(() => void holder.api.send('hi'));
      expect(sock.sent.find((m) => m.type === 'start')).toMatchObject({ model: 'haiku', effort: 'max' });
    });

    it('puts the effort in a start that continues a conversation', async () => {
      const sock = await connect();
      act(() => holder.api.changeEffort('low'));
      act(() => holder.api.selectConversation({ session_id: 's1', fork: true }));
      expect(sock.sent.at(-1)).toMatchObject({ type: 'start', effort: 'low', resume: { session_id: 's1', fork: true } });
    });

    it('sends set_effort mid-way, shows the choice and takes the settled value', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'medium' });
      expect(holder.api.state.effort).toBe('medium');
      act(() => holder.api.changeEffort('high'));
      expect(sock.sent.at(-1)).toEqual({ type: 'set_effort', effort: 'high' });
      expect(holder.api.state.effort).toBe('high');
      act(() => sock.say({ type: 'effort', effort: 'medium' }));
      expect(holder.api.state.effort).toBe('medium');
    });

    it('sends nothing for set_effort without a process, only saves it', async () => {
      const sock = await connect();
      act(() => holder.api.changeEffort('low'));
      expect(sock.sent).toEqual([]);
      expect(holder.api.effort).toBe('low');
    });

    it('rounds the conversation\'s effort after set_model when the new model lacks it, without touching the saved one', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'xhigh' });
      act(() => sock.say({ type: 'models', models }));
      act(() => holder.api.changeEffort('xhigh'));
      sock.sent.length = 0;
      act(() => holder.api.changeModel('sonnet'));
      expect(sock.sent).toEqual([
        { type: 'set_model', model: 'sonnet' },
        { type: 'set_effort', effort: 'high' },
      ]);
      expect(holder.api.state.effort).toBe('high');
      expect(holder.api.effort).toBe('xhigh');
    });

    it('does not send set_effort when the new model keeps the effort or takes none', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'medium' });
      act(() => sock.say({ type: 'models', models }));
      sock.sent.length = 0;
      act(() => holder.api.changeModel('sonnet'));
      act(() => holder.api.changeModel('haiku'));
      expect(types(sock)).toEqual(['set_model', 'set_model']);
      expect(holder.api.state.effort).toBe('medium');
    });

    it('keeps the list of models across a stop and a new conversation, and rounds the next start by it', async () => {
      const sock = await connect();
      act(() => sock.say({ type: 'models', models }));
      act(() => holder.api.changeEffort('xhigh'));
      act(() => holder.api.changeModel('sonnet'));
      act(() => holder.api.stop());
      act(() => sock.say({ type: 'stopped' }));
      expect(holder.api.state.models).toEqual(models);
      act(() => void holder.api.send('again'));
      expect(sock.sent.find((m) => m.type === 'start')).toMatchObject({ model: 'sonnet', effort: 'high' });
    });

    it('starts a stopped conversation with an effort changed meanwhile, and shows it at once', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'medium' });
      act(() => sock.say({ type: 'exited', code: 1, reason: 'boom' }));
      expect(holder.api.state.effort).toBe('medium');
      act(() => holder.api.changeEffort('max'));
      act(() => void holder.api.send('hi'));
      expect(sock.sent.find((m) => m.type === 'start')).toMatchObject({ effort: 'max' });
      expect(holder.api.state.effort).toBe('max');
    });

    it('shows the model and effort a picked conversation starts with, not the earlier one\'s', async () => {
      const sock = await connect({ running: true, model: 'claude-haiku-4-5', permission_mode: 'default', effort: 'low' });
      act(() => sock.say({ type: 'exited', code: 1, reason: 'boom' }));
      act(() => holder.api.changeEffort('high'));
      act(() => holder.api.changeModel('opus'));
      expect(holder.api.state).toMatchObject({ model: 'claude-haiku-4-5', effort: 'low' });
      sock.sent.length = 0;
      act(() => holder.api.selectConversation({ session_id: 's1', fork: false }));
      expect(sock.sent[0]).toMatchObject({ type: 'start', model: 'opus', effort: 'high' });
      expect(holder.api.state).toMatchObject({ model: 'opus', effort: 'high' });
    });

    it('rounds by the new effort in a model change made right after a start', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'low' });
      act(() => sock.say({ type: 'models', models }));
      act(() => holder.api.changeEffort('xhigh'));
      act(() => holder.api.selectConversation({ session_id: 's1', fork: false }));
      sock.sent.length = 0;
      act(() => holder.api.changeModel('sonnet'));
      expect(sock.sent.at(-1)).toEqual({ type: 'set_effort', effort: 'high' });
    });

    it('goes through a model without effort and on to one that lacks the level', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'xhigh' });
      act(() => sock.say({ type: 'models', models }));
      sock.sent.length = 0;
      act(() => holder.api.changeModel('haiku'));
      expect(types(sock)).toEqual(['set_model']);
      expect(holder.api.state.effort).toBe('xhigh');
      act(() => holder.api.changeModel('sonnet'));
      expect(sock.sent.at(-1)).toEqual({ type: 'set_effort', effort: 'high' });
    });

    it('does not bring the level back when the model is changed twice in a row', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'xhigh' });
      act(() => sock.say({ type: 'models', models }));
      sock.sent.length = 0;
      act(() => holder.api.changeModel('sonnet'));
      act(() => holder.api.changeModel('opus'));
      expect(sock.sent).toEqual([
        { type: 'set_model', model: 'sonnet' },
        { type: 'set_effort', effort: 'high' },
        { type: 'set_model', model: 'opus' },
      ]);
      expect(holder.api.state.effort).toBe('high');
    });

    it('sends only set_model without a list of models', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'xhigh' });
      sock.sent.length = 0;
      act(() => holder.api.changeModel('haiku'));
      expect(types(sock)).toEqual(['set_model']);
    });

    it('does not send an effort over when the list arrives after the start', async () => {
      const sock = await connect({ running: true, model: 'claude-sonnet-5-5', permission_mode: 'default', effort: 'xhigh' });
      sock.sent.length = 0;
      act(() => sock.say({ type: 'models', models }));
      expect(sock.sent).toEqual([]);
      expect(holder.api.state.effort).toBe('xhigh');
    });

    it('takes the settled value after a refused set_effort', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'medium' });
      act(() => holder.api.changeEffort('high'));
      act(() => sock.say({ type: 'error', status: 500, code: 'control_failed', message: 'no' }));
      act(() => sock.say({ type: 'effort', effort: 'medium' }));
      expect(holder.api.state.effort).toBe('medium');
      expect(holder.api.state.error?.code).toBe('control_failed');
    });

    it('drops an effort that arrives while a stop is in flight', async () => {
      const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default', effort: 'medium' });
      act(() => holder.api.stop());
      act(() => sock.say({ type: 'effort', effort: 'max' }));
      expect(holder.api.state.effort).toBeNull();
    });
  });

  it('connects plainly at first and after a refused start, with open=1 for the click', async () => {
    const first = await connect();
    expect(first.url).not.toContain('open=1');
    act(() => first.drop(1011));
    act(() => holder.api.reconnect());
    await tick();
    expect(last().url).toContain('&open=1');
  });

  it('keeps the message when the connection is gone', async () => {
    const sock = await connect();
    act(() => sock.drop(1006));
    expect(holder.api.state.ready).toBe(false);
    let taken = true;
    act(() => {
      taken = holder.api.send('hello');
    });
    expect(taken).toBe(false);
    expect(sock.sent).toEqual([]);
  });

  it('shows a conversation started through the API as a new one, live and from a replay', async () => {
    const sock = await connect({ running: true, session_id: 'old' });
    act(() => {
      sock.say({ type: 'user', text: 'old question' });
      sock.say({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, cost_usd: 0.1, message: null });
    });
    expect(holder.api.state.items).toHaveLength(1);
    act(() => {
      sock.say({ type: 'started', resume: null });
      sock.say({ type: 'user', text: 'from the API' });
    });
    expect(holder.api.state.items).toMatchObject([{ kind: 'user', text: 'from the API' }]);
    expect(holder.api.state.lastResult).toBeNull();
    expect(holder.api.state.busy).toBe(true);
    // a later connection is told the same by the replay
    act(() => holder.api.reconnect());
    await tick();
    const again = last();
    act(() => {
      again.open();
      again.say({ type: 'started', resume: null });
      again.say({ type: 'user', text: 'from the API' });
      again.say(replayed({ running: true, busy: true }));
    });
    expect(holder.api.state.items).toMatchObject([{ kind: 'user', text: 'from the API' }]);
    expect(holder.api.state.busy).toBe(true);
  });

  it('a turn the parent begins after a result is busy until the next result', async () => {
    const sock = await connect({ running: true });
    const result = { type: 'result', subtype: 'success', is_error: false, duration_ms: 2, cost_usd: null, message: null };
    act(() => {
      sock.say({ type: 'user', text: 'go' });
      sock.say(result);
    });
    expect(holder.api.state.busy).toBe(false);
    act(() => sock.say({ type: 'assistant', message_id: 'm1', content: [{ type: 'text', markdown: 'done', html: '<p>done</p>' }] }));
    expect(holder.api.state.busy).toBe(true);
    act(() => sock.say(result));
    expect(holder.api.state.busy).toBe(false);
  });

  it('drops the events of a socket that was replaced', async () => {
    const old = await connect();
    act(() => holder.api.reconnect());
    await tick();
    const fresh = last();
    expect(fresh).not.toBe(old);
    act(() => {
      fresh.open();
      fresh.say(replayed());
      old.say({ type: 'user', text: 'stale' });
    });
    expect(holder.api.state.items).toEqual([]);
  });

  it('puts running back when the start is refused, and reconnects for the real state', async () => {
    const sock = await connect();
    act(() => {
      holder.api.send('hello');
    });
    expect(holder.api.state.running).toBe(true);
    act(() => {
      sock.say({ type: 'error', status: 409, code: 'session_running', message: 'busy' });
      sock.say({ type: 'error', status: 409, code: 'not_running', message: 'No conversation' });
    });
    expect(holder.api.state.running).toBe(false);
    expect(holder.api.state.error?.code).toBe('session_running');
    await tick();
    const fresh = last();
    expect(fresh).not.toBe(sock);
    // The replay of a conversation that is still running (what the refusal was about) opens with
    // its `started`, which must not wipe the reason the start was refused.
    act(() => {
      fresh.open();
      fresh.say({ type: 'started' });
      fresh.say({ type: 'init', session_id: 's1', model: 'claude-opus-4-8', permission_mode: 'default', cwd: '/w' });
      fresh.say({ type: 'exited', code: null, reason: 'stopped' });
      fresh.say(replayed());
    });
    expect(holder.api.state.error?.code).toBe('session_running');
    expect(holder.api.state.ready).toBe(true);
  });

  it('puts back the model the server settled on when claude refuses a change', async () => {
    const sock = await connect({ running: true, model: 'claude-opus-4-8', permission_mode: 'default' });
    act(() => holder.api.changeModel('sonnet'));
    expect(sock.sent.at(-1)).toMatchObject({ type: 'set_model', model: 'sonnet' });
    expect(holder.api.state.model).toBe('sonnet');
    act(() => sock.say({ type: 'error', status: 500, code: 'control_failed', message: 'no such model' }));
    expect(holder.api.state.error?.code).toBe('control_failed');
    act(() => sock.say({ type: 'model', model: 'claude-opus-4-8' }));
    expect(holder.api.state.model).toBe('claude-opus-4-8');
    expect(holder.api.state.error?.code).toBe('control_failed');
  });

  it('drops the old conversation\'s events until started', async () => {
    const sock = await connect({ running: true, session_id: 's1' });
    act(() => holder.api.selectConversation({ session_id: 'a', fork: false }));
    expect(types(sock)).toEqual(['start']);
    act(() => sock.say({ type: 'partial', text: 'old' }));
    expect(holder.api.state.partial).toBe('');
    act(() => {
      sock.say({ type: 'started' });
      sock.say({ type: 'partial', text: 'new' });
    });
    expect(holder.api.state.partial).toBe('new');
  });

  it('a new conversation with nothing running tells the server to forget the last one', async () => {
    const sock = await connect({ session_id: 's1' });
    act(() => holder.api.selectConversation(null));
    expect(types(sock)).toEqual(['stop']);
    expect(holder.api.state.sessionId).toBeNull();
  });

  it('a new conversation while a process runs stops it (no empty process) and hides the exited', async () => {
    const sock = await connect({ running: true, session_id: 's1' });
    act(() => holder.api.selectConversation(null));
    expect(types(sock)).toEqual(['stop']);
    expect(holder.api.state).toMatchObject({ sessionId: null, running: false, items: [] });
    act(() => sock.say({ type: 'exited', code: null, reason: 'stopped' }));
    expect(holder.api.state.exited).toBeNull();
  });

  it('ending the chat shows a new conversation at once, and the exited that follows says nothing', async () => {
    const sock = await connect({ running: true, session_id: 's1' });
    act(() => holder.api.stop());
    expect(types(sock)).toEqual(['stop']);
    expect(holder.api.state).toMatchObject({ sessionId: null, running: false, selection: null });
    act(() => sock.say({ type: 'exited', code: null, reason: 'stopped' }));
    expect(holder.api.state.exited).toBeNull();
    expect(holder.api.state.items).toEqual([]);
    // Once the stop is answered, the next message's conversation is drawn.
    act(() => sock.say({ type: 'stopped' }));
    act(() => {
      holder.api.send('next', []);
    });
    act(() => sock.say({ type: 'started', resume: null }));
    act(() => sock.say({ type: 'user', text: 'next', uuid: 'u1' }));
    expect(holder.api.state.items).toHaveLength(1);
    expect(holder.api.state.running).toBe(true);
  });

  it('does not answer a request over a closed connection', async () => {
    const sock = await connect({ running: true });
    act(() =>
      sock.say({ type: 'permission_request', request_id: 'r1', tool_name: 'Bash', tool_use_id: 't', description: '', input: {}, always_mode: null }),
    );
    act(() => sock.drop(1006));
    act(() => holder.api.answer('r1', true, false));
    expect(sock.sent).toEqual([]);
    expect(holder.api.state.items[0]).toMatchObject({ status: 'pending' });
  });

  describe('rewinding (docs/design.md §61)', () => {
    const files = (over: Record<string, unknown> = {}) => ({
      can_rewind: true,
      changed: ['a.txt', 'b.txt'],
      insertions: 1,
      deletions: 2,
      ...over,
    });

    async function withMessage() {
      const sock = await connect({ running: true, session_id: 's1' });
      act(() => sock.say({ type: 'user', text: 'change a.txt', uuid: 'u1' }));
      act(() => sock.say({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, cost_usd: null, message: null }));
      return sock;
    }

    it('keeps the uuid of a message, and none for one without', async () => {
      const sock = await connect({ running: true });
      act(() => {
        sock.say({ type: 'user', text: 'with', uuid: 'u1' });
        sock.say({ type: 'user', text: '/clear' });
      });
      expect(holder.api.state.items).toMatchObject([{ uuid: 'u1' }, { text: '/clear' }]);
      expect('uuid' in holder.api.state.items[1]).toBe(false);
    });

    it('opens the dialog, asks for the preview and keeps its answer', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      expect(sock.sent.at(-1)).toEqual({ type: 'rewind_preview', user_message_id: 'u1' });
      expect(holder.api.state.rewind).toMatchObject({ messageId: 'u1', text: 'change a.txt', preview: null });
      act(() => sock.say({ type: 'rewind_preview', user_message_id: 'u1', files: files() }));
      expect(holder.api.state.rewind?.preview?.changed).toEqual(['a.txt', 'b.txt']);
    });

    it('drops a preview for another message', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => sock.say({ type: 'rewind_preview', user_message_id: 'other', files: files() }));
      expect(holder.api.state.rewind?.preview).toBeNull();
    });

    it('sends what the choice stands for', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('code'));
      expect(sock.sent.at(-1)).toEqual({ type: 'rewind', user_message_id: 'u1', conversation: false, files: true });
      expect(holder.api.state.rewind?.busy).toBe(true);
    });

    it('puts the message in the box after a conversation rewind, whose rebuild comes first', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('both'));
      act(() => {
        sock.say({ type: 'started', resume: { session_id: 's1', fork: false } });
        sock.say({ type: 'history', events: [{ type: 'user', text: 'first', uuid: 'u0' }] });
        sock.say({ type: 'rewound', user_message_id: 'u1', text: 'change a.txt', files_changed: 2 });
      });
      expect(holder.api.state.rewind).toBeNull();
      expect(holder.api.state.items).toMatchObject([{ text: 'first', uuid: 'u0' }]);
      expect(holder.api.state.prefill).toEqual({ seq: 1, text: 'change a.txt' });
      expect(useAppStore.getState().toasts.at(-1)?.text).toBe('Rewound 2 files');
    });

    it('does not fill the box after a code-only rewind', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('code'));
      act(() => sock.say({ type: 'rewound', user_message_id: 'u1', files_changed: 1 }));
      expect(holder.api.state.rewind).toBeNull();
      expect(holder.api.state.prefill).toBeNull();
      expect(useAppStore.getState().toasts.at(-1)?.text).toBe('Rewound 1 file');
    });

    it('tells a late rewound by the toast, and closes the dialog that showed the timeout', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('code'));
      act(() => sock.say({ type: 'error', status: 500, code: 'rewind_timeout', message: 'slow' }));
      expect(holder.api.state.rewind?.error?.code).toBe('rewind_timeout');
      const before = useAppStore.getState().toasts.length;
      act(() => sock.say({ type: 'rewound', user_message_id: 'u1', files_changed: 2, late: true }));
      expect(useAppStore.getState().toasts.length).toBe(before + 1);
      expect(holder.api.state.rewind).toBeNull();
      expect(holder.api.state.error).toBeNull();
      expect(holder.api.state.prefill).toBeNull();
      expect(useAppStore.getState().toasts.at(-1)?.text).toBe('Rewound 2 files');
    });

    it('shows an error of the rewind in the dialog, and one outside it as before', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => sock.say({ type: 'rewind_preview', user_message_id: 'u1', files: files() }));
      act(() => holder.api.rewind('both'));
      act(() => sock.say({ type: 'error', status: 409, code: 'cannot_rewind_files', message: 'No file checkpoint found' }));
      expect(holder.api.state.rewind).toMatchObject({ busy: false, error: { code: 'cannot_rewind_files' } });
      expect(holder.api.state.error).toBeNull();
      act(() => holder.api.closeRewind());
      act(() => sock.say({ type: 'error', status: 500, code: 'other', message: 'boom' }));
      expect(holder.api.state.error?.code).toBe('other');
    });

    it('rewinding to the first message starts a new conversation', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('conversation'));
      act(() => {
        sock.say({ type: 'started', resume: null });
        sock.say({ type: 'rewound', user_message_id: 'u1', text: 'change a.txt', files_changed: 0 });
      });
      expect(holder.api.state.items).toEqual([]);
      expect(holder.api.state.selection).toBeNull();
      expect(holder.api.state.sessionId).toBeNull();
      expect(holder.api.state.prefill?.text).toBe('change a.txt');
      expect(useAppStore.getState().toasts.at(-1)?.text).toBe('Rewound');
    });

    it('says in the dialog that a conversation-only rewind could not start claude', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('conversation'));
      act(() => {
        sock.say({ type: 'started', resume: { session_id: 's1', fork: false } });
        sock.say({ type: 'history', events: [] });
        sock.say({ type: 'exited', code: null, reason: 'no claude' });
      });
      expect(holder.api.state.rewind).toMatchObject({ busy: false, error: { code: 'rewind_start_failed' } });
      expect(holder.api.state.error).toBeNull();
    });

    it('does not take the exit of a code-only rewind for a failed start', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('code'));
      act(() => sock.say({ type: 'exited', code: 1, reason: 'died' }));
      expect(holder.api.state.rewind?.busy).toBe(true);
      expect(holder.api.state.rewind?.error).toBeNull();
    });

    it('moves the failure to the strip when the code was rewound and the conversation did not start', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('both'));
      act(() => {
        sock.say({ type: 'started', resume: { session_id: 's1', fork: false } });
        sock.say({ type: 'error', status: 409, code: 'session_running', message: 'busy elsewhere' });
        sock.say({ type: 'rewound', user_message_id: 'u1', files_changed: 2 });
      });
      expect(holder.api.state.rewind).toBeNull();
      expect(holder.api.state.error?.code).toBe('session_running');
      expect(holder.api.state.prefill).toBeNull();
    });

    it('tells a failed start in the strip with the dictionary\'s words after the code was rewound', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('both'));
      act(() => {
        sock.say({ type: 'exited', code: null, reason: 'no claude' });
        sock.say({ type: 'rewound', user_message_id: 'u1', files_changed: 1 });
      });
      expect(holder.api.state.rewind).toBeNull();
      expect(holder.api.state.error?.code).toBe('rewind_start_failed');
      expect(chatErrorMessage(holder.api.state.error!, currentT())).toContain("Claude couldn't start.");
    });

    it('closes the dialog when the connection drops', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('both'));
      act(() => sock.drop(1006));
      expect(holder.api.state.rewind).toBeNull();
    });

    it('treats a failed preview like code that cannot be restored, unless nothing can be rewound', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => sock.say({ type: 'error', status: 500, code: 'rewind_timeout', message: 'slow' }));
      expect(holder.api.state.rewind?.preview).toMatchObject({ can_rewind: false, changed: [] });
      expect(holder.api.state.rewind?.previewError?.code).toBe('rewind_timeout');
      expect(holder.api.state.rewind?.error).toBeNull();
      expect(holder.api.state.error).toBeNull();
      act(() => holder.api.closeRewind());
      act(() => holder.api.openRewind('u1'));
      act(() => sock.say({ type: 'error', status: 409, code: 'session_running', message: 'elsewhere' }));
      expect(holder.api.state.rewind?.preview).toBeNull();
      expect(holder.api.state.rewind?.error?.code).toBe('session_running');
    });

    it('forgets an earlier error when a preview arrives', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => sock.say({ type: 'error', status: 409, code: 'not_running', message: 'x' }));
      expect(holder.api.state.rewind?.error).not.toBeNull();
      act(() => sock.say({ type: 'rewind_preview', user_message_id: 'u1', files: files() }));
      expect(holder.api.state.rewind?.error).toBeNull();
    });

    it('keeps counting the text to put back across a new conversation', async () => {
      const sock = await withMessage();
      act(() => holder.api.openRewind('u1'));
      act(() => holder.api.rewind('conversation'));
      act(() => sock.say({ type: 'rewound', user_message_id: 'u1', text: 'one', files_changed: 0 }));
      expect(holder.api.state.prefill).toEqual({ seq: 1, text: 'one' });
      act(() => holder.api.selectConversation(null));
      expect(holder.api.state.prefill).toEqual({ seq: 1, text: 'one' });
      act(() => sock.say({ type: 'stopped' }));
      act(() => sock.say({ type: 'started', resume: null }));
      act(() => sock.say({ type: 'user', text: 'again', uuid: 'u9' }));
      act(() => holder.api.openRewind('u9'));
      act(() => sock.say({ type: 'rewound', user_message_id: 'u9', text: 'again', files_changed: 0 }));
      expect(holder.api.state.prefill).toEqual({ seq: 2, text: 'again' });
    });
  });

  describe('attachments (docs/design.md §63)', () => {
    const pic = { name: 'a.png', kind: 'image', size: 3, media_type: 'image/png', data: 'AAAA', thumbnail: 'data:image/jpeg;base64,xx' } as const;
    const doc = { name: 'n.txt', kind: 'text', size: 1, media_type: 'text/plain', data: 'eA==', thumbnail: null } as const;
    const wire = [
      { name: 'a.png', media_type: 'image/png', data: 'AAAA', thumbnail: 'data:image/jpeg;base64,xx' },
      { name: 'n.txt', media_type: 'text/plain', data: 'eA==' },
    ];

    it('puts the files on the send, after a start for a stopped conversation too, and sends files alone', async () => {
      const sock = await connect();
      act(() => {
        holder.api.send('look', [pic, doc]);
      });
      expect(sock.sent[1]).toEqual({ type: 'send', text: 'look', attachments: wire });
      expect(holder.api.send('', [])).toBe(false);
      sock.say({ type: 'started', resume: null });
      sock.say({ type: 'init', session_id: 's', model: 'm', permission_mode: 'default', cwd: '/w' });
      let taken = false;
      act(() => {
        taken = holder.api.send('', [doc]);
      });
      expect(taken).toBe(true);
      expect(sock.sent[2]).toEqual({ type: 'send', text: '', attachments: [wire[1]] });
    });

    it('sends no attachments key without files', async () => {
      const sock = await connect({ running: true });
      act(() => {
        holder.api.send('plain');
      });
      expect(sock.sent[0]).toEqual({ type: 'send', text: 'plain' });
    });

    it('holds a message with files while a request waits and sends it whole after the answer', async () => {
      const sock = await connect({ running: true });
      act(() =>
        sock.say({ type: 'permission_request', request_id: 'r1', tool_name: 'Bash', tool_use_id: 't', description: '', input: {}, always_mode: null }),
      );
      act(() => {
        holder.api.send('later', [pic, doc]);
      });
      expect(sock.sent).toEqual([]);
      expect(holder.api.state.queued).toHaveLength(1);
      act(() => holder.api.answer('r1', true, false));
      expect(sock.sent.map((m) => m.type)).toEqual(['permission', 'send']);
      expect(sock.sent[1]).toEqual({ type: 'send', text: 'later', attachments: wire });
      expect(holder.api.state.queued).toEqual([]);
    });

    it('a user event with files becomes a bubble with them', async () => {
      const sock = await connect({ running: true });
      act(() => sock.say({ type: 'user', text: 'x', attachments: [{ name: 'a.png', kind: 'image', size: 3, thumbnail: null }] }));
      expect(holder.api.state.items[0]).toMatchObject({ kind: 'user', attachments: [{ name: 'a.png' }] });
    });
  });

  describe('skill completion list (§73)', () => {
    const skill = { name: 'code-review', description: 'Review (user)', argument_hint: '', aliases: ['review'] };

    it('asks once per connection and keeps the list', async () => {
      const sock = await connect();
      act(() => holder.api.listCommands());
      act(() => holder.api.listCommands());
      expect(types(sock).filter((t) => t === 'list_commands')).toHaveLength(1);
      expect(holder.api.state.commands).toEqual({ status: 'loading' });
      act(() => sock.say({ type: 'commands', commands: [skill] }));
      expect(holder.api.state.commands).toEqual({ status: 'ready', list: [skill] });
      act(() => holder.api.listCommands());
      expect(types(sock).filter((t) => t === 'list_commands')).toHaveLength(1);
    });

    it('takes a list nobody asked for, replacing the one it had', async () => {
      const sock = await connect();
      act(() => sock.say({ type: 'commands', commands: [skill] }));
      act(() => sock.say({ type: 'commands', commands: [{ ...skill, name: 'other' }] }));
      expect(holder.api.state.commands).toMatchObject({ status: 'ready', list: [{ name: 'other' }] });
    });

    it('keeps its list when a failure comes after it', async () => {
      const sock = await connect();
      act(() => sock.say({ type: 'commands', commands: [skill] }));
      act(() => sock.say({ type: 'commands', commands: null }));
      expect(holder.api.state.commands).toEqual({ status: 'ready', list: [skill] });
    });

    it('asks again after a failure (only when told to)', async () => {
      const sock = await connect();
      act(() => holder.api.listCommands());
      act(() => sock.say({ type: 'commands', commands: null }));
      expect(holder.api.state.commands).toEqual({ status: 'failed' });
      act(() => holder.api.listCommands());
      expect(types(sock).filter((t) => t === 'list_commands')).toHaveLength(1);
      act(() => holder.api.listCommands(true));
      expect(types(sock).filter((t) => t === 'list_commands')).toHaveLength(2);
      expect(holder.api.state.commands).toEqual({ status: 'loading' });
    });

    it('starts from nothing on a new connection, even from loading', async () => {
      const sock = await connect();
      act(() => holder.api.listCommands());
      act(() => sock.drop());
      expect(holder.api.state.commands).toEqual({ status: 'none' });
      act(() => holder.api.reconnectQuietly());
      const next = last();
      act(() => {
        next.open();
        next.say(replayed());
      });
      act(() => holder.api.listCommands());
      expect(types(next)).toContain('list_commands');
    });

    it('sends nothing over a connection that is not open', async () => {
      await tick();
      act(() => holder.api.listCommands());
      expect(holder.api.state.commands).toEqual({ status: 'none' });
    });

    it('is not held back by a stop in flight', async () => {
      const sock = await connect();
      act(() => holder.api.listCommands());
      act(() => holder.api.stop());
      act(() => sock.say({ type: 'commands', commands: [skill] }));
      expect(holder.api.state.commands.status).toBe('ready');
    });
  });
});

// docs/design.md §76: a bot's chat is the session's on the bot's own route, with its own model and mode choices.
describe('useClaudeChat for a bot', () => {
  beforeEach(() => {
    act(() => root.unmount());
    owner = { bot: 4 };
    FakeSocket.instances = [];
    root = createRoot(container);
    act(() => root.render(createElement(Harness)));
  });

  it('connects to /api/bots/{id}/claude', async () => {
    await tick();
    expect(FakeSocket.instances).toHaveLength(1);
    expect(last().url).toBe(`ws://${location.host}/api/bots/4/claude?token=tok`);
  });

  it('starts in Opus and Default, and what it chooses is kept apart from the sessions\' choices', async () => {
    const sock = await connect();
    expect([holder.api.model, holder.api.mode]).toEqual(['opus', 'manual']);
    act(() => {
      holder.api.send('hi');
    });
    expect(sock.sent[0]).toMatchObject({ type: 'start', model: 'opus', mode: 'default', effort: 'medium' });
    act(() => holder.api.changeMode('plan'));
    expect(localStorage.getItem(BOT_CHAT_MODE_KEY)).toBe('plan');
    expect(localStorage.getItem(CHAT_MODE_KEY)).toBeNull();
    act(() => holder.api.changeEffort('high'));
    expect(localStorage.getItem('serpiff-claude-bot-effort')).toBe('high');
    expect(localStorage.getItem('serpiff-claude-chat-effort')).toBeNull();
  });

  it('does not take the sessions\' choices', async () => {
    localStorage.setItem(CHAT_MODE_KEY, 'bypass');
    localStorage.setItem('serpiff-claude-chat-effort', 'max');
    forgetChatPrefs();
    await connect();
    expect(holder.api.mode).toBe('manual');
    expect(holder.api.effort).toBe('medium');
  });

  // The conversation was ended elsewhere (the row's New chat, a REST call): the next message starts a new one, not a resume of the old.
  it('starts a new conversation, with no resume, after the server said forgotten', async () => {
    const sock = await connect({ running: true, session_id: 'old-claude-session' });
    act(() => sock.say({ type: 'forgotten' }));
    act(() => {
      holder.api.send('again');
    });
    const start = sock.sent.find((m) => m.type === 'start')!;
    expect(start).toMatchObject({ type: 'start', model: 'opus', mode: 'default' });
    expect(start).not.toHaveProperty('resume');
  });
});

// docs/design.md §98 「接続の取り合い」: from outside, a page in the background does not take the chat back by itself.
describe('useClaudeChat reconnecting from outside', () => {
  let hidden = false;
  let undo: () => void;
  const setHidden = (value: boolean) => {
    hidden = value;
    if (!value) act(() => void document.dispatchEvent(new Event('visibilitychange')));
  };
  beforeEach(() => {
    hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    undo?.();
    delete (document as unknown as Record<string, unknown>).hidden;
  });
  // The component of the outer `beforeEach` is mounted before the override: mount again under it.
  function remount(remote = true) {
    act(() => root.unmount());
    undo = overrideRemoteModeForStory(remote);
    root = createRoot(container);
    act(() => root.render(createElement(Harness)));
  }
  async function connectNow(): Promise<FakeSocket> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5);
    });
    const sock = last();
    act(() => {
      sock.open();
      sock.say(replayed());
    });
    return sock;
  }

  it('retries a drop at once while the page is in front', async () => {
    remount();
    const sock = await connectNow();
    act(() => sock.drop(1006));
    const before = FakeSocket.instances.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0] + 5);
    });
    expect(FakeSocket.instances.length).toBe(before + 1);
  });

  it('waits while the page is hidden, and connects once when it comes to the front', async () => {
    remount();
    const sock = await connectNow();
    setHidden(true);
    act(() => sock.drop(1006));
    const before = FakeSocket.instances.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1] * 2);
    });
    expect(FakeSocket.instances.length).toBe(before);
    setHidden(false);
    expect(FakeSocket.instances.length).toBe(before + 1);
    // Another visibility change with nothing parked connects nothing more.
    setHidden(false);
    expect(FakeSocket.instances.length).toBe(before + 1);
  });

  it('holds a retry that was already waiting when the page went to the background', async () => {
    remount();
    const sock = await connectNow();
    act(() => sock.drop(1006));
    const before = FakeSocket.instances.length;
    setHidden(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0] + 5);
    });
    expect(FakeSocket.instances.length).toBe(before);
    setHidden(false);
    expect(FakeSocket.instances.length).toBe(before + 1);
  });

  it('does not retry a close 1008 (remote access ended), in front or not', async () => {
    remount();
    const sock = await connectNow();
    const before = FakeSocket.instances.length;
    act(() => sock.drop(1008));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1] * 2);
    });
    expect(FakeSocket.instances.length).toBe(before);
  });

  it('does not connect when the page comes to the front after the chat was gone while parked', async () => {
    remount();
    const sock = await connectNow();
    setHidden(true);
    act(() => sock.drop(1006));
    const before = FakeSocket.instances.length;
    act(() => root.unmount());
    setHidden(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1] * 2);
    });
    expect(FakeSocket.instances.length).toBe(before);
    // The outer `afterEach` unmounts again.
    root = createRoot(container);
  });

  it('does not reconnect after a close 1008 received while the page is hidden', async () => {
    remount();
    const sock = await connectNow();
    setHidden(true);
    const before = FakeSocket.instances.length;
    act(() => sock.drop(1008));
    setHidden(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1] * 2);
    });
    expect(FakeSocket.instances.length).toBe(before);
  });

  it('keeps retrying in the background on the Mac\'s own page', async () => {
    remount(false);
    const sock = await connectNow();
    setHidden(true);
    act(() => sock.drop(1006));
    const before = FakeSocket.instances.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0] + 5);
    });
    expect(FakeSocket.instances.length).toBe(before + 1);
  });
});
