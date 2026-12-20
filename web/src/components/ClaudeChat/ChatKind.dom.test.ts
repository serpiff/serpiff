// @vitest-environment happy-dom
//
// The chat's texts that say worktree or session, in a bot's chat (docs/design.md §76): a session's chat reads as it did.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { chatErrorMessage } from '../../lib/claudeChat';
import { useAppStore } from '../../store';
import { ChatKindContext, useChatT } from './ChatKind';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  useAppStore.setState({ language: 'en' });
});

function Probe() {
  const t = useChatT();
  return createElement(
    'ul',
    null,
    ['claudeChat.chatClosed', 'claudeChat.permission.always', 'claudeChat.noToken.hint', 'claudeChat.error.worktree_unreadable', 'claudeChat.exited.stopped'].map((k) =>
      createElement('li', { key: k }, t(k as 'claudeChat.chatClosed')),
    ),
    createElement('li', { key: 'o' }, t('claudeChat.session.otherChat', { prompt: 'p' })),
    createElement('li', { key: 'e' }, chatErrorMessage({ status: 409, code: 'conversation_in_other_chat', message: 'm' }, t)),
  );
}

const texts = () => [...container.querySelectorAll('li')].map((li) => li.textContent);
const show = (kind?: 'bot' | 'standalone') => act(() => root.render(kind === undefined ? createElement(Probe) : createElement(ChatKindContext.Provider, { value: kind }, createElement(Probe))));

describe('useChatT', () => {
  it("is the session chat's own wording by default", () => {
    show();
    expect(texts()).toEqual([
      'This session was closed',
      'Always allow (this session)',
      expect.stringContaining('in the worktree as you'),
      'Could not read the worktree. Try again.',
      'The conversation ended. Send a message to continue it.',
      'Open in another session · p — continue as a branch',
      'Another session of this worktree has this conversation open. Continue it as a branch.',
    ]);
  });

  it("says bot and folder, not worktree and session, in a bot's chat (en)", () => {
    show('bot');
    const all = texts().join('\n');
    expect(all).not.toMatch(/worktree|session/i);
    expect(texts()[0]).toBe("This bot's chat was closed");
    expect(texts()[1]).toBe('Always allow (this conversation)');
    expect(texts()[4]).toBe('The conversation ended. Send a message to continue it.');
  });

  it('says them in Japanese too', () => {
    useAppStore.setState({ language: 'ja' });
    show('bot');
    expect(texts().join('\n')).not.toMatch(/ワークツリー|セッション/);
    expect(texts()[0]).toBe('このbotのチャットは閉じられました');
  });

  // docs/design.md §104: a standalone chat has no bot and no worktree either.
  it("says chat and folder, not bot, worktree or session, in a standalone chat's (en)", () => {
    show('standalone');
    // A standalone chat is never closed by the server (only deleted), so `chatClosed` stays the plain text, not the bot's.
    expect(texts()[0]).toBe('This session was closed');
    expect(texts().slice(1).join('\n')).not.toMatch(/worktree|session|bot/i);
    expect(texts()[1]).toBe('Always allow (this conversation)');
    expect(texts()[3]).toBe("Could not read the chat's folder. Try again.");
    expect(texts()[5]).toBe('Open elsewhere · p — continue as a branch');
  });

  it('says them in Japanese too, with no spaces around the English', () => {
    useAppStore.setState({ language: 'ja' });
    show('standalone');
    expect(texts().slice(1).join('\n')).not.toMatch(/ワークツリー|セッション|bot/);
    expect(texts()[3]).toBe('チャットのフォルダを読めませんでした。もう一度試してください');
  });
});
