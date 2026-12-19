// @vitest-environment happy-dom
//
// The voice input rows of `SettingsPopover` (docs/design.md §82 「モデル」, 「入力欄での操作」): the language it is turned into text in
// (the display language is shown while it follows it), and the model's state with the button that fits it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { Settings } from '../../api/types';
import type { VoiceModelStatus } from '../../api/voice';
import { resetVoiceWatch } from '../../api/voice';
import { useAppStore } from '../../store';
import { SettingsPopover } from './SettingsPopover';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string, body: unknown, headers: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body: unknown) => apiPut(path, body),
  apiDelete: (path: string, body: unknown, headers: unknown) => apiDelete(path, body, headers),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 1;
  listeners = new Map<string, (e: MessageEvent) => void>();
  closed = false;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, cb: (e: MessageEvent) => void) {
    this.listeners.set(name, cb);
  }
  close() {
    this.closed = true;
  }
  emit(status: VoiceModelStatus) {
    this.listeners.get('status')?.({ data: JSON.stringify(status) } as MessageEvent);
  }
}

const SETTINGS: Settings = { auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'auto', voice_language: 'auto', language: 'ja' };

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  useAppStore.setState({ language: 'en' });
  apiGet.mockReset();
  apiPut.mockReset();
  apiDelete.mockReset();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  resetVoiceWatch();
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(model: VoiceModelStatus, settings: Settings = SETTINGS) {
  apiGet.mockImplementation((path) => Promise.resolve(path === '/api/voice/model' ? model : settings));
  qc.setQueryData(keys.settings(), settings);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {} })));
  });
}
const voiceSelect = () => container.querySelector('#settings-popover-voice-language') as HTMLSelectElement;
const buttonNamed = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
const modelRow = () => container.querySelector('[role="group"]')?.textContent ?? '';
async function click(el: HTMLElement) {
  await act(async () => el.click());
}

describe('voice input language', () => {
  it('shows what it follows while it is auto, and the display language is named in its own language', async () => {
    await mount({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    expect(container.querySelector(`label[for="${voiceSelect().id}"]`)?.textContent).toBe('Voice input language');
    expect([...voiceSelect().options].map((o) => [o.value, o.textContent])).toEqual([
      ['auto', 'Same as the display language (日本語)'],
      ['en', 'English'],
      ['ja', '日本語'],
    ]);
    expect(voiceSelect().value).toBe('auto');
  });

  it('sends only its own key', async () => {
    apiPut.mockResolvedValue({ ...SETTINGS, voice_language: 'en' });
    await mount({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(voiceSelect(), 'en');
      voiceSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(apiPut).toHaveBeenCalledWith('/api/settings', { voice_language: 'en' });
  });

  it('is the Japanese wording in a Japanese screen, without a space around the English', async () => {
    useAppStore.setState({ language: 'ja' });
    await mount({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' }, { ...SETTINGS, language: 'en' });
    expect(voiceSelect().options[0]!.textContent).toBe('表示の言語に合わせる（English）');
  });
});

describe('voice input model', () => {
  it('says it is not fetched', async () => {
    await mount({ state: 'absent', total: 875_073_173, model: 'Whisper large-v3-turbo Q8_0' });
    expect(modelRow()).toBe('Whisper large-v3-turbo Q8_0Not fetched (about 870MB)');
    expect(buttonNamed('Delete')).toBeUndefined();
  });

  it('shows the progress of a download, follows the events, and cancels by deleting', async () => {
    apiDelete.mockResolvedValue({ state: 'absent', total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    await mount({ state: 'downloading', received: 25, total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    expect(modelRow()).toContain('Fetching 25%');
    expect(FakeEventSource.instances[0]!.url).toBe('/api/voice/model/events');
    act(() => FakeEventSource.instances[0]!.emit({ state: 'downloading', received: 60, total: 100, model: 'Whisper large-v3-turbo Q8_0' }));
    expect(modelRow()).toContain('Fetching 60%');
    await click(buttonNamed('Cancel')!);
    expect(apiDelete).toHaveBeenCalledWith('/api/voice/model', undefined, { 'X-Serpiff-Voice': '1' });
    expect(modelRow()).toContain('Not fetched');
  });

  it('deletes a fetched model only after a question', async () => {
    apiDelete.mockResolvedValue({ state: 'absent', total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    await mount({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    expect(modelRow()).toContain('Fetched');
    await click(buttonNamed('Delete')!);
    expect(apiDelete).not.toHaveBeenCalled();
    expect(modelRow()).toContain('Delete the model?');
    await click(buttonNamed('Cancel')!);
    expect(apiDelete).not.toHaveBeenCalled();
    expect(buttonNamed('Delete')).toBeDefined();
    await click(buttonNamed('Delete')!);
    await click([...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Delete').at(-1)!);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(modelRow()).toContain('Not fetched');
  });

  it('shows a failure with its reason in the line and the whole text in the title', async () => {
    await mount({ state: 'failed', error: 'sha256 mismatch', model: 'Whisper large-v3-turbo Q8_0' });
    expect(modelRow()).toBe('Whisper large-v3-turbo Q8_0Failed (sha256 mismatch)Delete');
    expect((container.querySelector('[data-state="failed"]') as HTMLElement).title).toBe('sha256 mismatch');
  });

  it('closes the events with the popover', async () => {
    await mount({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    act(() => root.unmount());
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
    root = createRoot(container);
  });

  it('offers Delete for a failed state too', async () => {
    apiDelete.mockResolvedValue({ state: 'absent', total: 1, model: 'Whisper large-v3-turbo Q8_0' });
    await mount({ state: 'failed', error: 'x', model: 'Whisper large-v3-turbo Q8_0' });
    await click(buttonNamed('Delete')!);
    // Verified files may still be there, so it asks like for a fetched model.
    expect(apiDelete).not.toHaveBeenCalled();
    await click([...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Delete').at(-1)!);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(modelRow()).toContain('Not fetched');
  });

  it('tells in one line that a delete failed, and reads the state again', async () => {
    apiDelete.mockRejectedValue(new Error('disk is busy'));
    await mount({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    await click(buttonNamed('Delete')!);
    await click([...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Delete').at(-1)!);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Couldn't delete or cancel: disk is busy");
    expect(modelRow()).toContain('Fetched');
  });

  it('says so when the state cannot be read', async () => {
    apiGet.mockImplementation((path) => (path === '/api/voice/model' ? Promise.reject(new Error('down')) : Promise.resolve(SETTINGS)));
    qc.setQueryData(keys.settings(), SETTINGS);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {} })));
    });
    expect(modelRow()).toBe("Can't read the state");
  });

  it('drops the failure line when the state moves', async () => {
    apiDelete.mockRejectedValue(new Error('disk is busy'));
    await mount({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' });
    await click(buttonNamed('Delete')!);
    await click([...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Delete').at(-1)!);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    act(() => FakeEventSource.instances[0]!.emit({ state: 'absent', total: 1, model: 'Whisper large-v3-turbo Q8_0' }));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(modelRow()).toContain('Not fetched');
  });

  it('shows the name the server gives, above the state, in every state', async () => {
    await mount({ state: 'ready', model: 'Some Other Model Q4' });
    expect(container.querySelector('[role="group"] > div')?.textContent).toBe('Some Other Model Q4');
    expect(modelRow()).toContain('Fetched');
  });

  it('leaves the name out when the state cannot be read', async () => {
    apiGet.mockImplementation((path) => (path === '/api/voice/model' ? Promise.reject(new Error('down')) : Promise.resolve(SETTINGS)));
    qc.setQueryData(keys.settings(), SETTINGS);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {} })));
    });
    expect(modelRow()).toBe("Can't read the state");
  });

  it('is the Japanese wording without spaces around the numbers', async () => {
    useAppStore.setState({ language: 'ja' });
    await mount({ state: 'absent', total: 875_073_173, model: 'Whisper large-v3-turbo Q8_0' });
    expect(modelRow()).toBe('Whisper large-v3-turbo Q8_0未取得（約870MB）');
  });

  it('leaves the size out when the total is not known or under 10MB', async () => {
    await mount({ state: 'absent', total: 0, model: 'Whisper large-v3-turbo Q8_0' });
    expect(modelRow()).toBe('Whisper large-v3-turbo Q8_0Not fetched');
  });

  it('cuts a long failure to one line by CSS and keeps the whole text in the title', async () => {
    const long = 'model.bin: error sending request for url (https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c/ggml-large-v3-turbo-q8_0.bin): connection reset';
    await mount({ state: 'failed', error: long, model: 'Whisper large-v3-turbo Q8_0' });
    const state = container.querySelector('[data-state="failed"]') as HTMLElement;
    expect(state.title).toBe(long);
    expect(state.textContent).toBe(`Failed (${long})`);
  });
});
