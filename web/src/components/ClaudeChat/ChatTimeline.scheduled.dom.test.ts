// @vitest-environment happy-dom
//
// A bot's scheduled run in the timeline (docs/design.md §77): the marker message is a divider (live and from the history alike), a quiet turn
// folds into one line and opens, the text before the word is shown without it, the answer being written holds back a growing `NO_REPLY`, and
// the failure line and the denials card come after the run.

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

const today = (hhmm: string) => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hhmm}`;
};
const marker = (due: string, prompt = 'Check the PRs') => `[serpiff scheduled run · ${due}]\n${prompt}\n\n---\nserpiff sent this on a schedule.`;
const runStarted = (due: string): ServerEvent => ({ type: 'scheduled_run', phase: 'started', schedule_id: 1, due, manual: false });
const runEnded = (due: string, over: Partial<Extract<ServerEvent, { type: 'scheduled_run' }>> = {}): ServerEvent => ({ type: 'scheduled_run', phase: 'ended', schedule_id: 1, due, manual: false, outcome: 'ok', ...over });
const text = (t: string): ServerEvent => ({ type: 'assistant', message_id: `m${t}`, content: [{ type: 'text', markdown: t, html: `<p>${t}</p>` }] });
const tool: ServerEvent = { type: 'assistant', message_id: 'mt', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/b/MEMORY.md' } }] };
const dividers = () => [...container.querySelectorAll('[data-chat-run-divider]')];

describe('the divider', () => {
  it('draws the marker message as a divider with the owner\'s prompt as a sent message under it', () => {
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, text('Two PRs wait.'), runEnded(due)]));
    expect(dividers()).toHaveLength(1);
    expect(dividers()[0].textContent).toBe('Scheduled run, 9:00');
    const bubble = container.querySelector('[data-chat-run-prompt] [data-chat-bubble="user"]')!;
    expect(bubble.textContent).toContain('Check the PRs');
    expect(container.textContent).not.toContain('serpiff sent this on a schedule');
    expect(container.querySelector('[data-chat-bubble="claude"]')!.textContent).toContain('Two PRs wait.');
  });

  it('puts the date first when the run was another day, and reads Japanese', () => {
    useAppStore.setState({ language: 'ja' });
    render(feed([{ type: 'user', text: marker('2026-11-27 09:00') }, text('x')]));
    expect(dividers()[0].textContent).toBe('11/27 9:00の定期実行');
  });

  it('shows the whole prompt at once, never the server\'s note, with no disclosure', () => {
    const due = today('09:00');
    render(feed([{ type: 'user', text: marker(due, 'Check the PRs\nand CI') }, text('x')]));
    expect(dividers()[0].getAttribute('aria-expanded')).toBeNull();
    expect(container.querySelector('[data-chat-run-prompt]')!.textContent).toContain('Check the PRs\nand CI');
    expect(container.textContent).not.toContain('serpiff sent this on a schedule');
  });

  it('draws the same from a transcript read after a restart (the history)', () => {
    const due = today('09:00');
    render(feed([{ type: 'history', events: [{ type: 'user', text: marker(due) }, text('Report')] }]));
    expect(dividers()[0].textContent).toBe('Scheduled run, 9:00');
    expect(container.querySelector('[data-chat-run-prompt] [data-chat-bubble="user"]')!.textContent).toContain('Check the PRs');
  });

  it('leaves an owner\'s message a bubble, whatever it says', () => {
    render(feed([{ type: 'user', text: 'a [serpiff scheduled run · 2026-11-28 09:00] b' }, text('NO_REPLY')]));
    expect(dividers()).toHaveLength(0);
    expect(container.querySelectorAll('[data-chat-bubble]')).toHaveLength(2);
  });
});

describe('a quiet run', () => {
  const quiet = (due: string): ServerEvent[] => [runStarted(due), { type: 'user', text: marker(due) }, tool, text('Nothing new.'), text('NO_REPLY'), { type: 'result', subtype: 'success', is_error: false, duration_ms: 1, cost_usd: null, message: null }, runEnded(due, { outcome: 'no_reply' })];

  it('folds into one line, and opens to show what it did', () => {
    const due = today('09:00');
    render(feed(quiet(due)));
    expect(dividers()).toHaveLength(1);
    expect(dividers()[0].getAttribute('data-chat-run-divider')).toBe('quiet');
    expect(dividers()[0].textContent).toBe('Scheduled run, 9:00: nothing to report — “Check the PRs”');
    expect(container.querySelector('[data-chat-bubble]')).toBeNull();
    expect(container.querySelector('[data-agent-open]')).toBeNull();
    act(() => (dividers()[0] as HTMLElement).click());
    expect(container.querySelector('[data-chat-run-prompt]')!.textContent).toBe('Check the PRs');
    expect(container.textContent).toContain('Nothing new.');
  });

  it('cuts a long prompt\'s first line to 40 characters on the folded line, from a history too', () => {
    const due = today('09:00');
    render(feed([{ type: 'history', events: [{ type: 'user', text: marker(due, `${'a'.repeat(60)}\nsecond line`) }, text('NO_REPLY')] }]));
    expect(dividers()[0].textContent).toBe(`Scheduled run, 9:00: nothing to report — “${'a'.repeat(39)}…”`);
  });

  it('scrolls the opened block into view when it opens, and nothing when it closes', () => {
    const calls: unknown[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (arg?: boolean | ScrollIntoViewOptions) {
      calls.push(arg);
    };
    try {
      render(feed(quiet(today('09:00'))));
      expect(calls).toEqual([]);
      act(() => (dividers()[0] as HTMLElement).click());
      expect(calls).toEqual([{ block: 'nearest' }]);
      act(() => (dividers()[0] as HTMLElement).click());
      expect(calls).toEqual([{ block: 'nearest' }]);
      expect(container.querySelector('[data-chat-run-prompt]')).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('says it in Japanese', () => {
    useAppStore.setState({ language: 'ja' });
    render(feed(quiet(today('09:00'))));
    expect(dividers()[0].textContent).toBe('9:00の定期実行：報告なし—「Check the PRs」');
  });

  it('folds from the text alone when the history has no end', () => {
    const due = today('09:00');
    render(feed([{ type: 'history', events: [{ type: 'user', text: marker(due) }, text('NO_REPLY')] }]));
    expect(dividers()[0].getAttribute('data-chat-run-divider')).toBe('quiet');
  });

  it('does not fold a turn that is still being written', () => {
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, text('NO_REPLY')]));
    expect(dividers()[0].getAttribute('data-chat-run-divider')).toBe('run');
  });

  it('folds even with text before the word, and shows that text, without the word, once opened', () => {
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, text('No new PRs since last check.\n\nNO_REPLY'), runEnded(due, { outcome: 'no_reply' })]));
    expect(dividers()[0].getAttribute('data-chat-run-divider')).toBe('quiet');
    expect(container.querySelector('[data-chat-bubble]')).toBeNull();
    act(() => (dividers()[0] as HTMLElement).click());
    expect(container.querySelector('[data-chat-bubble="claude"]')!.textContent).toContain('No new PRs since last check.');
    expect(container.textContent).not.toContain('NO_REPLY');
  });

  it('never folds an owner\'s turn that ends with the word', () => {
    render(feed([{ type: 'user', text: 'say it' }, text('NO_REPLY')]));
    expect(container.textContent).toContain('NO_REPLY');
  });
});

describe('the answer being written in a run', () => {
  const during = (partial: string) => {
    const due = today('09:00');
    return feed([runStarted(due), { type: 'user', text: marker(due) }, { type: 'partial', text: partial }]);
  };
  const shown = () => container.querySelector('[class*=bubblePartial]')?.textContent ?? '';

  it('holds back a trailing word that may be growing into NO_REPLY', () => {
    for (const p of ['N', 'NO', 'NO_REP', 'NO_REPLY']) {
      render(during(p));
      expect(shown()).toBe('');
    }
    render(during('Looking. NO_RE'));
    expect(shown()).toBe('Looking. ');
  });

  it('shows it once it turns out to be something else', () => {
    render(during('Looking. NOTE'));
    expect(shown()).toBe('Looking. NOTE');
  });

  it('shows the owner\'s turn as it is', () => {
    render(feed([{ type: 'user', text: 'hi' }, { type: 'partial', text: 'NO' }]));
    expect(shown()).toBe('NO');
  });
});

describe('what comes after the run', () => {
  it('lines up a failure with its reason in words, and that the schedule was turned off', () => {
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, runEnded(due, { outcome: 'failed', reason: 'timeout', disabled: true })]));
    const line = container.querySelector('[data-chat-run-failed]')!;
    expect(line.textContent).toContain('The scheduled run at 9:00 failed (timed out)');
    expect(line.textContent).toContain('This schedule failed 5 times in a row, so it was turned off');
  });

  it('shows the failure line in Japanese', () => {
    useAppStore.setState({ language: 'ja' });
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, runEnded(due, { outcome: 'failed', reason: 'timeout', disabled: true })]));
    const line = container.querySelector('[data-chat-run-failed]')!;
    expect(line.textContent).toContain('9:00の定期実行は失敗しました（時間切れ）');
    expect(line.textContent).toContain('この予定は5回続けて失敗したのでオフにしました');
  });

  it('puts a card of what was refused after the turn, with the hint', () => {
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, text('Could not.'), runEnded(due, { outcome: 'denied', denials: [{ tool: 'Edit', target: 'SOUL.md' }, { tool: 'Bash', target: 'touch t.txt' }] })]));
    const card = container.querySelector('[data-chat-run-denied]')!;
    expect(card.textContent).toContain('Denied in the unattended run: Edit SOUL.md, Bash touch t.txt');
    expect(card.textContent).toContain('Ask in the chat');
    // After the reply.
    const bubble = container.querySelector('[data-chat-bubble="claude"]')!;
    expect(bubble.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('words a stop as a neutral line, not a failure', () => {
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, runEnded(due, { outcome: 'failed', reason: 'stopped' })]));
    expect(container.querySelector('[data-chat-run-failed]')).toBeNull();
    expect(container.querySelector('[data-chat-run-stopped]')!.textContent).toBe('Stopped the scheduled run at 9:00');
    useAppStore.setState({ language: 'ja' });
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, runEnded(due, { outcome: 'failed', reason: 'stopped' })]));
    expect(container.querySelector('[data-chat-run-stopped]')!.textContent).toBe('9:00の定期実行を止めました');
  });

  it('says nothing more for a run that went well', () => {
    const due = today('09:00');
    render(feed([runStarted(due), { type: 'user', text: marker(due) }, text('Report'), runEnded(due)]));
    expect(container.querySelector('[data-chat-run-failed]')).toBeNull();
    expect(container.querySelector('[data-chat-run-denied]')).toBeNull();
  });
});

describe('a message held for the run', () => {
  it('says it will be sent after the run, unlike a message that waits for a permission', () => {
    const due = today('09:00');
    const s = { ...feed([runStarted(due)]), queued: [{ text: 'hello', attachments: [], forRun: true as const }, { text: 'second', attachments: [] }] };
    render(s);
    const marks = [...container.querySelectorAll('[class*=queuedMark]')].map((m) => m.textContent);
    expect(marks).toEqual(['Will send after the scheduled run ends', 'Waiting to send']);
  });
});
