// The Claude chat's close-code decisions and URL (docs/design.md §47 "server", §27 "プロトコル").

import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import {
  chatDisconnectMessage,
  claudeChatUrl,
  CLOSE_REJECTED,
  CLOSE_POLICY,
  CLOSE_REPLACED,
  CLOSE_TRY_AGAIN,
  decideChatReconnect,
  isBotDeletedReason,
  isStandaloneDeletedReason,
  RECONNECT_DELAYS_MS,
  shouldReconnectOnWorktree,
  STABLE_OPEN_MS,
} from './claudeChatConnection';

describe('decideChatReconnect', () => {
  it('never retries 4001 by itself (two tabs would take it back and forth)', () => {
    expect(decideChatReconnect(CLOSE_REPLACED, 'x', 0, 100)).toEqual({ action: 'stop', disconnect: { kind: 'replaced' } });
  });

  it('shows the reason of 1011 and waits for a click', () => {
    expect(decideChatReconnect(CLOSE_REJECTED, 'The worktree was given to another session', 0, null)).toEqual({
      action: 'stop',
      disconnect: { kind: 'failed', reason: 'The worktree was given to another session' },
    });
  });

  it('does not retry 1008: the outward listener ended the connection (§98)', () => {
    expect(decideChatReconnect(CLOSE_POLICY, 'remote access ended', 0, 100)).toEqual({ action: 'stop', disconnect: { kind: 'ended' } });
  });

  it('retries the others with a growing delay: 1001 shutdown, 1013 try again, 1006 dropped', () => {
    for (const code of [1001, CLOSE_TRY_AGAIN, 1006]) {
      expect(decideChatReconnect(code, '', 0, null)).toEqual({ action: 'retry', delayMs: RECONNECT_DELAYS_MS[0], attempt: 1 });
    }
    expect(decideChatReconnect(1006, '', 3, null)).toEqual({ action: 'retry', delayMs: RECONNECT_DELAYS_MS[3], attempt: 4 });
  });

  it('gives up after the last delay, unless the connection had been stable', () => {
    expect(decideChatReconnect(1006, '', RECONNECT_DELAYS_MS.length, null)).toEqual({ action: 'stop', disconnect: { kind: 'lost' } });
    expect(decideChatReconnect(1006, '', RECONNECT_DELAYS_MS.length, STABLE_OPEN_MS)).toEqual({
      action: 'retry',
      delayMs: RECONNECT_DELAYS_MS[0],
      attempt: 1,
    });
  });
});

describe('shouldReconnectOnWorktree', () => {
  const failed = { kind: 'failed', reason: 'The worktree was given to another session' } as const;

  it('reconnects when the worktree comes back under a refused chat', () => {
    expect(shouldReconnectOnWorktree('unassigned', 'ok', failed)).toBe(true);
    expect(shouldReconnectOnWorktree('preparing', 'stale', failed)).toBe(true);
    expect(shouldReconnectOnWorktree(undefined, 'ok', failed)).toBe(true);
  });

  it('leaves everything else to the click or the retries', () => {
    expect(shouldReconnectOnWorktree('ok', 'ok', failed)).toBe(false);
    expect(shouldReconnectOnWorktree('unassigned', 'preparing', failed)).toBe(false);
    expect(shouldReconnectOnWorktree('unassigned', 'ok', { kind: 'replaced' })).toBe(false);
    expect(shouldReconnectOnWorktree('unassigned', 'ok', { kind: 'lost' })).toBe(false);
    expect(shouldReconnectOnWorktree('unassigned', 'ok', null)).toBe(false);
  });
});

describe('claudeChatUrl and messages', () => {
  it('follows the page scheme and encodes the token', () => {
    expect(claudeChatUrl(7, 'a b', { protocol: 'http:', host: '127.0.0.1:3940' })).toBe(
      'ws://127.0.0.1:3940/api/sessions/7/claude?token=a%20b',
    );
    expect(claudeChatUrl(7, 'x', { protocol: 'https:', host: 'h' })).toMatch(/^wss:\/\/h\//);
  });

  it('names the chat of the Develop screen, before `open`', () => {
    const where = { protocol: 'http:', host: 'h' };
    expect(claudeChatUrl(7, 'x', where, false, 12)).toBe('ws://h/api/sessions/7/claude?token=x&chat=12');
    expect(claudeChatUrl(7, 'x', where, true, 12)).toBe('ws://h/api/sessions/7/claude?token=x&chat=12&open=1');
  });

  it('words each disconnect', () => {
    const en = translator('en');
    const ja = translator('ja');
    expect(chatDisconnectMessage({ kind: 'replaced' }, en)).toContain('elsewhere');
    expect(chatDisconnectMessage({ kind: 'failed', reason: '' }, en)).toContain('could not be opened');
    expect(chatDisconnectMessage({ kind: 'failed', reason: 'Boom' }, en)).toBe('Boom — click to reconnect');
    expect(chatDisconnectMessage({ kind: 'lost' }, ja)).toContain('再接続');
    // The server's reason for a closed chat (docs/design.md §59) is the dictionary's sentence.
    expect(chatDisconnectMessage({ kind: 'failed', reason: 'The chat was closed' }, en)).toBe('This session was closed');
    expect(chatDisconnectMessage({ kind: 'failed', reason: 'The chat was closed' }, ja)).toBe('このセッションは閉じられました');
  });
});

describe('claudeChatUrl for a bot (docs/design.md §76)', () => {
  it('is the bot\'s own route, with no chat and no open (it has one chat and no worktree assignment)', () => {
    const where = { protocol: 'http:', host: 'h' };
    expect(claudeChatUrl({ bot: 3 }, 'a b', where)).toBe('ws://h/api/bots/3/claude?token=a%20b');
    expect(claudeChatUrl({ bot: 3 }, 'x', where, true, 12)).toBe('ws://h/api/bots/3/claude?token=x');
    expect(claudeChatUrl({ bot: 3 }, 'x', { protocol: 'https:', host: 'h' })).toMatch(/^wss:\/\/h\/api\/bots\/3\//);
  });
});

describe('claudeChatUrl for a standalone chat (docs/design.md §104)', () => {
  it('is the chat\'s own route, with no chat and no open', () => {
    const where = { protocol: 'http:', host: 'h' };
    expect(claudeChatUrl({ standalone: 3 }, 'a b', where)).toBe('ws://h/api/chats/3/claude?token=a%20b');
    expect(claudeChatUrl({ standalone: 3 }, 'x', where, true, 12)).toBe('ws://h/api/chats/3/claude?token=x');
    expect(claudeChatUrl({ standalone: 3 }, 'x', { protocol: 'https:', host: 'h' })).toMatch(/^wss:\/\/h\/api\/chats\/3\//);
  });

  it('words the 1011 "The chat was deleted", apart from the chat being closed', () => {
    const en = translator('en');
    const ja = translator('ja');
    expect(isStandaloneDeletedReason('The chat was deleted')).toBe(true);
    expect(isStandaloneDeletedReason('failed to attach: the chat was deleted while it was read')).toBe(true);
    expect(isStandaloneDeletedReason('The chat was closed')).toBe(false);
    expect(chatDisconnectMessage({ kind: 'failed', reason: 'The chat was deleted' }, en)).toBe('This chat was deleted');
    expect(chatDisconnectMessage({ kind: 'failed', reason: 'The chat was deleted' }, ja)).toBe('このチャットは削除されました');
    expect(chatDisconnectMessage({ kind: 'failed', reason: 'The chat was closed' }, en)).toBe('This session was closed');
  });
});

describe('the 1011 reasons of a bot (docs/design.md §76)', () => {
  const en = translator('en');
  const ja = translator('ja');
  const failed = (reason: string) => ({ kind: 'failed' as const, reason });

  it('knows the bot is gone from "The bot was deleted" and from a failed attach that says so', () => {
    expect(isBotDeletedReason('The bot was deleted')).toBe(true);
    expect(isBotDeletedReason('failed to attach: the bot was deleted while it was read')).toBe(true);
    expect(isBotDeletedReason('failed to attach: disk full')).toBe(false);
    expect(isBotDeletedReason('The chat was closed')).toBe(false);
  });

  it('words them, apart from the chat being closed', () => {
    expect(chatDisconnectMessage(failed('The bot was deleted'), en)).toBe('This bot was deleted');
    expect(chatDisconnectMessage(failed('failed to attach: the bot was deleted'), ja)).toBe('このbotは削除されました');
    expect(chatDisconnectMessage(failed('The chat was closed'), en)).toBe('This session was closed');
  });
});
