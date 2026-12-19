// @vitest-environment happy-dom
//
// A bot's look around in the timeline (docs/design.md §84): a divider, no bubble for serpiff's message, the same folded and failed lines as the other runs, the
// suggestions fence hidden from the reply and drawn as cards (Dismiss, Ask, and the dismissed ones from the server), and no cards outside a look around.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { type ChatState, chatReducer, initialChatState, type ServerEvent } from '../../lib/claudeChat';
import { useAppStore } from '../../store';
import { ChatTimeline } from './ChatTimeline';
import type { SuggestionsContext } from './SuggestionCards';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let dismissedOnServer: { title: string; ask: string }[];
const onAsk = vi.fn<(ask: string) => void>();

beforeEach(() => {
  useAppStore.setState({ language: 'en' });
  dismissedOnServer = [];
  apiGet.mockReset();
  apiPost.mockReset();
  onAsk.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/bots/5/look-around') return { enabled: true, every: 'weekdays_9_13', focus: 'x', last_at: null, last_outcome: null, last_suggestions: null, error: null, dismissed: dismissedOnServer };
    throw new Error(`unexpected GET ${path}`);
  });
  apiPost.mockResolvedValue(undefined);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = async (state: ChatState, over: Partial<SuggestionsContext> | null = {}) => {
  const suggestions = over === null ? undefined : { botId: 5, boxFilled: false, onAsk, ...over };
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(ChatTimeline, { state, onAnswer: vi.fn(), suggestions }))));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
};
const feed = (events: ServerEvent[], base: Partial<ChatState> = {}): ChatState =>
  events.reduce((s, event) => chatReducer(s, { type: 'server', event }), { ...initialChatState(), ready: true, ...base });
/** A history read from a transcript: nothing is going on. */
const settled = (events: ServerEvent[]): ChatState => ({ ...feed(events), busy: false });

const pad = (n: number) => String(n).padStart(2, '0');
const today = (hhmm: string) => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
};
const started = (due: string): ServerEvent => ({ type: 'scheduled_run', phase: 'started', trigger: 'look_around', due, manual: false });
const ended = (due: string, over: Partial<Extract<ServerEvent, { type: 'scheduled_run' }>> = {}): ServerEvent => ({ type: 'scheduled_run', phase: 'ended', trigger: 'look_around', due, manual: false, outcome: 'ok', ...over });
const message = (due: string, focus = 'Reviews asked of me.'): ServerEvent => ({
  type: 'user',
  text: `[serpiff look around · ${due}]\n\nYour owner asked you to look at this:\n${focus}\n\n---\nserpiff sent this on a look around; your owner is not watching this run.`,
});
const JSON_BODY = '[{"title":"Fix the CI of #1390","why":"A type error","ask":"Have a worker fix it."},{"title":"Answer alice","ask":"Draft a reply."}]';
const fence = `\`\`\`serpiff-suggestions\n${JSON_BODY}\n\`\`\``;
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const reply = (head: string, withFence = true): ServerEvent => ({
  type: 'assistant',
  message_id: 'm1',
  content: [{ type: 'text', markdown: withFence ? `${head}\n\n${fence}\n` : head, html: `<p>${head}</p>${withFence ? `\n<pre><code class="language-serpiff-suggestions">${escapeHtml(JSON_BODY)}\n</code></pre>\n` : ''}` }],
});
const dividers = () => [...container.querySelectorAll('[data-chat-run-divider]')];
const cards = () => [...container.querySelectorAll('[data-chat-suggestion]')];
const btn = (card: Element, attr: string) => card.querySelector(`[${attr}]`) as HTMLButtonElement | null;
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

describe('the run', () => {
  it('draws a divider, no bubble for serpiff\'s message, and the answer', async () => {
    const due = today('13:00');
    await render(feed([started(due), message(due), reply('Nothing urgent.', false), ended(due)]));
    expect(dividers()).toHaveLength(1);
    expect(dividers()[0].textContent).toBe('Look around, 13:00');
    expect(container.querySelectorAll('[data-chat-bubble="user"]')).toHaveLength(0);
    expect(container.textContent).not.toContain('serpiff sent this on a look around');
    expect(container.textContent).not.toContain('Reviews asked of me.');
    expect(container.textContent).toContain('Nothing urgent.');
    expect(cards()).toHaveLength(0);
  });

  it('says the day when it is not today, also from a transcript with no events', async () => {
    await render(feed([message('2026-11-27 13:00'), reply('Hi.', false)]));
    expect(dividers()[0].textContent).toMatch(/^Look around, .*27 13:00$/);
  });

  it('folds a run with nothing to report, and opens it', async () => {
    const due = today('13:00');
    await render(feed([started(due), message(due), { type: 'assistant', message_id: 'q', content: [{ type: 'text', markdown: 'NO_REPLY', html: '<p>NO_REPLY</p>' }] }, ended(due, { outcome: 'no_reply' })]));
    expect(dividers()[0].getAttribute('data-chat-run-divider')).toBe('quiet');
    expect(dividers()[0].textContent).toBe('Look around, 13:00: nothing to report');
    expect(container.querySelector('[data-chat-bubble]')).toBeNull();
  });

  it('draws a failure line and a stopped line', async () => {
    const due = today('13:00');
    await render(feed([started(due), message(due), ended(due, { outcome: 'failed', reason: 'timeout' })]));
    expect(container.querySelector('[data-chat-run-failed]')!.textContent).toContain('The look around of 13:00 failed');
    await render(feed([started(due), message(due), ended(due, { outcome: 'failed', reason: 'stopped' })]));
    expect(container.querySelector('[data-chat-run-stopped]')!.textContent).toBe('Stopped the look around of 13:00');
  });

  it('says the look around was turned off, not the schedule', async () => {
    const due = today('13:00');
    await render(feed([started(due), message(due), ended(due, { outcome: 'failed', reason: 'timeout', disabled: true })]));
    expect(container.textContent).toContain('Turned the look around off after 5 failures in a row');
    expect(container.textContent).not.toContain('schedule');
    await render(feed([started(due), message(due), reply('Hi.', false), ended(due, { disabled: true })]));
    expect(container.textContent).toContain('Turned the look around off after 5 failures in a row');
    useAppStore.setState({ language: 'ja' });
    await render(feed([started(due), message(due), ended(due, { outcome: 'failed', reason: 'timeout', disabled: true })]));
    expect(container.textContent).toContain('5回続けて失敗したので、見回りをオフにしました');
  });

  it('draws the end carried by a start of a look around as its own line', async () => {
    const due = today('13:00');
    const state = feed([{ type: 'started', resume: null, ends: [{ trigger: 'look_around', due, manual: false, outcome: 'failed', reason: 'timeout', after: null }] }, { type: 'history_unavailable' }]);
    await render(state);
    expect(container.querySelector('[data-chat-run-failed]')!.textContent).toContain('The look around of 13:00 failed');
  });

  it('words a message waiting for the run', async () => {
    const due = today('13:00');
    const state = feed([started(due), message(due)], { queued: [{ text: 'hi', attachments: [], forRun: true }] });
    await render(state);
    expect(container.textContent).toContain('Will send after the look around ends');
  });
});

describe('the suggestions', () => {
  const run = (extra: ServerEvent[] = [ended(today('13:00'))]) => feed([started(today('13:00')), message(today('13:00')), reply('Two things need you.'), ...extra]);

  it('hides the fence and draws a card each, with the why', async () => {
    await render(run());
    expect(container.textContent).toContain('Two things need you.');
    expect(container.textContent).not.toContain('serpiff-suggestions');
    expect(container.querySelector('pre')).toBeNull();
    expect(cards().map((c) => c.querySelector('div')!.textContent)).toEqual(['Fix the CI of #1390', 'Answer alice']);
    expect(cards()[0].textContent).toContain('Why: A type error');
    expect(cards()[1].textContent).not.toContain('Why');
  });

  it('draws them from a transcript without any run events', async () => {
    await render(settled([message(today('13:00')), reply('Two things need you.')]));
    expect(cards()).toHaveLength(2);
    expect(container.querySelector('pre')).toBeNull();
  });

  it('shows no cards while the run goes on, and still hides the fence', async () => {
    await render(feed([started(today('13:00')), message(today('13:00')), reply('Two things need you.')], { busy: true }));
    expect(cards()).toHaveLength(0);
    expect(container.querySelector('pre')).toBeNull();
  });

  it('holds back a half fence of the answer being written', async () => {
    const base = feed([started(today('13:00')), message(today('13:00'))], { busy: true });
    await render({ ...base, partial: 'Two things.\n\n```serpiff-sugg' });
    expect(container.textContent).toContain('Two things.');
    expect(container.textContent).not.toContain('```');
    await render({ ...base, partial: 'Two things.\n\n```serpiff-suggestions\n[{"title":"A' });
    expect(container.textContent).not.toContain('"title"');
  });

  it('shows the fence as it is in a failed run, and in other runs and ordinary replies', async () => {
    const due = today('13:00');
    await render(feed([started(due), message(due), reply('Two things.'), ended(due, { outcome: 'failed', reason: 'timeout' })]));
    expect(cards()).toHaveLength(0);
    expect(container.querySelector('pre')).not.toBeNull();
    const sched = today('09:00');
    await render(feed([{ type: 'scheduled_run', phase: 'started', trigger: 'schedule', schedule_id: 1, due: sched, manual: false }, { type: 'user', text: `[serpiff scheduled run · ${sched}]\nDo it.` }, reply('Done.'), { type: 'scheduled_run', phase: 'ended', trigger: 'schedule', schedule_id: 1, due: sched, manual: false, outcome: 'ok' }]));
    expect(cards()).toHaveLength(0);
    expect(container.querySelector('pre')).not.toBeNull();
    await render(feed([{ type: 'user', text: 'what now?' }, reply('Maybe this.')]));
    expect(cards()).toHaveLength(0);
    expect(container.querySelector('pre')).not.toBeNull();
  });

  it('draws only the first five valid ones', async () => {
    const many = JSON.stringify(Array.from({ length: 7 }, (_, n) => ({ title: `t${n}`, ask: `a${n}` })));
    const text = `Many.\n\n\`\`\`serpiff-suggestions\n${many}\n\`\`\``;
    await render(settled([message(today('13:00')), { type: 'assistant', message_id: 'm', content: [{ type: 'text', markdown: text, html: '<p>Many.</p>' }] }]));
    expect(cards()).toHaveLength(5);
  });

  it('shows the cards without buttons when there is no bot to act for', async () => {
    await render(run(), null);
    expect(cards()).toHaveLength(2);
    expect(container.querySelector('[data-suggestion-dismiss]')).toBeNull();
  });
});

describe('Dismiss', () => {
  const run = () => feed([started(today('13:00')), message(today('13:00')), reply('Two things need you.'), ended(today('13:00'))]);

  it('sends the title and ask as shown, then says it is dismissed and has no buttons', async () => {
    await render(run());
    await click(btn(cards()[0], 'data-suggestion-dismiss')!);
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/suggestions/dismiss', { title: 'Fix the CI of #1390', ask: 'Have a worker fix it.' });
    expect(cards()[0].getAttribute('data-chat-suggestion')).toBe('dismissed');
    expect(cards()[0].textContent).toContain('Dismissed');
    expect(btn(cards()[0], 'data-suggestion-ask')).toBeNull();
    expect(btn(cards()[1], 'data-suggestion-dismiss')).not.toBeNull();
  });

  it('draws the ones the server has as dismissed (after a restart or a re-read)', async () => {
    dismissedOnServer = [{ title: 'Answer alice', ask: 'Draft a reply.' }];
    await render(run());
    expect(cards().map((c) => c.getAttribute('data-chat-suggestion'))).toEqual(['open', 'dismissed']);
  });

  it('says why when it failed and keeps the buttons', async () => {
    apiPost.mockRejectedValue(new ApiError(500, 'boom'));
    await render(run());
    await click(btn(cards()[0], 'data-suggestion-dismiss')!);
    expect(cards()[0].querySelector('[data-suggestion-error]')!.textContent).toContain("Couldn't dismiss");
    expect(btn(cards()[0], 'data-suggestion-ask')).not.toBeNull();
  });
});

describe('Dismiss and a stale read', () => {
  it('is not undone by a read that was on its way', async () => {
    const state = feed([started(today('13:00')), message(today('13:00')), reply('Two things need you.'), ended(today('13:00'))]);
    await render(state);
    let land: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async () => new Promise((r) => (land = r)));
    void client.refetchQueries({ queryKey: ['bot-look-around', 5] });
    await click(btn(cards()[0], 'data-suggestion-dismiss')!);
    land({ enabled: true, every: 'weekdays_9_13', focus: 'x', last_at: null, last_outcome: null, last_suggestions: null, error: null, dismissed: [] });
    await click(container);
    expect(cards()[0].getAttribute('data-chat-suggestion')).toBe('dismissed');
    const data = client.getQueryData(['bot-look-around', 5]) as { dismissed: unknown[] } | undefined;
    expect(data?.dismissed).toEqual([{ title: 'Fix the CI of #1390', ask: 'Have a worker fix it.' }]);
  });
});

describe('two cards with the same title and ask', () => {
  const twin = '[{"title":"Same","why":"first","ask":"Do it."},{"title":"Same","why":"second","ask":"Do it."}]';
  const run = () => {
    const text = `Twice.\n\n\`\`\`serpiff-suggestions\n${twin}\n\`\`\``;
    return feed([started(today('13:00')), message(today('13:00')), { type: 'assistant', message_id: 'm', content: [{ type: 'text', markdown: text, html: '<p>Twice.</p>' }] }, ended(today('13:00'))]);
  };

  it('do not share the question about replacing, the note or the error of a failed dismissal', async () => {
    await render(run(), { boxFilled: true });
    expect(cards()).toHaveLength(2);
    await click(btn(cards()[1], 'data-suggestion-ask')!);
    expect(cards()[1].querySelector('[data-suggestion-replace]')).not.toBeNull();
    expect(cards()[0].querySelector('[data-suggestion-replace]')).toBeNull();
    apiPost.mockRejectedValue(new ApiError(500, 'boom'));
    await click(btn(cards()[0], 'data-suggestion-dismiss')!);
    expect(cards()[0].querySelector('[data-suggestion-error]')).not.toBeNull();
    expect(cards()[1].querySelector('[data-suggestion-error]')).toBeNull();
  });

  it('are dismissed together, as the server keeps one for the pair', async () => {
    await render(run());
    await click(btn(cards()[0], 'data-suggestion-dismiss')!);
    expect(cards().map((c) => c.getAttribute('data-chat-suggestion'))).toEqual(['dismissed', 'dismissed']);
  });
});

describe('Ask', () => {
  const run = () => feed([started(today('13:00')), message(today('13:00')), reply('Two things need you.'), ended(today('13:00'))]);

  it('puts the ask in the message box, not sending it', async () => {
    await render(run());
    await click(btn(cards()[0], 'data-suggestion-ask')!);
    expect(onAsk).toHaveBeenCalledWith('Have a worker fix it.');
    expect(cards()[0].querySelector('[data-suggestion-asked]')).not.toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('asks before replacing what is in the box, and replaces only when told to', async () => {
    await render(run(), { boxFilled: true });
    await click(btn(cards()[0], 'data-suggestion-ask')!);
    expect(onAsk).not.toHaveBeenCalled();
    const confirm = cards()[0].querySelector('[data-suggestion-replace]')!;
    expect(confirm.textContent).toContain('Replace the text in the message box');
    await click([...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!);
    expect(onAsk).not.toHaveBeenCalled();
    expect(btn(cards()[0], 'data-suggestion-ask')).not.toBeNull();
    await click(btn(cards()[0], 'data-suggestion-ask')!);
    await click([...cards()[0].querySelectorAll('button')].find((b) => b.textContent === 'Replace')!);
    expect(onAsk).toHaveBeenCalledWith('Have a worker fix it.');
  });

  it('keeps the question about replacing when the timeline is grouped again', async () => {
    const state = run();
    await render(state, { boxFilled: true });
    await click(btn(cards()[0], 'data-suggestion-ask')!);
    expect(cards()[0].querySelector('[data-suggestion-replace]')).not.toBeNull();
    // Anything that changes the items (here a new message) makes new card objects.
    await render({ ...state, items: [...state.items], partial: '' }, { boxFilled: true });
    expect(cards()[0].querySelector('[data-suggestion-replace]')).not.toBeNull();
    expect(cards()[1].querySelector('[data-suggestion-replace]')).toBeNull();
  });

  it('is in Japanese without spaces around English or numbers', async () => {
    useAppStore.setState({ language: 'ja' });
    await render(run());
    expect(dividers()[0].textContent).toBe('13:00の見回り');
    expect(cards()[0].textContent).toContain('理由：A type error');
    expect(cards()[0].textContent).toContain('却下');
    expect(cards()[0].textContent).toContain('頼む');
  });
});
