// @vitest-environment happy-dom
//
// The GitHub dialog of a bot (docs/design.md §81): the form read from the server, the repositories, Save's check and its body, the last look and its
// error, a reread that does not clobber an edit, and a bot that is gone.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { BotGithub, BotRecord, RepoRecord } from '../../api/types';
import { useAppStore } from '../../store';
import { GithubDialog } from './GithubDialog';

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

const repo = (id: number, name: string) => ({ id, owner: 'noi', name, path: `/dev/${name}` }) as RepoRecord;
const REPOS = [repo(1, 'serpiff'), repo(2, 'serpiff-examples')];
const off: BotGithub = { review_requested: false, ci_failed: false, ci_passed: false, comment: false, repos: 'all', checked_at: null, error: null };
const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let server: BotGithub;
const onClose = vi.fn();

beforeEach(() => {
  useAppStore.setState({ language: 'en' });
  server = { ...off };
  onClose.mockReset();
  apiGet.mockReset();
  apiPut.mockReset();
  apiPost.mockReset();
  apiPost.mockResolvedValue(undefined);
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/bots/5/github') return server;
    if (path === '/api/repos') return REPOS;
    throw new Error(`unexpected GET ${path}`);
  });
  apiPut.mockImplementation(async (_path, body) => ({ ...(body as object), checked_at: null, error: null }));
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
    root.render(createElement(QueryClientProvider, { client }, createElement(GithubDialog, { bot: BOT, onClose })));
  });
  await settle();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

const dialog = () => document.querySelector('[role="dialog"]')!;
const kind = (k: string) => dialog().querySelector(`[data-github-kind="${k}"]`) as HTMLInputElement;
const scope = (s: string) => dialog().querySelector(`[data-github-scope="${s}"]`) as HTMLInputElement;
const repoBox = (id: number) => dialog().querySelector(`[data-github-repo="${id}"]`) as HTMLInputElement;
const button = (text: string) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === text)!;
const saveButton = () => button('Save') as HTMLButtonElement;
async function submit() {
  await act(async () => {
    dialog().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

describe('the form', () => {
  it('shows what the server has: four kinds and all repositories', async () => {
    server = { ...off, ci_failed: true, comment: true };
    await mount();
    expect(dialog().textContent).toContain('GitHub — triage-bot');
    expect(['review_requested', 'ci_failed', 'ci_passed', 'comment'].map((k) => kind(k).checked)).toEqual([false, true, false, true]);
    expect(scope('all').checked).toBe(true);
    expect(dialog().querySelector('[data-github-repo]')).toBeNull();
    expect(dialog().textContent).toContain('The text of comments reaches the bot. Unattended runs only read.');
  });

  it('lists the registered repositories under "Choose", with the chosen ones checked', async () => {
    server = { ...off, comment: true, repos: [2] };
    await mount();
    expect(scope('selected').checked).toBe(true);
    expect([repoBox(1).checked, repoBox(2).checked]).toEqual([false, true]);
    expect(repoBox(1).closest('label')!.textContent).toBe('noi/serpiff');
  });

  it('shows "Choose" with nothing checked when every chosen repository was deregistered, and Save is off', async () => {
    server = { ...off, ci_passed: true, repos: [] };
    await mount();
    expect(scope('selected').checked).toBe(true);
    expect([repoBox(1).checked, repoBox(2).checked]).toEqual([false, false]);
    expect(saveButton().disabled).toBe(true);
    expect(dialog().textContent).toContain('Choose at least one repository.');
    await click(repoBox(2));
    expect(saveButton().disabled).toBe(false);
  });

  it('is in Japanese without spaces around English or numbers', async () => {
    useAppStore.setState({ language: 'ja' });
    server = { ...off, comment: true, checked_at: new Date().toISOString() };
    await mount();
    expect(dialog().textContent).toContain('自分のPRのCIが失敗したとき');
    expect(dialog().textContent).toContain('コメントの本文がbotに届きます。無人の実行は読み取りだけです。');
    expect(dialog().textContent).toMatch(/最後の確認：\d\d:\d\d/);
  });
});

describe('Save', () => {
  it('sends the whole setting, "all" as the word, and closes', async () => {
    await mount();
    await click(kind('review_requested'));
    await click(kind('ci_failed'));
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/github', { review_requested: true, ci_failed: true, ci_passed: false, comment: false, repos: 'all' });
    expect(onClose).toHaveBeenCalled();
  });

  it('sends the chosen repository ids', async () => {
    await mount();
    await click(kind('comment'));
    await click(scope('selected'));
    expect(saveButton().disabled).toBe(true);
    await submit();
    expect(apiPut).not.toHaveBeenCalled();
    await click(repoBox(1));
    expect(saveButton().disabled).toBe(false);
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/github', { review_requested: false, ci_failed: false, ci_passed: false, comment: true, repos: [1] });
  });

  it('can turn everything off while "Choose" has nothing', async () => {
    server = { ...off, comment: true, repos: [] };
    await mount();
    await click(kind('comment'));
    expect(saveButton().disabled).toBe(false);
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/github', { ...off, repos: [], checked_at: undefined, error: undefined });
  });

  it('says what the server refused and stays open', async () => {
    apiPut.mockRejectedValue(coded(400, 'unknown repository', 'invalid_bot'));
    await mount();
    await click(kind('ci_passed'));
    await submit();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('unknown repository');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes without saving on Cancel', async () => {
    await mount();
    await click(kind('ci_passed'));
    await click(button('Cancel'));
    expect(apiPut).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});

describe('the last look', () => {
  it('shows its time and the error, and not the time before the first look', async () => {
    server = { ...off, ci_failed: true, checked_at: new Date(2026, 10, 28, 20, 12).toISOString(), error: 'GitHub answered with noi/new-name, which is not a registered repository (renamed or transferred?)' };
    // The time-only form is for a look made today, so the clock is fixed to that day.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 28, 21, 0));
    try {
      await mount();
      expect(dialog().querySelector('[data-github-checked]')!.textContent).toBe('Last checked 20:12');
      expect(dialog().querySelector('[data-github-error]')!.textContent).toContain('noi/new-name');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says it was not checked yet while a kind is on, and nothing while all are off', async () => {
    server = { ...off, comment: true };
    await mount();
    expect(dialog().querySelector('[data-github-checked]')!.textContent).toBe('Not checked yet');
    await click(kind('comment'));
    expect(dialog().querySelector('[data-github-checked]')).toBeNull();
  });

  it('is read again without replacing the owner\'s edit, and the rest follows it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await mount();
      await click(kind('ci_failed'));
      server = { ...off, comment: true, checked_at: new Date(2026, 10, 28, 20, 30).toISOString(), error: 'later' };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      await settle();
      expect(kind('ci_failed').checked).toBe(true);
      // The field that was not touched follows the server.
      expect(kind('comment').checked).toBe(true);
      expect(dialog().querySelector('[data-github-error]')!.textContent).toContain('later');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a bot that is gone', () => {
  it('closes when the bot is not found on reading', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return REPOS;
      throw coded(404, 'no bot', 'no_such_bot');
    });
    await mount();
    expect(onClose).toHaveBeenCalled();
  });

  it('closes when the bot is gone on saving', async () => {
    apiPut.mockRejectedValue(coded(404, 'no bot', 'no_such_bot'));
    await mount();
    await click(kind('ci_passed'));
    await submit();
    expect(onClose).toHaveBeenCalled();
  });
});

describe('what the server has, over time', () => {
  it('shows the fresh read, not an older one kept from an earlier opening, while nothing is edited', async () => {
    client.setQueryData(['bot-github', 5], { ...off, comment: true });
    server = { ...off, ci_failed: true };
    await mount();
    expect(kind('comment').checked).toBe(false);
    expect(kind('ci_failed').checked).toBe(true);
  });

  it('follows a later read until the owner edits, and then keeps the edit', async () => {
    await mount();
    server = { ...off, comment: true };
    await act(async () => {
      await client.refetchQueries({ queryKey: ['bot-github', 5] });
    });
    await settle();
    expect(kind('comment').checked).toBe(true);
    await click(kind('ci_passed'));
    server = { ...off, review_requested: true };
    await act(async () => {
      await client.refetchQueries({ queryKey: ['bot-github', 5] });
    });
    expect(kind('ci_passed').checked).toBe(true);
    expect(kind('review_requested').checked).toBe(false);
  });

  it('has nothing to save before an edit', async () => {
    await mount();
    expect(saveButton().disabled).toBe(true);
    await submit();
    expect(apiPut).not.toHaveBeenCalled();
    await click(kind('comment'));
    expect(saveButton().disabled).toBe(false);
    await click(kind('comment'));
    expect(saveButton().disabled).toBe(true);
  });

  it('is not given the older data back by a read that was on its way while saving', async () => {
    await mount();
    await click(kind('comment'));
    let land: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/bots/5/github') return new Promise((r) => (land = r));
      return REPOS;
    });
    void client.refetchQueries({ queryKey: ['bot-github', 5] });
    await settle();
    await submit();
    land({ ...off });
    await settle();
    expect((client.getQueryData(['bot-github', 5]) as BotGithub).comment).toBe(true);
  });
});

describe('a field put back, and one left alone', () => {
  const refetch = async () => {
    await act(async () => {
      await client.refetchQueries({ queryKey: ['bot-github', 5] });
    });
    await settle();
  };

  it('follows the server again once it is put back, and Save stays off', async () => {
    await mount();
    await click(kind('comment'));
    await click(kind('comment'));
    server = { ...off, comment: true };
    await refetch();
    expect(kind('comment').checked).toBe(true);
    expect(saveButton().disabled).toBe(true);
  });

  it('sends a field the owner did not touch with the value the server has now', async () => {
    await mount();
    await click(kind('ci_failed'));
    server = { ...off, comment: true };
    await refetch();
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/github', { review_requested: false, ci_failed: true, ci_passed: false, comment: true, repos: 'all' });
  });

  it('keeps the repositories chosen behind "all"', async () => {
    await mount();
    await click(kind('comment'));
    await click(scope('selected'));
    await click(repoBox(2));
    await click(scope('all'));
    await click(scope('selected'));
    expect(repoBox(2).checked).toBe(true);
  });
});

describe('the row\'s warning', () => {
  it('is told the setting was seen when the dialog opens and when it closes', async () => {
    await mount();
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/schedules/seen', undefined);
    expect(apiPost).toHaveBeenCalledTimes(1);
    await click(button('Cancel'));
    expect(apiPost).toHaveBeenCalledTimes(2);
  });
});

describe('the registered repositories', () => {
  it('can be left unread when "all" is saved, and "choose" says they could not be read', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/bots/5/github') return server;
      throw new Error('boom');
    });
    await mount();
    await click(kind('comment'));
    expect(saveButton().disabled).toBe(false);
    await submit();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/github', { ...off, comment: true, repos: 'all', checked_at: undefined, error: undefined });
  });

  it('says so under "choose" and holds Save back', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/bots/5/github') return server;
      throw new Error('boom');
    });
    await mount();
    await click(kind('comment'));
    await click(scope('selected'));
    expect(dialog().querySelector('[data-github-repos-error]')!.textContent).toBe('Could not read the registered repositories.');
    expect(saveButton().disabled).toBe(true);
  });
});
