// @vitest-environment happy-dom
//
// Following sub-agents in the chat (docs/design.md §71), through the real hook and view: an `Agent`
// row shows the status and opens the sub-agent's view (and asks `agent_history`), the view has no
// box and no rewind button, a waiting permission shows a band, the background strip, nested rows,
// and the view goes away with the conversation.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetDrafts } from '../../lib/chatDrafts';
import { forgetChatPrefs } from '../../lib/claudeChatPrefs';
import { ClaudeChatView } from './ClaudeChatView';
import { useClaudeChat } from './useClaudeChat';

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
    act(() => this.onmessage?.({ data: JSON.stringify(event) }));
  }
}

function Harness() {
  const chat = useClaudeChat(1, 'tok');
  return createElement(ClaudeChatView, {
    state: chat.state,
    notice: null,
    model: chat.model,
    effort: chat.effort,
    mode: chat.mode,
    sessions: [],
    onSend: chat.send,
    onAnswer: chat.answer,
    onInterrupt: chat.interrupt,
    onEnd: chat.stop,
    onSelectConversation: chat.selectConversation,
    onModel: chat.changeModel,
    onEffort: chat.changeEffort,
    onMode: chat.changeMode,
    onDismissError: chat.dismissError,
    onReconnect: chat.reconnect,
    onRewindOpen: chat.openRewind,
    onRewindCancel: chat.closeRewind,
    onRewind: chat.rewind,
    onOpenAgent: chat.openAgent,
    onViewAgents: chat.viewAgents,
    onAgentInlineShown: chat.agentInlineShown,
  });
}

let container: HTMLDivElement;
let root: Root;
let sock: FakeSocket;
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(5); });

const text = (sel: string) => container.querySelector(sel)?.textContent ?? null;
const agentRow = (id: string) => container.querySelector<HTMLButtonElement>(`[data-agent-open="${id}"]`);
const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const sent = () => sock.sent.filter((m) => m.type === 'agent_history');

const parentUser = { type: 'user', text: 'run agents', uuid: 'pu1' };
const agentCall = (id: string, name = 'Agent') => ({ type: 'assistant', message_id: `m${id}`, content: [{ type: 'tool_use', id, name, input: { description: `desc ${id}`, prompt: 'p' } }] });
const task = (over: Record<string, unknown>) => ({ type: 'task', agent_id: 'a1', status: 'running', ...over });
const childSay = (uuid: string, t: string, agent = 'a1') => ({ type: 'assistant', message_id: `c${uuid}`, content: [{ type: 'text', markdown: t, html: `<p>${t}</p>` }], agent_id: agent, uuid });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  forgetChatPrefs();
  resetDrafts();
  FakeSocket.instances = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(Harness)));
  await tick();
  sock = FakeSocket.instances[FakeSocket.instances.length - 1];
  act(() => sock.open());
  sock.say({ type: 'replayed', running: true, busy: true, session_id: 's1', model: null, permission_mode: null });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('the Agent row', () => {
  it('shows the status of the sub-agent on the row, moving the clock while it runs', () => {
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    expect(text('[data-agent-status]')).toBeNull();
    sock.say(task({ tool_use_id: 'tu1', description: 'read a', tool_uses: 1, duration_ms: 2000, activity: 'Reading a.txt' }));
    expect(text('[data-agent-status]')).toBe('Running · 1 tool call · 0:02 · Reading a.txt');
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(text('[data-agent-status]')).toBe('Running · 1 tool call · 0:05 · Reading a.txt');
    sock.say(task({ status: 'completed', duration_ms: 4200 }));
    expect(text('[data-agent-status]')).toBe('Done · 1 tool call · 4.2s');
  });

  it('leaves the child messages out of the parent timeline', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1' }));
    sock.say(childSay('u1', 'child secret'));
    expect(container.textContent).not.toContain('child secret');
  });

  it('opens the sub-agent view on a press and asks agent_history with the agent_id', () => {
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', description: 'read a', subagent_type: 'general-purpose' }));
    sock.say(childSay('u1', 'live line'));
    expect(container.querySelector('button[aria-label="Rewind to here"]')).not.toBeNull();
    click(agentRow('tu1'));
    expect(sent()).toEqual([{ type: 'agent_history', agent_id: 'a1' }]);
    expect(container.querySelector('[data-agent-header]')).not.toBeNull();
    expect(text('[data-agent-header]')).toContain('read a');
    expect(text('[data-agent-header]')).toContain('general-purpose');
    expect(container.textContent).toContain('live line');
    // The parent's rows are not drawn.
    expect(container.textContent).not.toContain('run agents');
    // No box, no rewind button.
    expect(container.querySelector<HTMLElement>('[data-chat-composer-slot]')?.style.display).toBe('none');
    expect(container.querySelector('button[aria-label="Rewind to here"]')).toBeNull();
    sock.say({
      type: 'agent_history',
      agent_id: 'a1',
      tool_use_id: 'tu1',
      events: [{ type: 'agent_prompt', agent_id: 'a1', uuid: 'u0', text: 'the instruction' }, childSay('u1', 'live line')],
    });
    expect(container.textContent).toContain('the instruction');
    expect(container.textContent?.match(/live line/g)).toHaveLength(1);
    // Not asked a second time while it is loaded.
    click(container.querySelector('[data-agent-parent]'));
    click(agentRow('tu1'));
    expect(sent()).toHaveLength(1);
  });

  it('goes back to the parent with the back button', () => {
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1' }));
    click(agentRow('tu1'));
    click(container.querySelector('[data-agent-parent]'));
    expect(container.querySelector('[data-agent-header]')).toBeNull();
    expect(container.textContent).toContain('run agents');
    expect(container.querySelector<HTMLElement>('[data-chat-composer-slot]')?.style.display).toBe('contents');
  });

  it('asks with the tool_use_id when no task came, and shows the view from the answer (old name Task too)', () => {
    sock.say(agentCall('tu7', 'Task'));
    click(agentRow('tu7'));
    expect(sent()).toEqual([{ type: 'agent_history', tool_use_id: 'tu7' }]);
    expect(container.querySelector('[data-agent-header]')).toBeNull();
    sock.say({ type: 'agent_history', agent_id: 'a7', tool_use_id: 'tu7', description: 'old one', events: [childSay('u1', 'from file', 'a7')] });
    expect(text('[data-agent-header]')).toContain('old one');
    expect(container.textContent).toContain('from file');
  });

  it('opens the row in place when there is no sub-agent to show (no task, unavailable)', () => {
    sock.say(agentCall('tu7'));
    click(agentRow('tu7'));
    sock.say({ type: 'agent_history_unavailable', tool_use_id: 'tu7' });
    expect(container.querySelector('[data-agent-header]')).toBeNull();
    // The row opened with its input, and is an ordinary row now.
    expect(container.textContent).toContain('Input');
    expect(container.querySelector('[data-agent-open]')).toBeNull();
    expect(sent()).toHaveLength(1);
  });

  it('keeps the view of a sub-agent a task announced when the history is unavailable, and asks again later', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', description: 'fresh' }));
    click(agentRow('tu1'));
    sock.say({ type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' });
    expect(container.querySelector('[data-agent-header]')).not.toBeNull();
    expect(container.textContent).toContain('no record of this conversation');
    sock.say(childSay('u1', 'streamed'));
    expect(container.textContent).toContain('streamed');
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(sent()).toHaveLength(2);
    sock.say({ type: 'agent_history', agent_id: 'a1', tool_use_id: 'tu1', events: [childSay('u1', 'streamed')] });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(sent()).toHaveLength(2);
  });
});

describe('inside the view', () => {
  function openFirst() {
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', description: 'read a' }));
    click(agentRow('tu1'));
  }

  it('shows the parent in the strip while a sub-agent is shown: its state, and a press goes back', () => {
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', description: 'read a' }));
    sock.say({ type: 'result', subtype: 'success', is_error: false, duration_ms: null, cost_usd: null, message: null });
    // Not in the parent's view without a background sub-agent.
    expect(container.querySelector('[data-agent-background]')).toBeNull();
    click(agentRow('tu1'));
    const parent = () => container.querySelector('[data-agent-parent]');
    // The same row as a sub-agent's (dot, name, state), and no back button in the header.
    expect(parent()?.textContent).toBe('ParentWaiting');
    expect(parent()?.querySelector('[data-mark="none"]')).not.toBeNull();
    expect(container.querySelector('[data-agent-header] button')).toBeNull();
    expect(text('[data-agent-header] nav')).toBe('read a');
    expect(document.activeElement).toBe(parent());
    // Answering: the pulsing dot.
    sock.say({ type: 'partial', text: 'x' });
    expect(parent()?.textContent).toBe('ParentAnswering');
    expect(parent()?.querySelector('[data-mark="busy"]')).not.toBeNull();
    const live = () => container.querySelector('[data-agent-background] [aria-live="polite"]');
    expect(live()?.textContent).toBe('');
    // Waiting for a permission answer: the warning dot, and the live region says it.
    sock.say({ type: 'permission_request', request_id: 'r1', tool_name: 'Bash', tool_use_id: 'x', description: 'ls', input: {}, always_mode: null });
    expect(parent()?.querySelector('[data-mark="permission"]')).not.toBeNull();
    expect(parent()?.textContent).toBe('ParentA permission request is waiting');
    expect(live()?.textContent).toBe('A permission request is waiting');
    // The dots of the parent are decoration: the words say the same.
    expect(parent()?.querySelector('[data-mark]')?.getAttribute('aria-hidden')).toBe('true');
    click(parent());
    expect(container.querySelector('[data-agent-header]')).toBeNull();
    expect(container.querySelector('[data-agent-background]')).toBeNull();
  });

  it('lists the other background sub-agents with a pulsing dot, not the one shown, and goes back from a nested view to the top', () => {
    openFirst();
    sock.say(task({ background: true, status: 'running' }));
    sock.say(task({ agent_id: 'a3', tool_use_id: 'tu3', description: 'read z', background: true, status: 'running' }));
    expect(container.querySelector('[data-agent-background-item="a1"]')).toBeNull();
    const other = container.querySelector('[data-agent-background-item="a3"]');
    expect(other?.querySelector('[data-mark="busy"]')).not.toBeNull();
    // One row each, the parent first; no label and no separator.
    const rows = Array.from(container.querySelectorAll('[data-agent-background] > button')).map((b) => b.textContent);
    expect(rows).toEqual(['ParentAnswering', 'read z0:00']);
    expect(text('[data-agent-background]')).not.toContain('Background');
    sock.say({ ...agentCall('tu2'), agent_id: 'a1', uuid: 'n1' });
    sock.say(task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'inner' }));
    click(agentRow('tu2'));
    click(container.querySelector('[data-agent-parent]'));
    expect(container.querySelector('[data-agent-header]')).toBeNull();
    // Back on the parent's view: the one that runs in the background is listed again.
    expect(container.querySelector('[data-agent-background-item="a1"]')).not.toBeNull();
    expect(container.querySelector('[data-agent-parent]')).toBeNull();
  });

  it('opens a nested Agent row, with the path in the header', () => {
    openFirst();
    sock.say({ ...agentCall('tu2'), agent_id: 'a1', uuid: 'n1' });
    sock.say(task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'inner' }));
    click(agentRow('tu2'));
    const header = text('[data-agent-header]') ?? '';
    expect(header).toContain('read a');
    expect(header).toContain('inner');
    expect(sent().map((m) => m.agent_id)).toEqual(['a1', 'a2']);
    // The path goes back one step.
    click(Array.from(container.querySelectorAll('[data-agent-header] button')).find((b) => b.textContent === 'read a') ?? null);
    expect(text('[data-agent-header] [aria-current]')).toBe('read a');
  });

  it('drops the sub-agent state and the view when the conversation is replaced', () => {
    openFirst();
    sock.say({ type: 'started', resume: null });
    expect(container.querySelector('[data-agent-header]')).toBeNull();
    expect(container.querySelector('[data-agent-status]')).toBeNull();
  });

  it('stops showing a sub-agent as running when the process exits', () => {
    openFirst();
    expect(text('[data-agent-header] [data-agent-status]')).toContain('Running');
    sock.say({ type: 'exited', code: 0, reason: '' });
    expect(text('[data-agent-header] [data-agent-status]')).toContain('Stopped');
  });
});

describe('the background strip', () => {
  it('lists the sub-agents running in the background above the box, and opens one on a press', () => {
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', description: 'read b', background: true, duration_ms: 2000, activity: 'Reading b.txt' }));
    expect(text('[data-agent-background]')).toBe('read b0:02 · Reading b.txt');
    expect(container.querySelector('[data-agent-background-item]')?.getAttribute('title')).toBe('read b');
    click(container.querySelector('[data-agent-background-item]'));
    expect(sent()).toEqual([{ type: 'agent_history', agent_id: 'a1' }]);
    expect(container.querySelector('[data-agent-header]')).not.toBeNull();
    // Shown, it is not in the strip; only the parent is.
    expect(container.querySelector('[data-agent-background-item]')).toBeNull();
    expect(container.querySelector('[data-agent-parent]')).not.toBeNull();
    click(container.querySelector('[data-agent-parent]'));
    sock.say(task({ status: 'completed' }));
    expect(container.querySelector('[data-agent-background]')).toBeNull();
  });

  it('is not shown for a foreground sub-agent, and goes when the process exits', () => {
    sock.say(task({ tool_use_id: 'tu1', background: false }));
    expect(container.querySelector('[data-agent-background]')).toBeNull();
    sock.say(task({ agent_id: 'a2', tool_use_id: 'tu2', background: true }));
    expect(container.querySelector('[data-agent-background]')).not.toBeNull();
    sock.say({ type: 'exited', code: 0, reason: '' });
    expect(container.querySelector('[data-agent-background]')).toBeNull();
  });
});

describe('more of the view', () => {
  const openFirst = () => {
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', description: 'read a' }));
    click(agentRow('tu1'));
  };

  it('opens the one pressed of several background sub-agents', () => {
    sock.say(task({ tool_use_id: 'tu1', description: 'read b', background: true }));
    sock.say(task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'read c', background: true }));
    expect(container.querySelectorAll('[data-agent-background-item]')).toHaveLength(2);
    click(container.querySelector('[data-agent-background-item="a2"]'));
    expect(sent()).toEqual([{ type: 'agent_history', agent_id: 'a2' }]);
    expect(text('[data-agent-header]')).toContain('read c');
  });

  it('moves the focus to the back button, and back to the row that was pressed', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1' }));
    click(agentRow('tu1'));
    expect(document.activeElement).toBe(container.querySelector('[data-agent-parent]'));
    click(container.querySelector('[data-agent-parent]'));
    expect(document.activeElement).toBe(agentRow('tu1'));
  });

  it('labels the row that opens a sub-agent and marks it busy while the answer is awaited', () => {
    sock.say(agentCall('tu7'));
    expect(agentRow('tu7')?.getAttribute('aria-label')).toBe('Open the sub-agent: desc tu7');
    expect(agentRow('tu7')?.getAttribute('aria-busy')).toBe('false');
    click(agentRow('tu7'));
    expect(agentRow('tu7')?.getAttribute('aria-busy')).toBe('true');
  });

  it('goes back above a finished sub-agent that has no record, and opens its row in place', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', status: 'completed', duration_ms: 1000 }));
    click(agentRow('tu1'));
    sock.say({ type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' });
    expect(container.querySelector('[data-agent-header]')).toBeNull();
    expect(container.textContent).toContain('Input');
    expect(container.textContent).not.toContain('What comes next');
  });

  it('asks for the conversation of a running sub-agent without a record at most 4 times in all', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1' }));
    click(agentRow('tu1'));
    for (let i = 0; i < 8; i++) {
      sock.say({ type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' });
      act(() => {
        vi.advanceTimersByTime(1600);
      });
    }
    expect(sent()).toHaveLength(4);
    expect(container.querySelector('[data-agent-header]')).not.toBeNull();
  });

  it('stays in the view over a reconnect and asks for the conversation again after the replay', async () => {
    openFirst();
    sock.say({ type: 'agent_history', agent_id: 'a1', tool_use_id: 'tu1', events: [childSay('u1', 'kept words')] });
    act(() => {
      sock.readyState = 3;
      sock.onclose?.({ code: 1006, reason: '' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    const next = FakeSocket.instances[FakeSocket.instances.length - 1];
    expect(next).not.toBe(sock);
    act(() => next.open());
    expect(container.querySelector('[data-agent-header]')).not.toBeNull();
    next.say({ type: 'started', resume: null });
    next.say(task({ tool_use_id: 'tu1', description: 'read a', status: 'completed', duration_ms: 1000 }));
    next.say({ type: 'replayed', running: true, busy: false, session_id: 's1', model: null, permission_mode: null });
    expect(next.sent.filter((m) => m.type === 'agent_history')).toEqual([{ type: 'agent_history', agent_id: 'a1' }]);
    expect(container.querySelector('[data-agent-header]')).not.toBeNull();
    expect(container.textContent).toContain('kept words');
    next.say({ type: 'agent_history', agent_id: 'a1', tool_use_id: 'tu1', events: [childSay('u1', 'kept words')] });
    expect(container.textContent).toContain('kept words');
  });

  it('keeps what was typed in the box over a trip to a sub-agent and back, and takes no drop there', () => {
    const box = () => container.querySelector('textarea') as HTMLTextAreaElement;
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      set?.call(box(), 'half written');
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
    openFirst();
    const ev = new Event('dragenter', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [], dropEffect: 'none' } });
    act(() => {
      container.querySelector('[data-claude-chat]')?.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-chat-drop-overlay]')).toBeNull();
    click(container.querySelector('[data-agent-parent]'));
    expect(box().value).toBe('half written');
  });

  it('puts the parent back to where it was scrolled', () => {
    // happy-dom has no layout: a scroll position that can be set and read back.
    const saved = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    const tops = new WeakMap<Element, number>();
    Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get() { return tops.get(this as Element) ?? 0; }, set(v: number) { tops.set(this as Element, v); } });
    Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: () => 1000 });
    const savedClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
    sock.say(parentUser);
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1' }));
    const log = () => container.querySelector('[data-chat-timeline]') as HTMLElement;
    act(() => {
      log().scrollTop = 40;
      log().dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    click(agentRow('tu1'));
    click(container.querySelector('[data-agent-parent]'));
    expect(log().scrollTop).toBe(40);
    // Back at a different height: the remembered bottom edge (40 + 200) is kept.
    click(agentRow('tu1'));
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 100 });
    click(container.querySelector('[data-agent-parent]'));
    expect(log().scrollTop).toBe(140);
    if (saved !== undefined) Object.defineProperty(Element.prototype, 'scrollTop', saved);
    delete (Element.prototype as unknown as Record<string, unknown>).scrollHeight;
    if (savedClient !== undefined) Object.defineProperty(HTMLElement.prototype, 'clientHeight', savedClient);
  });

  it('shows the scroll-to-bottom button in a sub-agent view too', () => {
    const saved = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    const tops = new WeakMap<Element, number>();
    Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get() { return tops.get(this as Element) ?? 0; }, set(v: number) { tops.set(this as Element, v); } });
    Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: () => 1000 });
    const savedClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
    try {
      sock.say(parentUser);
      sock.say(agentCall('tu1'));
      sock.say(task({ tool_use_id: 'tu1' }));
      click(agentRow('tu1'));
      const log = container.querySelector('[data-chat-timeline]') as HTMLElement;
      expect(container.querySelector('[data-chat-to-bottom]')).toBeNull();
      act(() => {
        log.scrollTop = 40;
        log.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      const b = container.querySelector<HTMLButtonElement>('[data-chat-to-bottom]');
      expect(b).not.toBeNull();
      click(b);
      expect(log.scrollTop).toBe(1000);
      expect(container.querySelector('[data-chat-to-bottom]')).toBeNull();
    } finally {
      if (saved !== undefined) Object.defineProperty(Element.prototype, 'scrollTop', saved);
      delete (Element.prototype as unknown as Record<string, unknown>).scrollHeight;
      if (savedClient !== undefined) Object.defineProperty(HTMLElement.prototype, 'clientHeight', savedClient);
    }
  });

  it('opens a row given up on once, and does not open it again after the reader closed it', () => {
    sock.say(agentCall('tu1'));
    sock.say(agentCall('tu2'));
    sock.say(task({ tool_use_id: 'tu1', status: 'completed', duration_ms: 1000 }));
    sock.say(task({ agent_id: 'a2', tool_use_id: 'tu2' }));
    click(agentRow('tu1'));
    sock.say({ type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' });
    expect(container.textContent).toContain('Input');
    click(container.querySelector('[data-chat-tool] button[aria-expanded="true"]'));
    expect(container.textContent).not.toContain('Input');
    click(agentRow('tu2'));
    click(container.querySelector('[data-agent-parent]'));
    expect(container.textContent).not.toContain('Input');
  });

  it('describes the row that opens a sub-agent by its status line', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', tool_uses: 2 }));
    const row = agentRow('tu1');
    const line = document.getElementById(row?.getAttribute('aria-describedby') ?? '');
    expect(line?.textContent).toContain('2 tool calls');
  });

  it('does not carry an opened row from one sub-agent to another inside the path', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1', description: 'outer' }));
    click(agentRow('tu1'));
    const read = (uuid: string, id: string, agent: string) => ({ type: 'assistant', message_id: uuid, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/w/a.txt' } }], agent_id: agent, uuid });
    sock.say(read('r1', 'c1', 'a1'));
    sock.say({ ...agentCall('tu2'), agent_id: 'a1', uuid: 'n1' });
    sock.say(task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'inner' }));
    sock.say(read('r2', 'c2', 'a2'));
    click(container.querySelector('[data-chat-tool] button[aria-expanded="false"]'));
    expect(container.textContent).toContain('Input');
    click(agentRow('tu2'));
    expect(text('[data-agent-header]')).toContain('inner');
    expect(container.querySelector('[data-chat-tool] button[aria-expanded="false"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Input');
  });

  it('asks once more when the sub-agent being watched ends without a record', () => {
    sock.say(agentCall('tu1'));
    sock.say(task({ tool_use_id: 'tu1' }));
    click(agentRow('tu1'));
    sock.say(childSay('u1', 'streamed'));
    sock.say({ type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' });
    expect(sent()).toHaveLength(1);
    sock.say(task({ status: 'completed', duration_ms: 1000 }));
    expect(sent()).toHaveLength(2);
    sock.say({ type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(sent()).toHaveLength(2);
    expect(container.textContent).toContain('streamed');
  });
});
