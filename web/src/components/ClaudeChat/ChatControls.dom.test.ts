// @vitest-environment happy-dom
//
// The conversation picker's rows (docs/design.md §47, §59 「1 つのワークツリーで複数のセッション」): a conversation
// another chat of the worktree holds can only be branched, and the row says why.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initialChatState } from '../../lib/claudeChat';
import type { ClaudeSessionSummary } from '../../lib/claudeChat';
import { useAppStore } from '../../store';
import { ChatControls } from './ChatControls';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mine: ClaudeSessionSummary = { session_id: 'a1', first_prompt: 'Mine', updated_at: '2026-10-27T00:00:00Z', running: false, chat_id: 7 };
const theirs: ClaudeSessionSummary = { session_id: 'b2', first_prompt: 'Theirs', updated_at: '2026-10-27T00:00:00Z', running: false, chat_id: 8 };
const free: ClaudeSessionSummary = { session_id: 'c3', first_prompt: 'Free', updated_at: '2026-10-27T00:00:00Z', running: false, chat_id: null };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function options(chatId: number | undefined, state = initialChatState()) {
  act(() =>
    root.render(
      createElement(ChatControls, {
        state,
        sessions: [mine, theirs, free],
        chatId,
        onSelectConversation: vi.fn(),
        onEnd: vi.fn(),
      }),
    ),
  );
  return [...container.querySelectorAll('select')[0]!.querySelectorAll('option')].map((o) => [o.value, o.textContent]);
}

describe('ChatControls conversation picker', () => {
  it('lists another chat\'s conversation as a branch with the mark, and the chat\'s own and a free one as they are', () => {
    expect(options(7)).toEqual([
      ['new', 'New conversation'],
      ['resume:a1', expect.stringContaining('Mine')],
      ['fork:b2', 'Open in another session · Theirs — continue as a branch'],
      ['resume:c3', expect.stringContaining('Free')],
    ]);
  });

  it('a conversation just picked to resume (before init) is not another chat\'s, though the list already says it is held', () => {
    const picked = { ...initialChatState(), selection: { session_id: 'b2', fork: false } };
    const rows = options(undefined, picked);
    expect(rows).toContainEqual(['resume:b2', expect.stringContaining('Theirs')]);
    expect(container.querySelector('select')!.value).toBe('resume:b2');
    // A branch pick is not the chat's own conversation.
    const forked = { ...initialChatState(), selection: { session_id: 'b2', fork: true } };
    expect(options(undefined, forked)).toContainEqual(['fork:b2', expect.stringContaining('Open in another session')]);
  });
});

describe('ChatControls top row', () => {
  it('has only the conversation picker and the end button: model and mode are in the message box', () => {
    options(undefined);
    expect(container.querySelectorAll('select')).toHaveLength(1);
    expect(container.querySelectorAll('button')).toHaveLength(1);
  });
});

describe('ChatControls end button', () => {
  const endButton = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'End chat');

  it('is disabled in an empty new conversation, enabled while one is running or remembered', () => {
    options(undefined, initialChatState());
    expect(endButton()!.disabled).toBe(true);
    options(undefined, { ...initialChatState(), running: true });
    expect(endButton()!.disabled).toBe(false);
    // The process stopped by itself, but the conversation is still there to end.
    options(undefined, { ...initialChatState(), sessionId: 's1' });
    expect(endButton()!.disabled).toBe(false);
    // Only an error strip is shown: ending clears it.
    options(undefined, { ...initialChatState(), error: { status: 500, code: 'spawn_failed', message: 'm' } });
    expect(endButton()!.disabled).toBe(false);
  });
});

// The narrow screen (docs/design.md §98): the row is the header's "⋯" menu: drawn only while the menu is open, closed by a choice.
describe('ChatControls on the narrow screen', () => {
  afterEach(() => useAppStore.setState({ windowWidth: 1280, developNarrowMenuOpen: false }));
  const render = (onSelect = vi.fn(), onEnd = vi.fn()) =>
    act(() => root.render(createElement(ChatControls, { state: initialChatState(), sessions: [mine, free], chatId: 7, onSelectConversation: onSelect, onEnd })));

  it('is not drawn until the menu is open, then has the picker and End, and a choice closes it', () => {
    useAppStore.setState({ windowWidth: 390, developNarrowMenuOpen: false });
    const onSelect = vi.fn();
    render(onSelect);
    expect(container.querySelector('[data-chat-controls]')).toBeNull();
    act(() => useAppStore.getState().setDevelopNarrowMenuOpen(true));
    const select = container.querySelector('select') as HTMLSelectElement;
    expect(select).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'resume:c3');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalled();
    expect(useAppStore.getState().developNarrowMenuOpen).toBe(false);
  });

  it('is always drawn on a wide screen', () => {
    useAppStore.setState({ windowWidth: 1280, developNarrowMenuOpen: false });
    render();
    expect(container.querySelector('[data-chat-controls]')).not.toBeNull();
  });
});
