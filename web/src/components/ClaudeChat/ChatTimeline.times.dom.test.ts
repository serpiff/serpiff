// @vitest-environment happy-dom
//
// The time under a message (docs/design.md §47 "発言の時刻"): a user message always, Claude's last text of a turn once it has ended;
// none in a scheduled run, in the queue, or without `at`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ChatState, chatReducer, initialChatState, type ServerEvent } from '../../lib/claudeChat';
import { useAppStore } from '../../store';
import { ChatTimeline } from './ChatTimeline';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  useAppStore.setState({ language: 'en' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (state: ChatState) => act(() => root.render(createElement(ChatTimeline, { state, onAnswer: vi.fn() })));
const feed = (events: ServerEvent[], base: Partial<ChatState> = {}): ChatState =>
  events.reduce((s, event) => chatReducer(s, { type: 'server', event }), { ...initialChatState(), ready: true, ...base });

const NOW = new Date();
const at = (min: number) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 12, min, 5).toISOString();
const user = (text: string, when?: string): ServerEvent => ({ type: 'user', text, html: `<p>${text}</p>`, ...(when !== undefined ? { at: when } : {}) });
const say = (text: string, when?: string): ServerEvent => ({ type: 'assistant', message_id: `m${text}`, content: [{ type: 'text', markdown: text, html: `<p>${text}</p>` }], ...(when !== undefined ? { at: when } : {}) });
const tool: ServerEvent = { type: 'assistant', message_id: 'mt', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }] };
const result: ServerEvent = { type: 'result', is_error: false, subtype: 'success', duration_ms: 1, cost_usd: 0, message: null };
const times = (side: string) => [...container.querySelectorAll(`[data-chat-time="${side}"]`)] as HTMLElement[];

describe('the time under a message', () => {
  it('shows the user\'s right away and Claude\'s once the turn has its result', () => {
    render(feed([user('q', at(1)), say('thinking', at(2)), tool, say('done', at(3))]));
    expect(times('user')).toHaveLength(1);
    expect(times('user')[0].textContent).toBe('12:01');
    expect(times('claude')).toHaveLength(0);
    render(feed([user('q', at(1)), say('thinking', at(2)), tool, say('done', at(3)), result]));
    expect(times('claude')).toHaveLength(1);
    expect(times('claude')[0].textContent).toBe('12:03');
    expect(times('claude')[0].title).toMatch(/^[A-Z][a-z]{2} \d+, \d{4} 12:03:05$/);
  });

  it('shows nothing for a message without a time', () => {
    render(feed([user('q'), say('a'), result]));
    expect(times('user')).toHaveLength(0);
    expect(times('claude')).toHaveLength(0);
  });

  it('shows none under a scheduled run\'s turn', () => {
    const due = '2026-12-03 09:00';
    const marker = `[serpiff scheduled run · ${due}]\nCheck\n\n---\nserpiff sent this on a schedule.`;
    render(feed([user(marker, at(1)), say('Two PRs wait.', at(2)), result]));
    expect(container.querySelector('[data-chat-run-divider]')).not.toBeNull();
    expect(times('user')).toHaveLength(0);
    expect(times('claude')).toHaveLength(0);
  });

  it('shows none for a message waiting to be sent', () => {
    render(feed([user('q', at(1))], { queued: [{ text: 'next', attachments: [] }] as ChatState['queued'] }));
    expect(container.querySelectorAll('[data-chat-bubble="user"]')).toHaveLength(2);
    expect(times('user')).toHaveLength(1);
  });

  it('shows it under the last text of a turn that was interrupted or whose process exited', () => {
    const interrupted: ServerEvent = { type: 'result', is_error: true, subtype: 'error_during_execution', duration_ms: 1, cost_usd: 0, message: null };
    render(feed([user('q', at(1)), say('half', at(2)), interrupted]));
    expect(times('claude')).toHaveLength(1);
    const exited: ServerEvent = { type: 'exited', code: 1, reason: null } as unknown as ServerEvent;
    render(feed([user('q', at(1)), say('half', at(2)), exited]));
    expect(times('claude')).toHaveLength(1);
  });

  it('keeps the time of a turn before one the parent begins by itself after a result (§65)', () => {
    render(feed([user('q', at(1)), say('first', at(2)), result, say('a background agent finished', at(5))]));
    expect(times('claude').map((e) => e.textContent)).toEqual(['12:02']);
    render(feed([user('q', at(1)), say('first', at(2)), result, say('a background agent finished', at(5)), result]));
    expect(times('claude').map((e) => e.textContent)).toEqual(['12:02', '12:05']);
  });

  it('shows only the last of several texts of one event, and the user\'s message of attachments only', () => {
    const two: ServerEvent = {
      type: 'assistant',
      message_id: 'm2',
      content: [
        { type: 'text', markdown: 'one', html: '<p>one</p>' },
        { type: 'text', markdown: 'two', html: '<p>two</p>' },
      ],
      at: at(3),
    };
    const files: ServerEvent = { type: 'user', text: '', html: '', attachments: [{ name: 'a.png', kind: 'image', size: 1, thumbnail: null }], at: at(1) };
    render(feed([files, two, result]));
    expect(times('claude')).toHaveLength(1);
    expect(times('user')).toHaveLength(1);
    expect(container.querySelectorAll('[data-chat-bubble="claude"]')).toHaveLength(2);
  });

  it('does not show it while the turn is in progress after the history was drawn again', () => {
    const busy = feed([user('q', at(1)), say('thinking', at(2))], { busy: true });
    const again = chatReducer(busy, { type: 'server', event: { type: 'history', events: [user('q', at(1)), say('thinking', at(2))] } });
    expect(again.busy).toBe(true);
    render(again);
    expect(times('user')).toHaveLength(1);
    expect(times('claude')).toHaveLength(0);
  });

  it('reads in Japanese, with the date in full in the title', () => {
    useAppStore.setState({ language: 'ja' });
    render(feed([user('q', at(1))]));
    expect(times('user')[0].textContent).toBe('12:01');
    expect(times('user')[0].title).toMatch(/^\d{4}\/\d+\/\d+ 12:01:05$/);
    expect(times('user')[0].getAttribute('datetime')).toBe(at(1));
  });
});
