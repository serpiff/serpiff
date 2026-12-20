// @vitest-environment happy-dom
//
// The Look around dialog of a bot (docs/design.md §84): the form read from the server, Save's body, the focus's check, the last look in words, a read that does not
// replace an owner's edit (a field put back follows the server again), "Look around now" and its 409, and a bot that is gone.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { BotLookAround, BotRecord } from '../../api/types';
import { useAppStore } from '../../store';
import { LookAroundDialog } from './LookAroundDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT: BotRecord = {
  id: 5,
  name: 'triage-bot',
  folder: 'triage-bot',
  display: '~/serpiff/bots/triage-bot',
  created_at: '2026-11-25T09:00:00Z',
  chat_id: 50,
  title: '',
  claude: null,
  schedule_alert: false,
  schedules: 0,
  icon: null,
  color: null,
  avatar: null,
};

const FOCUS = 'Anything waiting on your owner.';
const off: BotLookAround = { enabled: false, every: 'weekdays_9_13', focus: FOCUS, last_at: null, last_outcome: null, last_suggestions: null, error: null, dismissed: [] };
const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);
const KEY = ['bot-look-around', 5];

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let server: BotLookAround;
const onClose = vi.fn();

beforeEach(() => {
  useAppStore.setState({ language: 'en' });
  server = { ...off };
  onClose.mockReset();
  apiGet.mockReset();
  apiPut.mockReset();
  apiPost.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/bots/5/look-around') return server;
    throw new Error(`unexpected GET ${path}`);
  });
  apiPut.mockImplementation(async (_path, body) => ({ ...off, ...(body as object) }));
  apiPost.mockResolvedValue({ started: true, due: '2026-11-28 13:00' });
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(LookAroundDialog, { bot: BOT, onClose })));
  });
  await settle();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

async function type(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function refetch() {
  await act(async () => {
    await client.refetchQueries({ queryKey: KEY });
  });
  await settle();
}

const dialog = () => document.querySelector('[role="dialog"]')!;
const enabled = () => dialog().querySelector('[data-look-enabled]') as HTMLInputElement;
const every = (e: string) => dialog().querySelector(`[data-look-every="${e}"]`) as HTMLInputElement;
const focus = () => dialog().querySelector('[data-look-focus]') as HTMLTextAreaElement;
const button = (text: string) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === text)! as HTMLButtonElement;
const last = () => dialog().querySelector('[data-look-last]')!.textContent;
async function submit() {
  await act(async () => {
    dialog().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

describe('the form', () => {
  it('shows what the server has, with the note', async () => {
    server = { ...off, enabled: true, every: 'weekdays_2h' };
    await mount();
    expect(dialog().textContent).toContain('Look around — triage-bot');
    expect(enabled().checked).toBe(true);
    expect([every('weekdays_9_13').checked, every('weekdays_9').checked, every('weekdays_2h').checked]).toEqual([false, false, true]);
    expect(focus().value).toBe(FOCUS);
    expect(dialog().textContent).toContain('Unattended runs only read. A suggestion only goes into your message box; you are the one who sends it.');
  });

  it('starts on weekdays at 9:00 and 13:00 when the server has no setting yet', async () => {
    await mount();
    expect(enabled().checked).toBe(false);
    expect(every('weekdays_9_13').checked).toBe(true);
  });

  it('is in Japanese without spaces around English or numbers', async () => {
    useAppStore.setState({ language: 'ja' });
    server = { ...off, enabled: true, last_at: new Date(2026, 10, 28, 13, 0).toISOString(), last_outcome: 'ok', last_suggestions: 2 };
    await mount();
    expect(dialog().textContent).toContain('triage-botの見回り');
    expect(dialog().textContent).toContain('無人の実行は読み取りだけです。提案は入力欄に入るだけで、送るのはあなたです。');
    expect(dialog().textContent).toContain('平日9:00と13:00');
    expect(dialog().textContent).toContain('平日9〜19時の2時間ごと');
    expect(last()).toBe('最後：提案2件（11/28 13:00）');
  });
});

describe('the default focus', () => {
  it('is the default sentence of the screen\'s language while the server has none, and turning on sends it', async () => {
    server = { ...off, focus: null };
    await mount();
    expect(focus().value).toContain('Anything waiting on your owner');
    expect(button('Save').disabled).toBe(true);
    await click(enabled());
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/look-around', { enabled: true, every: 'weekdays_9_13', focus: expect.stringContaining('Anything waiting on your owner') });
  });

  it('is in Japanese on a Japanese screen, and sent as it is', async () => {
    useAppStore.setState({ language: 'ja' });
    server = { ...off, focus: null };
    await mount();
    expect(focus().value).toBe('持ち主を待っているもの：持ち主に頼まれたレビュー、持ち主のPRの失敗したCI、持ち主への質問、持ち主が約束した続き');
    await click(enabled());
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/look-around', { enabled: true, every: 'weekdays_9_13', focus: '持ち主を待っているもの：持ち主に頼まれたレビュー、持ち主のPRの失敗したCI、持ち主への質問、持ち主が約束した続き' });
  });

  it('keeps what the owner wrote', async () => {
    server = { ...off, focus: 'Mine.' };
    await mount();
    expect(focus().value).toBe('Mine.');
  });
});

describe('the last look', () => {
  const at = new Date(2026, 10, 28, 13, 0).toISOString();
  it('says the number of suggestions, or how it ended', async () => {
    server = { ...off, last_at: at, last_outcome: 'ok', last_suggestions: 1 };
    await mount();
    expect(last()).toBe('Last: Nov 28 13:00, 1 suggestion');
    server = { ...off, last_at: at, last_outcome: 'ok', last_suggestions: 3 };
    await refetch();
    expect(last()).toBe('Last: Nov 28 13:00, 3 suggestions');
    server = { ...off, last_at: at, last_outcome: 'no_reply' };
    await refetch();
    expect(last()).toBe('Last: Nov 28 13:00, Nothing to report');
    server = { ...off, last_at: at, last_outcome: 'failed', error: 'timeout' };
    await refetch();
    expect(last()).toContain('Failed (timed out)');
    server = { ...off, last_at: at, last_outcome: 'skipped_busy' };
    await refetch();
    expect(last()).toContain('Skipped');
  });

  it('says it has not looked around yet', async () => {
    await mount();
    expect(last()).toBe("Hasn't looked around yet");
  });
});

describe('Save', () => {
  it('has nothing to save before an edit, and sends all three fields', async () => {
    await mount();
    expect(button('Save').disabled).toBe(true);
    await click(enabled());
    await click(every('weekdays_2h'));
    await type(focus(), 'Reviews asked of me.');
    expect(button('Save').disabled).toBe(false);
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/look-around', { enabled: true, every: 'weekdays_2h', focus: 'Reviews asked of me.' });
    expect(onClose).toHaveBeenCalled();
  });

  it('refuses an empty or too long focus, and counts from 800', async () => {
    await mount();
    await type(focus(), '   ');
    expect(button('Save').disabled).toBe(true);
    expect(dialog().querySelector('[data-look-problem]')!.textContent).toContain('Enter what to watch for.');
    await type(focus(), 'a'.repeat(801));
    expect(dialog().textContent).toContain('801/1000');
    expect(button('Save').disabled).toBe(false);
    await type(focus(), 'a'.repeat(1001));
    expect(button('Save').disabled).toBe(true);
    expect(dialog().querySelector('[data-look-problem]')!.textContent).toContain('1000');
    await submit();
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('says what the server refused and stays open', async () => {
    apiPut.mockRejectedValue(coded(400, 'the focus must not have control characters', 'invalid_bot'));
    await mount();
    await click(enabled());
    await submit();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('control characters');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes without saving on Cancel', async () => {
    await mount();
    await click(enabled());
    await click(button('Cancel'));
    expect(apiPut).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});

describe('what the server has, over time', () => {
  it('shows the fresh read, not an older one kept from an earlier opening', async () => {
    client.setQueryData(KEY, { ...off, enabled: true });
    server = { ...off, enabled: false, every: 'weekdays_9' };
    await mount();
    expect(enabled().checked).toBe(false);
    expect(every('weekdays_9').checked).toBe(true);
  });

  it('is read every 5 seconds without replacing an edit, and the rest follows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await mount();
      await click(enabled());
      server = { ...off, every: 'weekdays_9', focus: 'Changed elsewhere.' };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      await settle();
      expect(enabled().checked).toBe(true);
      expect(every('weekdays_9').checked).toBe(true);
      expect(focus().value).toBe('Changed elsewhere.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows the server again once a field is put back, and sends an untouched field with the value the server has now', async () => {
    await mount();
    await click(enabled());
    await click(enabled());
    server = { ...off, enabled: true };
    await refetch();
    expect(enabled().checked).toBe(true);
    expect(button('Save').disabled).toBe(true);
    await click(every('weekdays_2h'));
    server = { ...off, enabled: true, focus: 'Later text.' };
    await refetch();
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/look-around', { enabled: true, every: 'weekdays_2h', focus: 'Later text.' });
  });

  it('is not given the older data back by a read that was on its way while saving', async () => {
    await mount();
    await click(enabled());
    let land: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async () => new Promise((r) => (land = r)));
    void client.refetchQueries({ queryKey: KEY });
    await settle();
    await submit();
    land({ ...off });
    await settle();
    expect((client.getQueryData(KEY) as BotLookAround).enabled).toBe(true);
  });
});

describe('the row\'s warning', () => {
  const seen = () => apiPost.mock.calls.filter(([p]) => p === '/api/bots/5/schedules/seen').length;

  it('goes when the dialog is opened, and again when it is closed', async () => {
    await mount();
    expect(seen()).toBe(1);
    await click(button('Cancel'));
    expect(seen()).toBe(2);
    expect(onClose).toHaveBeenCalled();
  });

  it('is told once more when it is saved', async () => {
    await mount();
    await click(enabled());
    await submit();
    expect(seen()).toBe(2);
    expect(onClose).toHaveBeenCalled();
  });
});

describe('Look around now', () => {
  it('starts a run and says so', async () => {
    await mount();
    await click(button('Look around now'));
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/look-around/run', undefined);
    expect(dialog().querySelector('[data-look-run-line]')!.textContent).toBe('Started looking around.');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says the bot is busy on 409 bot_busy', async () => {
    apiPost.mockRejectedValue(coded(409, 'busy', 'bot_busy'));
    await mount();
    await click(button('Look around now'));
    expect(dialog().querySelector('[data-look-run-line]')!.textContent).toContain('another run is going');
  });
});

describe('a bot that is gone', () => {
  it('closes when the bot is not found on reading, on saving and on running', async () => {
    apiGet.mockRejectedValue(coded(404, 'no bot', 'no_such_bot'));
    await mount();
    expect(onClose).toHaveBeenCalled();
    onClose.mockReset();
    apiGet.mockImplementation(async () => server);
    apiPut.mockRejectedValue(coded(404, 'no bot', 'no_such_bot'));
    apiPost.mockRejectedValue(coded(404, 'no bot', 'no_such_bot'));
    await refetch();
    await click(enabled());
    await submit();
    expect(onClose).toHaveBeenCalled();
    onClose.mockReset();
    await click(button('Look around now'));
    expect(onClose).toHaveBeenCalled();
  });
});
