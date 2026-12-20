// @vitest-environment happy-dom
//
// The real `StandaloneChat` against a fake WebSocket (docs/design.md §104): its own route, no conversation picker and no "new conversation",
// the list of conversations read from its own URL (and again when the conversation starts), and its own saved choices.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHAT_MODE_KEY, forgetChatPrefs } from '../../lib/claudeChatPrefs';
import { StandaloneChat } from './ClaudeChat';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../api/token', () => ({ getToken: () => 'tok', getRequestToken: () => 'tok' }));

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
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const sessionReads = () => apiGet.mock.calls.filter(([p]) => p === '/api/chats/3/claude/sessions').length;

beforeEach(async () => {
  localStorage.clear();
  forgetChatPrefs();
  FakeSocket.instances = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  apiGet.mockReset();
  apiGet.mockResolvedValue([]);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(StandaloneChat, { chatId: 3 }))));
  await tick();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const connect = async (over: Record<string, unknown> = {}) => {
  const sock = FakeSocket.instances[FakeSocket.instances.length - 1];
  act(() => {
    sock.open();
    sock.say({ type: 'replayed', running: false, busy: false, session_id: null, model: null, permission_mode: null, effort: null, ...over });
  });
  await tick();
  return sock;
};

describe('StandaloneChat', () => {
  it('connects to /api/chats/{id}/claude and reads the conversations from /api/chats/{id}/claude/sessions', async () => {
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.instances[0].url).toBe(`ws://${location.host}/api/chats/3/claude?token=tok`);
    await connect();
    expect(sessionReads()).toBeGreaterThan(0);
  });

  it('draws no conversation picker and no "new conversation" button', async () => {
    await connect();
    expect(container.querySelector('[data-claude-chat]')).not.toBeNull();
    expect(container.querySelector('[data-chat-controls]')).toBeNull();
    expect(container.textContent).not.toContain('New conversation');
    expect(container.querySelector('select[aria-label="Conversation"]')).toBeNull();
  });

  it('starts in Opus, Default and Medium, and keeps its choices under its own keys', async () => {
    localStorage.setItem(CHAT_MODE_KEY, 'bypass');
    forgetChatPrefs();
    const sock = await connect();
    const input = container.querySelector<HTMLTextAreaElement>('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hi');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(sock.sent[0]).toMatchObject({ type: 'start', model: 'opus', mode: 'default', effort: 'medium' });
    const mode = container.querySelector<HTMLSelectElement>('select[aria-label="Mode"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(mode, 'plan');
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(localStorage.getItem('serpiff-claude-standalone-mode')).toBe('plan');
    expect(localStorage.getItem(CHAT_MODE_KEY)).toBe('bypass');
  });

  it('reads the conversations again when its conversation starts', async () => {
    const sock = await connect();
    const before = sessionReads();
    act(() => sock.say({ type: 'init', session_id: 'abc', model: 'opus', permission_mode: 'default' }));
    await tick();
    expect(sessionReads()).toBeGreaterThan(before);
  });
});
