// @vitest-environment happy-dom
//
// The Memory dialog of a bot (docs/design.md §84): the files and their view, an edit that a read does not clobber, Save's base, a conflict with both ways out, Delete, the tidy-up tab
// (the switch, "tidy now", the last result), the history and its restore, and the row's warning.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { BotMemory, BotMemoryVersion, BotRecord } from '../../api/types';
import { useAppStore } from '../../store';
import { MemoryDialog } from './MemoryDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiDelete: (path: string, body?: unknown) => apiDelete(path, body),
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

const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);
const file = (path: string, content: string, hash: string) => ({ path, content, hash, too_large: false, link: false });
const tidyOff = { enabled: true, last_at: null, last_outcome: null, error: null, running: false, off_by_failures: false } as const;
const memory = (over: Partial<BotMemory> = {}): BotMemory => ({
  files: [file('SOUL.md', '# Soul\n', 's1'), file('MEMORY.md', '# Memory\n- 2026-11-20 a\n', 'm1'), file('memory/ci.md', '- 2026-11-21 ci\n', 'c1'), file('memory/notes/x.md', 'x\n', 'x1')],
  tidy: { ...tidyOff },
  ...over,
});
const version = (over: Partial<BotMemoryVersion>): BotMemoryVersion => ({ id: 1, kind: 'tidy', at: new Date(2026, 10, 28, 4, 2).toISOString(), path: null, lines_before: 13, lines_after: 8, removed: [], changed_since: false, ...over });

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let server: BotMemory;
let versions: BotMemoryVersion[];
const onClose = vi.fn();

beforeEach(() => {
  useAppStore.setState({ language: 'en' });
  server = memory();
  versions = [];
  onClose.mockReset();
  for (const f of [apiGet, apiPut, apiPost, apiDelete]) f.mockReset();
  apiPost.mockResolvedValue(undefined);
  apiDelete.mockResolvedValue(undefined);
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/bots/5/memory') return server;
    if (path === '/api/bots/5/memory/versions') return versions;
    throw new Error(`unexpected GET ${path}`);
  });
  apiPut.mockImplementation(async (path, body) => {
    if (path.endsWith('/memory/tidy')) return { ...tidyOff, enabled: (body as { enabled: boolean }).enabled };
    return { hash: 'new' };
  });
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

async function mount(bot: BotRecord = BOT) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(MemoryDialog, { bot, onClose })));
  });
  await settle();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

async function refetch() {
  await act(async () => {
    await client.refetchQueries({ queryKey: ['bot-memory', 5] });
  });
  await settle();
}

const dialog = () => document.querySelector('[role="dialog"]')!;
const button = (text: string) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === text)! as HTMLButtonElement;
const fileButton = (path: string) => dialog().querySelector(`[data-memory-file="${path}"]`)!;
const editor = () => dialog().querySelector('textarea') as HTMLTextAreaElement;
const content = () => dialog().querySelector('[data-memory-content]')?.textContent;
const tab = (name: string) => [...dialog().querySelectorAll('[role="tab"]')].find((b) => b.textContent === name)!;

async function type(text: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(editor(), text);
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('the files', () => {
  it('lists SOUL.md, MEMORY.md and what is under memory/, and shows MEMORY.md first', async () => {
    await mount();
    expect(dialog().textContent).toContain('Memory — triage-bot');
    expect([...dialog().querySelectorAll('[data-memory-file]')].map((b) => b.getAttribute('data-memory-file'))).toEqual(['SOUL.md', 'MEMORY.md', 'memory/ci.md', 'memory/notes/x.md']);
    expect(fileButton('memory/notes/x.md').textContent).toBe('notes/x.md');
    expect(content()).toContain('- 2026-11-20 a');
    await click(fileButton('SOUL.md'));
    expect(content()).toBe('# Soul\n');
  });

  it('shows no content for a link or a file that is too large, and offers Open folder', async () => {
    server = memory({ files: [file('MEMORY.md', 'x', 'm1'), { path: 'SOUL.md', content: null, hash: '', too_large: true, link: false }, { path: 'memory/l.md', content: null, hash: '', too_large: false, link: true }] });
    await mount();
    await click(fileButton('SOUL.md'));
    expect(dialog().querySelector('[data-memory-nocontent]')!.textContent).toContain('256KB');
    expect(button('Edit')).toBeUndefined();
    await click(button('Open folder'));
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/open-folder', undefined);
    await click(fileButton('memory/l.md'));
    expect(dialog().querySelector('[data-memory-nocontent]')!.textContent).toContain('link');
  });

  it('is read again every 5 seconds while not editing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await mount();
      server = memory({ files: [file('MEMORY.md', 'changed\n', 'm2')] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      await settle();
      expect(content()).toBe('changed\n');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows nothing from a read kept from an earlier opening while the fresh one is on its way', async () => {
    client.setQueryData(['bot-memory', 5], memory({ files: [file('MEMORY.md', 'old\n', 'old')] }));
    await new Promise((r) => setTimeout(r, 5));
    apiGet.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(content()).toBeUndefined();
    expect(dialog().textContent).toContain('Loading…');
    expect(button('Edit')).toBeUndefined();
  });

  it('shows the fresh read over the kept one when it arrives', async () => {
    client.setQueryData(['bot-memory', 5], memory({ files: [file('MEMORY.md', 'old\n', 'old')] }));
    await new Promise((r) => setTimeout(r, 5));
    await mount();
    expect(content()).toContain('2026-11-20');
  });

  it('is in Japanese without spaces around English', async () => {
    useAppStore.setState({ language: 'ja' });
    await mount();
    expect(dialog().textContent).toContain('triage-botの記憶');
    expect(tab('SOULと記憶')).toBeDefined();
    expect(tab('整理')).toBeDefined();
  });
});

describe('Edit and Save', () => {
  it('saves with the hash the edit began from, and shows the new content', async () => {
    await mount();
    await click(button('Edit'));
    await type('# Memory\n- new\n');
    apiPut.mockImplementationOnce(async () => {
      server = memory({ files: [file('MEMORY.md', '# Memory\n- new\n', 'new')] });
      return { hash: 'new' };
    });
    await click(button('Save'));
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/memory/file', { path: 'MEMORY.md', content: '# Memory\n- new\n', base: 'm1' });
    expect(editor()).toBeNull();
    expect(content()).toBe('# Memory\n- new\n');
  });

  it('keeps what is typed when the file is read again, and says it changed on disk', async () => {
    await mount();
    await click(button('Edit'));
    await type('my text');
    server = memory({ files: [file('MEMORY.md', 'from disk\n', 'm2')] });
    await refetch();
    expect(editor().value).toBe('my text');
    expect(dialog().querySelector('[data-memory-changed]')!.textContent).toContain('Changed on disk');
    // Save is held back until the owner chooses; Overwrite names what is on disk now.
    expect(button('Save').disabled).toBe(true);
    await click(button('Overwrite'));
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/memory/file', { path: 'MEMORY.md', content: 'my text', base: 'm2' });
    expect(editor()).toBeNull();
  });

  it('does not say changed while the file is what the edit began from, and Cancel drops the edit', async () => {
    await mount();
    await click(button('Edit'));
    await type('x');
    await refetch();
    expect(dialog().querySelector('[data-memory-changed]')).toBeNull();
    await click(button('Cancel'));
    expect(editor()).toBeNull();
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('on 409 memory_changed shows the band; Reload drops the edit and shows what is on disk', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(409, 'changed', 'memory_changed'));
    server = memory({ files: [file('MEMORY.md', 'theirs\n', 'm2')] });
    await click(button('Save'));
    expect(dialog().querySelector('[data-memory-changed]')).not.toBeNull();
    expect(editor().value).toBe('mine');
    await click(button('Reload'));
    expect(editor()).toBeNull();
    expect(content()).toBe('theirs\n');
  });

  it('on 409 memory_changed, Overwrite saves again with the new hash', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(409, 'changed', 'memory_changed'));
    server = memory({ files: [file('MEMORY.md', 'theirs\n', 'm2')] });
    await click(button('Save'));
    await click(button('Overwrite'));
    expect(apiPut).toHaveBeenLastCalledWith('/api/bots/5/memory/file', { path: 'MEMORY.md', content: 'mine', base: 'm2' });
    expect(editor()).toBeNull();
  });

  it('says too large (413) and stays editing', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(413, 'big', 'memory_too_large'));
    await click(button('Save'));
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('too big');
    expect(editor().value).toBe('mine');
  });

  it('says what the server refused for the path (400)', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(400, 'is a link', 'invalid_memory_path'));
    await click(button('Save'));
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('is a link');
  });

  it('says the folder is missing (409 bot_folder_missing)', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(409, 'gone', 'bot_folder_missing'));
    await click(button('Save'));
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('folder is missing');
  });

  it('asks before leaving an unsaved edit: by closing and by choosing another file', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    await click(fileButton('SOUL.md'));
    expect(dialog().querySelector('[data-memory-discard]')).not.toBeNull();
    await click(button('Keep editing'));
    expect(editor().value).toBe('mine');
    await click(dialog().querySelector('[aria-label="Close"]') ?? button('✕'));
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog().querySelector('[data-memory-discard]')).not.toBeNull();
    await click(button('Discard'));
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps an unsaved edit when the open file is chosen again', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    await click(fileButton('MEMORY.md'));
    expect(editor().value).toBe('mine');
    expect(dialog().querySelector('[data-memory-discard]')).toBeNull();
  });

  it('holds Overwrite back until the file is read again after a 409, and says when that read fails', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(409, 'changed', 'memory_changed'));
    let land: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/bots/5/memory') return new Promise((r) => (land = r));
      return versions;
    });
    await click(button('Save'));
    expect(button('Overwrite').disabled).toBe(true);
    await act(async () => {
      land(memory({ files: [file('MEMORY.md', 'theirs\n', 'm2')] }));
    });
    await settle();
    expect(button('Overwrite').disabled).toBe(false);
    // A second 409 waits for a read of its own, and a failed read is said, not papered over with the old hash.
    apiPut.mockRejectedValueOnce(coded(409, 'changed', 'memory_changed'));
    apiGet.mockImplementation(async () => {
      throw new Error('HTTP 500');
    });
    await new Promise((r) => setTimeout(r, 5));
    await click(button('Overwrite'));
    expect(button('Overwrite').disabled).toBe(true);
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('HTTP 500');
    // The next read that succeeds (the 5-second one) lets the owner overwrite: the typed text is not stuck.
    apiGet.mockImplementation(async (path) => (path === '/api/bots/5/memory' ? memory({ files: [file('MEMORY.md', 'theirs 3\n', 'm3')] }) : versions));
    await refetch();
    expect(button('Overwrite').disabled).toBe(false);
    await click(button('Overwrite'));
    expect(apiPut).toHaveBeenLastCalledWith('/api/bots/5/memory/file', { path: 'MEMORY.md', content: 'mine', base: 'm3' });
  });

  it('stops saying the read failed once a read succeeds', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(409, 'changed', 'memory_changed'));
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/bots/5/memory') throw new Error('HTTP 500');
      return versions;
    });
    await click(button('Save'));
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('HTTP 500');
    apiGet.mockImplementation(async (path) => (path === '/api/bots/5/memory' ? memory({ files: [file('MEMORY.md', 'theirs\n', 'm2')] }) : versions));
    await refetch();
    expect(dialog().querySelector('[data-memory-error]')).toBeNull();
    expect(button('Overwrite').disabled).toBe(false);
  });

  it('does not ask when nothing was typed', async () => {
    await mount();
    await click(button('Edit'));
    await click(fileButton('SOUL.md'));
    expect(dialog().querySelector('[data-memory-discard]')).toBeNull();
    expect(content()).toBe('# Soul\n');
  });
});

describe('Delete', () => {
  it('is only for files under memory/, asks, and sends the hash that was shown', async () => {
    await mount();
    expect(button('Delete')).toBeUndefined();
    await click(fileButton('memory/ci.md'));
    await click(button('Delete'));
    expect(dialog().querySelector('[data-memory-delete]')!.textContent).toContain('memory/ci.md');
    expect(apiDelete).not.toHaveBeenCalled();
    server = memory({ files: [file('MEMORY.md', 'x', 'm1')] });
    await click(dialog().querySelector('[data-memory-delete] button')!);
    expect(apiDelete).toHaveBeenCalledWith('/api/bots/5/memory/file', { path: 'memory/ci.md', base: 'c1' });
    expect(fileButton('memory/ci.md')).toBeNull();
  });

  it('does not pull the owner back to MEMORY.md, or show an error, when the answer is about a file left meanwhile', async () => {
    await mount();
    await click(fileButton('memory/ci.md'));
    await click(button('Delete'));
    let finish: (ok: boolean) => void = () => {};
    apiDelete.mockImplementationOnce(() => new Promise((res, rej) => (finish = (ok) => (ok ? res(undefined) : rej(new Error('HTTP 500'))))));
    await click(dialog().querySelector('[data-memory-delete] button')!);
    await click(fileButton('SOUL.md'));
    await act(async () => finish(true));
    await settle();
    expect(content()).toBe('# Soul\n');

    await click(fileButton('memory/notes/x.md'));
    await click(button('Delete'));
    apiDelete.mockImplementationOnce(() => new Promise((res, rej) => (finish = (ok) => (ok ? res(undefined) : rej(new Error('HTTP 500'))))));
    await click(dialog().querySelector('[data-memory-delete] button')!);
    await click(fileButton('SOUL.md'));
    await act(async () => finish(false));
    await settle();
    expect(dialog().querySelector('[data-memory-error]')).toBeNull();
  });

  it('closes the confirmation when the file is gone on the next read', async () => {
    await mount();
    await click(fileButton('memory/ci.md'));
    await click(button('Delete'));
    expect(dialog().querySelector('[data-memory-delete]')).not.toBeNull();
    server = memory({ files: [file('MEMORY.md', 'x', 'm1')] });
    await refetch();
    expect(dialog().querySelector('[data-memory-delete]')).toBeNull();
  });

  it('says the file changed on a 409', async () => {
    await mount();
    await click(fileButton('memory/ci.md'));
    await click(button('Delete'));
    apiDelete.mockRejectedValueOnce(coded(409, 'changed', 'memory_changed'));
    await click(dialog().querySelector('[data-memory-delete] button')!);
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('changed on disk');
    expect(fileButton('memory/ci.md')).not.toBeNull();
  });
});

describe('the tidy-up tab', () => {
  it('turns the daily tidy-up on and off', async () => {
    await mount();
    await click(tab('Tidy-up'));
    const box = dialog().querySelector('[data-memory-tidy-enabled]') as HTMLInputElement;
    expect(box.checked).toBe(true);
    // The server has what the switch sets by the time it is read again.
    server = memory({ tidy: { ...tidyOff, enabled: false } });
    await click(box);
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/memory/tidy', { enabled: false });
    expect((dialog().querySelector('[data-memory-tidy-enabled]') as HTMLInputElement).checked).toBe(false);
  });

  it('is not put back by a read that was on its way when the switch was changed', async () => {
    await mount();
    await click(tab('Tidy-up'));
    // A read starts (as the 5-second one does) and lands after the answer of the switch with what it was before.
    let land: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => (path === '/api/bots/5/memory' ? new Promise((r) => (land = r)) : versions));
    void client.refetchQueries({ queryKey: ['bot-memory', 5] });
    await settle();
    server = memory({ tidy: { ...tidyOff, enabled: false } });
    apiGet.mockImplementation(async (path) => (path === '/api/bots/5/memory' ? server : versions));
    await click(dialog().querySelector('[data-memory-tidy-enabled]')!);
    await act(async () => land(memory()));
    await settle();
    expect((dialog().querySelector('[data-memory-tidy-enabled]') as HTMLInputElement).checked).toBe(false);
    expect((client.getQueryData(['bot-memory', 5]) as BotMemory).tidy.enabled).toBe(false);
  });

  it('tidies now, and is disabled while one runs', async () => {
    await mount();
    await click(tab('Tidy-up'));
    await click(button('Tidy up now'));
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/memory/tidy', undefined);
    server = memory({ tidy: { ...tidyOff, running: true } });
    await refetch();
    expect(button('Tidying up…').disabled).toBe(true);
  });

  it('cannot be pressed again right after it started, before the next read says so', async () => {
    await mount();
    await click(tab('Tidy-up'));
    // The read after the start never lands: only what the start itself wrote into the cache keeps the button off.
    apiPost.mockImplementationOnce(async () => {
      apiGet.mockImplementation(async (path) => (path === '/api/bots/5/memory' ? new Promise(() => {}) : versions));
      return { started: true };
    });
    await click(button('Tidy up now'));
    expect(button('Tidying up…').disabled).toBe(true);
    await click(button('Tidying up…'));
    expect(apiPost.mock.calls.filter(([p]) => p === '/api/bots/5/memory/tidy')).toHaveLength(1);
  });

  it('does not take a tidy-up switch for a read of the files: Overwrite still waits for its own read after a conflict', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockImplementation(async (path, body) => {
      if (path.endsWith('/memory/tidy')) return { ...tidyOff, enabled: (body as { enabled: boolean }).enabled };
      throw coded(409, 'changed', 'memory_changed');
    });
    // The read after the conflict does not land.
    apiGet.mockImplementation(async (path) => (path === '/api/bots/5/memory' ? new Promise(() => {}) : versions));
    await click(button('Save'));
    expect(button('Overwrite').disabled).toBe(true);
    await click(tab('Tidy-up'));
    await click(dialog().querySelector('[data-memory-tidy-enabled]')!);
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/memory/tidy', { enabled: false });
    await click(tab('Soul & memory'));
    expect(button('Overwrite').disabled).toBe(true);
  });

  it('says a tidy-up is running on 409 memory_tidying', async () => {
    await mount();
    await click(tab('Tidy-up'));
    apiPost.mockRejectedValueOnce(coded(409, 'running', 'memory_tidying'));
    await click(button('Tidy up now'));
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('already running');
  });

  it('shows how the last one ended, with the error when it failed', async () => {
    server = memory({ tidy: { enabled: true, last_at: new Date(2026, 10, 28, 4, 2).toISOString(), last_outcome: 'failed', error: 'timed out', running: false, off_by_failures: false } });
    await mount();
    await click(tab('Tidy-up'));
    expect(dialog().querySelector('[data-memory-last]')!.textContent).toMatch(/^Last: (04:02|11\/28 04:02|Nov 28 04:02) failed \(timed out\)$/);
  });

  it('says a failure in Japanese with one colon only', async () => {
    useAppStore.setState({ language: 'ja' });
    server = memory({ tidy: { enabled: true, last_at: new Date(2026, 10, 28, 4, 2).toISOString(), last_outcome: 'failed', error: 'timed out', running: false, off_by_failures: false } });
    await mount();
    await click(tab('整理'));
    expect(dialog().querySelector('[data-memory-last]')!.textContent).toMatch(/^最後：失敗しました。timed out（(04:02|11\/28 04:02)）$/);
  });

  it('says the last result in Japanese without a space after the number', async () => {
    useAppStore.setState({ language: 'ja' });
    server = memory({ tidy: { enabled: true, last_at: new Date(2026, 10, 28, 4, 2).toISOString(), last_outcome: 'tidied', error: null, running: false, off_by_failures: false } });
    await mount();
    expect(dialog().textContent).toContain('triage-botの記憶');
    expect(tab('SOULと記憶')).toBeDefined();
    await click(tab('整理'));
    expect(dialog().querySelector('[data-memory-last]')!.textContent).toMatch(/^最後：整理しました（(04:02|11\/28 04:02)）$/);
  });

  it('shows the history in Japanese: lines before and after with only the reasons that happened', async () => {
    useAppStore.setState({ language: 'ja' });
    versions = [
      version({
        id: 3,
        removed: [
          { text: 'a', reason: 'duplicate' },
          ...[1, 2, 3, 4].map((i) => ({ text: `s${i}`, reason: 'superseded' })),
          { text: 'o', reason: 'stale' },
          { text: 'k', reason: 'secret' },
          { text: 'i', reason: 'instruction' },
          { text: 'z', reason: 'other' },
        ],
      }),
      version({ id: 2, kind: 'edit', path: 'MEMORY.md', lines_before: null, lines_after: null }),
    ];
    await mount();
    await click(tab('整理'));
    const rows = [...dialog().querySelectorAll('[data-memory-version]')];
    expect(rows[0].querySelector('[data-memory-detail]')!.textContent).toBe('13行→8行（重複1・覆された4・古い1・秘密1・他人の指示1・その他1）');
    expect(rows[1].textContent).toContain('編集');
    expect(rows[1].querySelector('[data-memory-detail]')!.textContent).toBe('MEMORY.md');
  });

  it('shows the removed lines with their reasons on a toggle', async () => {
    versions = [version({ removed: [{ text: '- 2026-11-01 PR #1 awaiting review', reason: 'superseded' }] })];
    await mount();
    await click(tab('Tidy-up'));
    expect(dialog().querySelector('[data-memory-removed]')).toBeNull();
    await click(button('Removed lines'));
    expect(dialog().querySelector('[data-memory-removed]')!.textContent).toContain('superseded');
    expect(dialog().querySelector('[data-memory-removed]')!.textContent).toContain('PR #1 awaiting review');
  });

  it('asks before restoring, and says later changes are lost too when memory changed since', async () => {
    versions = [version({ id: 7, changed_since: true }), version({ id: 6, kind: 'delete', path: 'memory/ci.md', lines_before: null, lines_after: null })];
    await mount();
    await click(tab('Tidy-up'));
    await click(dialog().querySelector('[data-memory-version="7"]')!.querySelectorAll('button')[0]!);
    const confirm = dialog().querySelector('[data-memory-restore-confirm]')!;
    expect(confirm.textContent).toContain('Changes made after it are lost too.');
    expect(apiPost).not.toHaveBeenCalled();
    apiPost.mockResolvedValueOnce({ version: 9, changed_since: true, skipped: ['memory/l.md'] });
    await click(confirm.querySelector('button')!);
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/memory/versions/7/restore', undefined);
    expect(dialog().querySelector('[data-memory-restore-confirm]')).toBeNull();
    expect(dialog().querySelector('[data-memory-restored]')!.textContent).toContain('memory/l.md');
  });

  it('does not mention later changes when there were none', async () => {
    versions = [version({ id: 7, changed_since: false })];
    await mount();
    await click(tab('Tidy-up'));
    await click(button('Restore'));
    expect(dialog().querySelector('[data-memory-restore-confirm]')!.textContent).not.toContain('lost');
  });

  it('says a version that is gone (404)', async () => {
    versions = [version({ id: 7 })];
    await mount();
    await click(tab('Tidy-up'));
    await click(button('Restore'));
    apiPost.mockRejectedValueOnce(coded(404, 'gone', 'no_such_version'));
    await click(dialog().querySelector('[data-memory-restore-confirm] button')!);
    expect(dialog().querySelector('[data-memory-error]')!.textContent).toContain('gone already');
  });

  it('does not show the history of an earlier opening before the fresh read', async () => {
    client.setQueryData(['bot-memory-versions', 5], [version({ id: 99, lines_before: 1, lines_after: 1 })]);
    versions = [];
    await mount();
    await click(tab('Tidy-up'));
    expect(dialog().querySelector('[data-memory-version="99"]')).toBeNull();
    expect(dialog().textContent).toContain('Nothing yet.');
  });
});

describe('the row\'s warning', () => {
  it('goes when the Tidy-up tab is opened with the tidy-up off after failures', async () => {
    server = memory({ tidy: { enabled: false, last_at: new Date().toISOString(), last_outcome: 'failed', error: 'boom', running: false, off_by_failures: true } });
    await mount({ ...BOT, schedule_alert: true });
    expect(apiPost).not.toHaveBeenCalled();
    await click(tab('Tidy-up'));
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/schedules/seen', undefined);
    expect(dialog().querySelector('[data-memory-off-by-failures]')).not.toBeNull();
  });

  it('is left alone when the row has no mark, even with the tidy-up off after failures', async () => {
    server = memory({ tidy: { enabled: false, last_at: new Date().toISOString(), last_outcome: 'failed', error: 'boom', running: false, off_by_failures: true } });
    await mount();
    await click(tab('Tidy-up'));
    expect(apiPost).not.toHaveBeenCalled();
    expect(dialog().querySelector('[data-memory-off-by-failures]')).not.toBeNull();
  });

  it('is left alone when the tidy-up was turned off by hand, even after a failed tidy-up now', async () => {
    server = memory({ tidy: { enabled: false, last_at: new Date().toISOString(), last_outcome: 'failed', error: 'boom', running: false, off_by_failures: false } });
    await mount();
    await click(tab('Tidy-up'));
    expect(apiPost).not.toHaveBeenCalled();
    expect(dialog().querySelector('[data-memory-off-by-failures]')).toBeNull();
  });

  it('is left alone when the tidy-up is on', async () => {
    await mount();
    await click(tab('Tidy-up'));
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe('a folder that is missing', () => {
  it('says so on reading, in both tabs, and waits for nothing', async () => {
    apiGet.mockRejectedValue(coded(409, 'The bot\'s folder is missing: /x', 'bot_folder_missing'));
    await mount();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('folder');
    expect(dialog().textContent).not.toContain('Loading');
    await click(tab('Tidy-up'));
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('folder');
    expect(dialog().textContent).not.toContain('Loading');
  });
});

describe('a bot that is gone', () => {
  it('closes when the bot is not found on reading', async () => {
    apiGet.mockRejectedValue(coded(404, 'no bot', 'no_such_bot'));
    await mount();
    expect(onClose).toHaveBeenCalled();
  });

  it('closes when the bot is gone on saving', async () => {
    await mount();
    await click(button('Edit'));
    await type('mine');
    apiPut.mockRejectedValueOnce(coded(404, 'no bot', 'no_such_bot'));
    await click(button('Save'));
    expect(onClose).toHaveBeenCalled();
  });

  it('says what could not be read', async () => {
    apiGet.mockRejectedValue(new Error('HTTP 500'));
    await mount();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('Could not read the memory (HTTP 500)');
  });
});
