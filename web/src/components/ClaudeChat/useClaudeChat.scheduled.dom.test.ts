// @vitest-environment happy-dom
//
// A bot's chat during a scheduled run (docs/design.md §77): a message is held with the queue and goes through `start` (resuming) once the run
// has ended, the model / mode / effort changes are not sent to a server that refuses them, and a `scheduled_running` refusal puts what was
// sent back into the queue.

import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { forgetChatPrefs } from '../../lib/claudeChatPrefs';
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
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(event: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

let container: HTMLDivElement;
let root: Root;
const holder = {} as { api: ClaudeChatApi };

function Harness() {
  const current = useClaudeChat({ bot: 4 }, 'tok');
  useEffect(() => {
    holder.api = current;
  });
  return null;
}

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const types = (s: FakeSocket) => s.sent.map((m) => m.type);
const started = { type: 'scheduled_run', phase: 'started', schedule_id: 3, due: '2026-11-28 09:00', manual: false };
const ended = { type: 'scheduled_run', phase: 'ended', schedule_id: 3, due: '2026-11-28 09:00', manual: false, outcome: 'ok' };

async function connect(): Promise<FakeSocket> {
  await tick();
  const sock = FakeSocket.instances[FakeSocket.instances.length - 1];
  act(() => {
    sock.open();
    sock.say({ type: 'started', resume: null });
    sock.say({ type: 'init', session_id: 's1', model: 'claude-opus-4-8', permission_mode: 'default', cwd: '/b' });
    sock.say({ type: 'replayed', running: true, busy: false, session_id: 's1', model: 'opus', permission_mode: 'default', effort: 'medium' });
  });
  return sock;
}

beforeEach(() => {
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

describe('during a scheduled run', () => {
  it('holds a sent message in the queue, and starts the conversation with it, resuming, once the run ended', async () => {
    const sock = await connect();
    act(() => sock.say(started));
    act(() => sock.say({ type: 'user', text: '[serpiff scheduled run · 2026-11-28 09:00]\nCheck\n\n---\nnote' }));
    expect(holder.api.state.scheduledRun).not.toBeNull();
    let taken = false;
    act(() => {
      taken = holder.api.send('hello');
    });
    expect(taken).toBe(true);
    expect(types(sock)).toEqual([]);
    expect(holder.api.state.queued).toEqual([{ text: 'hello', attachments: [], forRun: true }]);
    act(() => sock.say(ended));
    expect(types(sock)).toEqual(['start', 'send']);
    expect(sock.sent[0]).toMatchObject({ type: 'start', model: 'opus', mode: 'default', effort: 'medium', resume: { session_id: 's1', fork: false } });
    expect(sock.sent[1]).toMatchObject({ type: 'send', text: 'hello' });
    expect(holder.api.state.queued).toEqual([]);
  });

  it('starts once for several held messages and sends the rest after it', async () => {
    const sock = await connect();
    act(() => sock.say(started));
    act(() => {
      holder.api.send('one');
      holder.api.send('two');
    });
    act(() => sock.say(ended));
    expect(types(sock)).toEqual(['start', 'send', 'send']);
    expect(sock.sent.filter((m) => m.type === 'send').map((m) => m.text)).toEqual(['one', 'two']);
  });

  it('holds a message for a run seen only through the replay of a reconnect', async () => {
    await connect();
    act(() => holder.api.reconnectQuietly());
    await tick();
    const sock = FakeSocket.instances[FakeSocket.instances.length - 1];
    act(() => {
      sock.open();
      sock.say({ type: 'started', resume: null });
      sock.say(started);
      sock.say({ type: 'replayed', running: true, busy: true, session_id: 's1', model: 'opus', permission_mode: 'default', effort: 'medium' });
    });
    expect(holder.api.state.scheduledRun).not.toBeNull();
    act(() => void holder.api.send('hello'));
    expect(types(sock)).toEqual([]);
    expect(holder.api.state.queued).toHaveLength(1);
    act(() => sock.say(ended));
    expect(types(sock)).toEqual(['start', 'send']);
  });

  it('sends no model, mode or effort change (the server refuses them), but keeps the choice for the next start', async () => {
    const sock = await connect();
    act(() => sock.say(started));
    act(() => {
      holder.api.changeModel('sonnet');
      holder.api.changeMode('plan');
      holder.api.changeEffort('high');
    });
    expect(types(sock)).toEqual([]);
    expect([holder.api.model, holder.api.mode, holder.api.effort]).toEqual(['sonnet', 'plan', 'high']);
    act(() => sock.say(ended));
    act(() => void holder.api.send('hi'));
    expect(sock.sent[0]).toMatchObject({ type: 'start', model: 'sonnet', mode: 'plan', effort: 'high' });
  });

  it('a quiet run ends with no process and its end kept as no_reply', async () => {
    const sock = await connect();
    act(() => sock.say(started));
    act(() => sock.say({ ...ended, outcome: 'no_reply' }));
    expect(holder.api.state.running).toBe(false);
    expect(holder.api.state.items[holder.api.state.items.length - 1]).toMatchObject({ kind: 'scheduled_end', outcome: 'no_reply' });
  });
});

describe('a scheduled_running refusal', () => {
  const refusal = { type: 'error', status: 409, code: 'scheduled_running', message: 'a scheduled run is going' };

  it('puts a refused send back into the queue and sends it after the run', async () => {
    const sock = await connect();
    act(() => void holder.api.send('hello'));
    expect(types(sock)).toEqual(['send']);
    // The run began on the server before the web knew.
    act(() => sock.say(started));
    act(() => sock.say(refusal));
    expect(holder.api.state.error).toBeNull();
    expect(holder.api.state.queued).toEqual([{ text: 'hello', attachments: [], forRun: true }]);
    expect(types(sock)).toEqual(['send']);
    act(() => sock.say(ended));
    expect(types(sock)).toEqual(['send', 'start', 'send']);
    expect(sock.sent[2]).toMatchObject({ type: 'send', text: 'hello' });
  });

  it('puts a refused start of a message back too (its paired send is refused as well)', async () => {
    const sock = await connect();
    act(() => sock.say({ type: 'exited', code: 0, reason: '' }));
    act(() => void holder.api.send('hello'));
    expect(types(sock)).toEqual(['start', 'send']);
    act(() => sock.say(started));
    act(() => sock.say(refusal));
    act(() => sock.say(refusal));
    expect(holder.api.state.error).toBeNull();
    expect(holder.api.state.queued).toEqual([{ text: 'hello', attachments: [], forRun: true }]);
    expect(holder.api.state.running).toBe(false);
    act(() => sock.say(ended));
    expect(types(sock)).toEqual(['start', 'send', 'start', 'send']);
  });
});
