// @vitest-environment happy-dom
//
// ClaudeChat's key for the message box's draft (docs/design.md §66): the connection is made by `chatId`, the draft is
// kept under `draftChatId ?? chatId`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sendDevelopNotes } from '../../lib/worktreeNotesSend';
import { addNote, getNotes, resetNotes } from '../../lib/worktreeNotesStore';
import { useAppStore } from '../../store';
import { BotChat, ClaudeChat } from './ClaudeChat';

const send = vi.fn<(text: string, attachments?: unknown[]) => boolean>();
const connectedWith = vi.fn<(sessionId: unknown, chatId: number | undefined) => void>();
vi.mock('../../api/queries', () => ({ useSession: () => ({ data: undefined }), keys: { botClaudeSessions: (id: number) => ['bot-claude-sessions', id] } }));
vi.mock('../../api/token', () => ({ getToken: () => 'tok', getRequestToken: () => 'tok' }));
vi.mock('./useLoginInTerminal', () => ({ useLoginInTerminal: () => null }));
vi.mock('./useClaudeChat', () => ({
  useClaudeChat: (sessionId: unknown, _token: string, chatId?: number) => {
    connectedWith(sessionId, chatId);
    return { connection: { kind: 'connecting' }, state: {}, model: 'opus', mode: 'manual', send };
  },
}));
vi.mock('./ClaudeChatView', () => ({
  ClaudeChatView: ({ draftKey, draftFallbackKey, login }: { draftKey?: string; draftFallbackKey?: string; login?: unknown }) =>
    createElement('div', { 'data-testid': 'view', 'data-draft': draftKey, 'data-fallback': draftFallbackKey ?? '', 'data-login': String(login !== undefined) }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  connectedWith.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: { chatId?: number; draftChatId?: number; draftDefault?: boolean }) {
  act(() =>
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ClaudeChat, { sessionId: 7, ...props }))),
  );
  return container.querySelector('[data-testid=view]')!.getAttribute('data-draft');
}

describe('ClaudeChat draft key', () => {
  it('is the session and the chat of the connection, empty for the default chat', () => {
    expect(render({})).toBe('7:');
    expect(render({ chatId: 5 })).toBe('7:5');
  });

  it('prefers draftChatId, and connects by chatId only', () => {
    expect(render({ draftChatId: 5 })).toBe('7:5');
    expect(connectedWith).toHaveBeenLastCalledWith(7, undefined);
  });

  it('has the session-only key as the fallback for a default chat with a known id, and nowhere else', () => {
    render({ draftChatId: 5, draftDefault: true });
    expect(container.querySelector('[data-testid=view]')!.getAttribute('data-fallback')).toBe('7:');
    render({ draftChatId: 5, draftDefault: false });
    expect(container.querySelector('[data-testid=view]')!.getAttribute('data-fallback')).toBe('');
    render({ draftDefault: true });
    expect(container.querySelector('[data-testid=view]')!.getAttribute('data-fallback')).toBe('');
    render({ chatId: 5, draftDefault: true });
    expect(container.querySelector('[data-testid=view]')!.getAttribute('data-fallback')).toBe('');
  });
});

// docs/design.md §76.
describe('BotChat', () => {
  const renderBot = (botId: number) => {
    act(() => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(BotChat, { botId }))));
    return container.querySelector('[data-testid=view]')!;
  };

  it('connects as the bot, with no chat, and keeps its draft under bot:<id>', () => {
    const view = renderBot(3);
    expect(connectedWith).toHaveBeenLastCalledWith({ bot: 3 }, undefined);
    expect(view.getAttribute('data-draft')).toBe('bot:3');
    expect(view.getAttribute('data-fallback')).toBe('');
  });

  it('never shares a draft key with a session, whatever the numbers are', () => {
    const keys = new Set<string | null>();
    for (const n of [1, 3, 7]) {
      keys.add(renderBot(n).getAttribute('data-draft'));
      keys.add(render({}));
      keys.add(render({ chatId: n }));
    }
    // Every key is either `bot:<n>` or `7:<chat>`: none is both.
    for (const key of keys) expect(/^(bot:\d+|\d+:\d*)$/.test(key!)).toBe(true);
    expect([...keys].filter((k) => k!.startsWith('bot:'))).toEqual(['bot:1', 'bot:3', 'bot:7']);
  });

  it('has no terminal to log in in: the account note gets no button', () => {
    expect(renderBot(3).getAttribute('data-login')).toBe('false');
    expect(render({})).toBe('7:');
    expect(container.querySelector('[data-testid=view]')!.getAttribute('data-login')).toBe('true');
  });
});

// docs/design.md §103 「送る」: the Develop screen's chat of a worktree sends the notes the changes ask it to, with its own `send`.
describe('ClaudeChat and the notes of its worktree', () => {
  beforeEach(() => {
    send.mockReset();
    localStorage.clear();
    resetNotes();
    useAppStore.setState({ developNoteSend: null, developNoteSendFailed: {}, developNoteReceivers: {} });
  });
  afterEach(() => {
    localStorage.clear();
    resetNotes();
  });

  const renderDevelop = (sessionId = 7, terminalScope: 'develop' | 'review' = 'develop') =>
    act(() => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ClaudeChat, { sessionId, terminalScope }))));
  const note = (sessionId = 7) => addNote(sessionId, { path: 'a.ts', side: 'right', line: 1, startLine: null, range: 'branch', body: 'fix', quote: ['x'] })!;

  it('sends the message as the box would, removes the notes it took and answers', () => {
    const kept = note();
    renderDevelop();
    send.mockReturnValue(true);
    act(() => sendDevelopNotes(7));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatch(/^Notes on the working tree:\n\n1\. a\.ts:1/);
    expect(getNotes(7).some((n) => n.id === kept.id)).toBe(false);
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: null, developNoteSendFailed: {} });
  });

  it('keeps the notes and says so when the chat does not take the message', () => {
    note();
    renderDevelop();
    send.mockReturnValue(false);
    act(() => sendDevelopNotes(7));
    expect(getNotes(7)).toHaveLength(1);
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: null, developNoteSendFailed: { 7: 'disconnected' } });
  });

  it('is open to a request while it is mounted, and not after', () => {
    renderDevelop();
    expect(useAppStore.getState().developNoteReceivers).toEqual({ 7: 1 });
    act(() => root.render(createElement('div')));
    expect(useAppStore.getState().developNoteReceivers).toEqual({});
  });

  it('answers once per request, and leaves another worktree\'s and the Review mode\'s chat alone', () => {
    note(8);
    renderDevelop(7);
    send.mockReturnValue(true);
    act(() => sendDevelopNotes(8));
    expect(send).not.toHaveBeenCalled();
    // No chat of worktree 8 is open: refused at once, and worktree 7's chat is left alone.
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: null, developNoteSendFailed: { 8: 'no_chat' } });
    note(7);
    renderDevelop(7, 'review');
    // The Review mode's chat is no receiver.
    act(() => sendDevelopNotes(7));
    expect(send).not.toHaveBeenCalled();
    expect(useAppStore.getState().developNoteSendFailed[7]).toBe('no_chat');
  });

  it('does not answer a request that was there before it came up', () => {
    note();
    const off = useAppStore.getState().registerDevelopNoteReceiver(7);
    act(() => sendDevelopNotes(7));
    renderDevelop();
    off();
    expect(send).not.toHaveBeenCalled();
    expect(useAppStore.getState().developNoteSend).not.toBeNull();
  });
});
