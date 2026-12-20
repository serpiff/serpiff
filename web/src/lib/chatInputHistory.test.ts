// docs/design.md §110
import { describe, expect, it } from 'vitest';

import { chatInputHistory } from './chatInputHistory';
import { type ChatItem, initialChatState } from './claudeChat';

const user = (id: number, text: string): ChatItem => ({ kind: 'user', id, text, attachments: [] });
const stateOf = (items: ChatItem[], inFlight: string[] = [], queued: string[] = [], startText: string | null = null) => ({
  ...initialChatState(),
  startText,
  items,
  inFlight: inFlight.map((text) => ({ text, attachments: [] })),
  queued: queued.map((text) => ({ text, attachments: [] })),
});

describe('chatInputHistory', () => {
  it('is empty for a new conversation', () => {
    expect(chatInputHistory(initialChatState())).toEqual([]);
  });

  it('lists the user items, then those in flight, then the queued ones, oldest first', () => {
    const items: ChatItem[] = [user(1, 'a'), { kind: 'assistant', id: 2, markdown: 'x', html: 'x' }, user(3, 'b')];
    expect(chatInputHistory(stateOf(items, ['c'], ['d', 'e']))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('puts the message that waits for its start after the items and before those in flight', () => {
    expect(chatInputHistory(stateOf([user(1, 'a')], ['c'], ['d'], 'b'))).toEqual(['a', 'b', 'c', 'd']);
    expect(chatInputHistory(stateOf([user(1, 'a')], [], [], 'a'))).toEqual(['a']);
  });

  it('leaves out messages without text and the ones serpiff sent', () => {
    const items: ChatItem[] = [user(1, 'a'), user(2, ''), user(3, '  \n'), user(4, '[serpiff scheduled run · 2026-12-20 10:00]\nrun it'), user(5, 'b')];
    expect(chatInputHistory(stateOf(items))).toEqual(['a', 'b']);
  });

  it('keeps one of the same text in a row, also after leaving something out and across the sources', () => {
    const items: ChatItem[] = [user(1, 'a'), user(2, 'a'), user(3, ''), user(4, 'a'), user(5, 'b'), user(6, 'a')];
    expect(chatInputHistory(stateOf(items, ['a'], ['a', 'c']))).toEqual(['a', 'b', 'a', 'c']);
  });

  it('keeps the text as it was typed', () => {
    expect(chatInputHistory(stateOf([user(1, ' a\n')]))).toEqual([' a\n']);
  });
});
