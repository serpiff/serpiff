// @vitest-environment happy-dom
//
// The avatar in New bot and Edit bot (docs/design.md §88): the popover's choices, what Save sends (only what changed), and a failing image `PUT`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { BotRecord } from '../../api/types';
import { useAppStore } from '../../store';
import { EditBotDialog } from './EditBotDialog';
import { NewBotDialog } from './NewBotDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPatch = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiPatch: (path: string, body?: unknown) => apiPatch(path, body),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
  apiDelete: (path: string) => apiDelete(path),
}));
let token: string | null = 'tok';
vi.mock('../../api/token', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/token')>()), getToken: () => token }));
const makeImage = vi.fn<(file: Blob) => Promise<unknown>>();
vi.mock('../../lib/botAvatarImage', () => ({ makeBotAvatarImage: (file: Blob) => makeImage(file) }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT: BotRecord = {
  id: 5,
  name: 'triage-bot',
  folder: 'triage-bot',
  display: '~/serpiff/bots/triage-bot',
  created_at: '2026-11-25T09:00:00Z',
  chat_id: 10,
  title: '',
  claude: null,
  schedule_alert: false,
  schedules: 0,
  icon: null,
  color: null,
  avatar: null,
};
const WITH_IMAGE: BotRecord = { ...BOT, icon: 'cat', color: 'pink', avatar: '2026-11-30T09:00:00Z' };

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const onClose = vi.fn();
const onCreated = vi.fn();
const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);
const PNG = new Blob(['png'], { type: 'image/png' });

beforeEach(() => {
  token = 'tok';
  useAppStore.setState({ language: 'en', toasts: [] });
  for (const m of [apiGet, apiPost, apiPatch, apiPut, apiDelete, makeImage, onClose, onCreated]) m.mockReset();
  apiGet.mockResolvedValue([]);
  apiPost.mockResolvedValue({ ...BOT, id: 9, name: 'new-bot', notes: [] });
  apiPatch.mockResolvedValue(BOT);
  apiPut.mockResolvedValue(BOT);
  apiDelete.mockResolvedValue(undefined);
  makeImage.mockResolvedValue({ ok: true, png: PNG });
  let n = 0;
  URL.createObjectURL = vi.fn(() => (n++ === 0 ? 'blob:chosen' : `blob:chosen-${n}`));
  URL.revokeObjectURL = vi.fn();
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

async function mount(node: ReturnType<typeof createElement>) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, node));
  });
  await settle();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

async function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const key = (el: Element, k: string) => act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));

async function chooseFile() {
  const input = document.querySelector('[data-testid="bot-avatar-file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
}

const avatarButton = () => document.querySelector('button[aria-label="Choose avatar"]')!;
const popover = () => document.querySelector('[aria-label="Avatar"]');
const popButton = (label: string) => popover()!.querySelector(`button[aria-label="${label}"]`)!;
const popText = (text: string) => [...popover()!.querySelectorAll('button')].find((b) => b.textContent === text);
const buttonTile = () => avatarButton().querySelector('svg')!;
const dialogButton = (text: string) => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === text)!;

describe('the avatar popover', () => {
  it('has 10 presets, 8 colours and Choose image…, and no Remove image while there is no image', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    expect(buttonTile().getAttribute('width')).toBe('36');
    await click(avatarButton());
    expect(popover()!.querySelectorAll('[aria-label="Pictures"] button')).toHaveLength(10);
    expect(popover()!.querySelectorAll('[aria-label="Colors"] button')).toHaveLength(8);
    expect(popText('Choose image…')).toBeDefined();
    expect(popText('Remove image')).toBeUndefined();
    expect(popButton('Robot').getAttribute('aria-pressed')).toBe('true');
    expect(popButton('Gray').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows a choice on the button at once, and sends nothing yet', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await click(popButton('Cat'));
    await click(popButton('Pink'));
    expect(popButton('Cat').getAttribute('aria-pressed')).toBe('true');
    expect(popButton('Robot').getAttribute('aria-pressed')).toBe('false');
    expect([buttonTile().getAttribute('data-icon'), buttonTile().getAttribute('data-color')]).toEqual(['cat', 'pink']);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('a chosen image shows on the button, and Remove image brings the preset back', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await chooseFile();
    expect(avatarButton().querySelector('img')!.getAttribute('src')).toBe('blob:chosen');
    expect(popText('Remove image')).toBeDefined();
    await click(popText('Remove image')!);
    expect(avatarButton().querySelector('img')).toBeNull();
    expect(popText('Remove image')).toBeUndefined();
  });

  it('refuses an image that cannot be read, in the dialog', async () => {
    makeImage.mockResolvedValue({ ok: false, reason: 'decode' });
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await chooseFile();
    expect(document.querySelector('[role="dialog"] [role="alert"]')!.textContent).toBe("This image can't be read. Try a PNG or a JPEG.");
    expect(avatarButton().querySelector('img')).toBeNull();
  });
});

describe('the avatar popover: keys, focus and the token', () => {
  it('focuses the pressed preset when it opens', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    expect(document.activeElement).toBe(popButton('Robot'));
    await click(popButton('Cat'));
    await click(avatarButton());
    await click(avatarButton());
    expect(document.activeElement).toBe(popButton('Cat'));
  });

  it('Escape closes the popover first (the focus goes back to the button), the next one closes the dialog', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await type(document.getElementById('bot-name') as HTMLInputElement, 'typed');
    await click(avatarButton());
    await key(popButton('Cat'), 'Escape');
    expect(popover()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(avatarButton());
    expect((document.getElementById('bot-name') as HTMLInputElement).value).toBe('typed');
    await key(document.getElementById('bot-name')!, 'Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close the popover on an Escape that confirms an IME conversion', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await act(async () => void popButton('Cat').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true })));
    expect(popover()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('has no Remove image for the bot\'s own image without the token, but does for one just chosen', async () => {
    token = null;
    await mount(createElement(EditBotDialog, { bot: WITH_IMAGE, onClose }));
    await click(avatarButton());
    expect(popText('Remove image')).toBeUndefined();
    token = 'tok';
    act(() => root.render(null));
    await mount(createElement(EditBotDialog, { bot: BOT, onClose }));
    await click(avatarButton());
    await chooseFile();
    token = null;
    await click(avatarButton());
    await click(avatarButton());
    expect(popText('Remove image')).toBeDefined();
  });

  it('has no Choose image… without the launch token (the avatar routes answer 403)', async () => {
    token = null;
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    expect(popText('Choose image…')).toBeUndefined();
    expect(popover()!.querySelectorAll('[aria-label="Pictures"] button')).toHaveLength(10);
  });
});

describe('the image work behind the button', () => {
  it('revokes the object URL of an image that is replaced, and of the last one when the dialog goes', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await chooseFile();
    await chooseFile();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:chosen');
    expect(avatarButton().querySelector('img')!.getAttribute('src')).toBe('blob:chosen-2');
    act(() => root.render(null));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:chosen-2');
  });

  it('drops an answer that is late: a newer choice stays', async () => {
    const first = deferred<unknown>();
    makeImage.mockReturnValueOnce(first.promise);
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await chooseFile();
    await chooseFile();
    expect(avatarButton().querySelector('img')!.getAttribute('src')).toBe('blob:chosen');
    await act(async () => first.resolve({ ok: true, png: new Blob(['old'], { type: 'image/png' }) }));
    await settle();
    expect(avatarButton().querySelector('img')!.getAttribute('src')).toBe('blob:chosen');
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that comes after Remove image', async () => {
    const late = deferred<unknown>();
    await mount(createElement(EditBotDialog, { bot: WITH_IMAGE, onClose }));
    await click(avatarButton());
    makeImage.mockReturnValueOnce(late.promise);
    await chooseFile();
    await click(popText('Remove image')!);
    await act(async () => late.resolve({ ok: true, png: PNG }));
    await settle();
    expect(avatarButton().querySelector('img')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('makes no object URL for an answer that comes after the dialog is gone', async () => {
    const late = deferred<unknown>();
    makeImage.mockReturnValueOnce(late.promise);
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await chooseFile();
    act(() => root.render(null));
    await act(async () => late.resolve({ ok: true, png: PNG }));
    await settle();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});

describe('New bot', () => {
  async function fill() {
    await type(document.getElementById('bot-name') as HTMLInputElement, 'new-bot');
    await type(document.getElementById('bot-purpose') as HTMLTextAreaElement, 'Do things');
  }

  it('puts icon and color in the POST and the image in a PUT after it', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await click(popButton('Clock'));
    await click(popButton('Teal'));
    await chooseFile();
    await fill();
    await submit();
    expect(apiPost).toHaveBeenCalledWith('/api/bots', { name: 'new-bot', purpose: 'Do things', icon: 'clock', color: 'teal' });
    expect(apiPut).toHaveBeenCalledWith('/api/bots/9/avatar', PNG);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('sends no icon or color when none was chosen, and no PUT without an image', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await fill();
    await submit();
    expect(apiPost).toHaveBeenCalledWith('/api/bots', { name: 'new-bot', purpose: 'Do things' });
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('sends no icon or color for the default ones, even when they were chosen', async () => {
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await click(popButton('Cat'));
    await click(popButton('Robot'));
    await click(popButton('Pink'));
    await click(popButton('Gray'));
    await fill();
    await submit();
    expect(apiPost).toHaveBeenCalledWith('/api/bots', { name: 'new-bot', purpose: 'Do things' });
  });

  it('does not choose the bot when the dialog is gone while the image is being put', async () => {
    const put = deferred<unknown>();
    apiPut.mockReturnValue(put.promise);
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await chooseFile();
    await fill();
    await submit();
    expect(apiPut).toHaveBeenCalledTimes(1);
    act(() => root.render(null));
    await act(async () => put.resolve(BOT));
    await settle();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('keeps the bot and says so in a toast when the image PUT fails', async () => {
    apiPut.mockRejectedValue(new Error('disk full'));
    await mount(createElement(NewBotDialog, { onCreated, onClose }));
    await click(avatarButton());
    await chooseFile();
    await fill();
    await submit();
    expect(onCreated).toHaveBeenCalledTimes(1);
    const toast = useAppStore.getState().toasts.find((t) => t.text.includes("couldn't save its image"));
    expect(toast?.text).toContain('disk full');
  });
});

describe('Edit bot', () => {
  it('closes without a request when nothing changed', async () => {
    await mount(createElement(EditBotDialog, { bot: WITH_IMAGE, onClose }));
    await submit();
    expect(onClose).toHaveBeenCalledTimes(1);
    for (const m of [apiPatch, apiPut, apiDelete]) expect(m).not.toHaveBeenCalled();
  });

  it('sends only the preset that changed', async () => {
    await mount(createElement(EditBotDialog, { bot: WITH_IMAGE, onClose }));
    await click(avatarButton());
    await click(popButton('Book'));
    await submit();
    expect(apiPatch).toHaveBeenCalledWith('/api/bots/5', { icon: 'librarian' });
    expect(apiPut).not.toHaveBeenCalled();
    expect(apiDelete).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sends the name, preset and colour in one PATCH', async () => {
    await mount(createElement(EditBotDialog, { bot: BOT, onClose }));
    await type(document.getElementById('bot-edit') as HTMLInputElement, ' renamed ');
    await click(avatarButton());
    await click(popButton('Cat'));
    await click(popButton('Red'));
    await submit();
    expect(apiPatch).toHaveBeenCalledTimes(1);
    expect(apiPatch).toHaveBeenCalledWith('/api/bots/5', { name: 'renamed', icon: 'cat', color: 'red' });
  });

  it('puts a new image without a PATCH', async () => {
    await mount(createElement(EditBotDialog, { bot: BOT, onClose }));
    await click(avatarButton());
    await chooseFile();
    await submit();
    expect(apiPatch).not.toHaveBeenCalled();
    expect(apiPut).toHaveBeenCalledWith('/api/bots/5/avatar', PNG);
  });

  it('deletes the image when it was removed', async () => {
    await mount(createElement(EditBotDialog, { bot: WITH_IMAGE, onClose }));
    expect(avatarButton().querySelector('img')).not.toBeNull();
    await click(avatarButton());
    await click(popText('Remove image')!);
    expect(avatarButton().querySelector('img')).toBeNull();
    await submit();
    expect(apiDelete).toHaveBeenCalledWith('/api/bots/5/avatar');
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('is titled Edit bot and says the folder keeps its name', async () => {
    await mount(createElement(EditBotDialog, { bot: BOT, onClose }));
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Edit bot');
    expect(dialogButton('Save')).toBeDefined();
    expect(document.getElementById('bot-edit-hint')!.textContent).toBe('The folder keeps its name.');
  });

  it('goes back to the default with null, and sends nothing for an unknown value that robot already stands for', async () => {
    await mount(createElement(EditBotDialog, { bot: WITH_IMAGE, onClose }));
    await click(avatarButton());
    await click(popButton('Robot'));
    await click(popButton('Gray'));
    await submit();
    expect(apiPatch).toHaveBeenCalledWith('/api/bots/5', { icon: null, color: null });
    apiPatch.mockClear();
    onClose.mockClear();
    act(() => root.render(null));
    await mount(createElement(EditBotDialog, { bot: { ...BOT, icon: 'dragon', color: 'chartreuse' }, onClose }));
    await click(avatarButton());
    await click(popButton('Robot'));
    await click(popButton('Gray'));
    await submit();
    expect(apiPatch).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('after a PATCH that got through and a PUT that failed, stays open with the words, and a retry sends only the PUT', async () => {
    apiPut.mockRejectedValueOnce(new Error('disk full'));
    await mount(createElement(EditBotDialog, { bot: BOT, onClose }));
    await click(avatarButton());
    await click(popButton('Cat'));
    await chooseFile();
    await submit();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"] [role="alert"]')!.textContent).toContain('disk full');
    expect(apiPatch).toHaveBeenCalledTimes(1);
    await submit();
    expect(apiPatch).toHaveBeenCalledTimes(1);
    expect(apiPut).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes when the bot is gone (404 no_such_bot)', async () => {
    apiPatch.mockRejectedValue(coded(404, 'no such bot', 'no_such_bot'));
    await mount(createElement(EditBotDialog, { bot: BOT, onClose }));
    await click(avatarButton());
    await click(popButton('Cat'));
    await submit();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for an image chosen and removed again on a bot with no image', async () => {
    await mount(createElement(EditBotDialog, { bot: BOT, onClose }));
    await click(avatarButton());
    await chooseFile();
    await click(popText('Remove image')!);
    await submit();
    for (const m of [apiPatch, apiPut, apiDelete]) expect(m).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
