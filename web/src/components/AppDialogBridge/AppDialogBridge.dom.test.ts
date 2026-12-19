// @vitest-environment happy-dom
//
// `AppDialogBridge` (docs/design.md §48 「アプリ内の確認と知らせ」): reads the app's queue at mount and on its
// change event, shows the first dialog, answers through the app, and waits while the loading overlay covers the page.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setInputBlocked } from '../../lib/inputBlock';
import type { AppDialogButton, AppDialogItem } from '../../lib/tauri';
import { useAppStore } from '../../store';
import { AppDialogBridge } from './AppDialogBridge';

let app = true;
let queue: AppDialogItem[] = [];
let autoRegister = true;
let changed: () => void = () => {};
const stop = vi.fn();
const order: string[] = [];
let registered: () => void = () => {};
const fetchAppDialogs = vi.fn<() => Promise<AppDialogItem[]>>();
const answerAppDialog = vi.fn<(id: number, button: AppDialogButton) => Promise<boolean>>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => app,
  fetchAppDialogs: () => fetchAppDialogs(),
  answerAppDialog: (id: number, button: AppDialogButton) => answerAppDialog(id, button),
  // Registers asynchronously, as the real one does; `registered()` lets a test hold or release it.
  listenAppDialogsChanged: (handler: () => void) =>
    new Promise<() => void>((resolve) => {
      changed = handler;
      registered = () => {
        order.push('listen');
        resolve(stop);
      };
      if (autoRegister) registered();
    }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const failed = (id: number, error: string): AppDialogItem => ({ id, kind: 'updateFailed', error });
const question: AppDialogItem = { id: 9, kind: 'updateAvailable', newVersion: '0.2.0', currentVersion: '0.1.0', chats: 1 };
const dialog = () => container.querySelector('[role="alertdialog"]');
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const mount = async () => {
  await act(async () => root.render(createElement(AppDialogBridge)));
  await settle();
};

beforeEach(() => {
  app = true;
  queue = [];
  autoRegister = true;
  order.length = 0;
  stop.mockReset();
  fetchAppDialogs.mockReset().mockImplementation(() => {
    order.push('read');
    return Promise.resolve(queue);
  });
  answerAppDialog.mockReset().mockResolvedValue(true);
  useAppStore.setState({ language: 'en' });
  setInputBlocked(false);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  setInputBlocked(false);
  await act(async () => root.unmount());
  container.remove();
});

describe('AppDialogBridge', () => {
  it('draws nothing while the queue is empty, and reads it again when the app says it changed', async () => {
    await mount();
    expect(dialog()).toBeNull();
    queue = [failed(1, 'disk full')];
    await act(async () => changed());
    await settle();
    expect(dialog()!.textContent).toContain('disk full');
  });

  it('shows what is already waiting at mount (a reloaded page)', async () => {
    queue = [question];
    await mount();
    expect(dialog()!.textContent).toContain('serpiff 0.2.0 is available');
    expect(dialog()!.textContent).toContain('1 conversations in progress will resume');
  });

  it('answers with the id and the button, and shows the next one', async () => {
    queue = [failed(1, 'first'), failed(2, 'second')];
    await mount();
    expect(dialog()!.textContent).toContain('first');
    await act(async () => button('OK').click());
    expect(answerAppDialog).toHaveBeenCalledExactlyOnceWith(1, 'ok');
    expect(dialog()!.textContent).toContain('second');
    expect(dialog()!.textContent).not.toContain('first');
  });

  it('answers Later on Escape, and Update on Update Now', async () => {
    queue = [question];
    await mount();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(answerAppDialog).toHaveBeenCalledExactlyOnceWith(9, 'later');
    expect(dialog()).toBeNull();

    answerAppDialog.mockClear();
    queue = [{ ...question, id: 10 }];
    await act(async () => changed());
    await settle();
    await act(async () => button('Update Now').click());
    expect(answerAppDialog).toHaveBeenCalledExactlyOnceWith(10, 'update');
  });

  it('reads the queue again when an answer could not be delivered', async () => {
    queue = [failed(1, 'first')];
    await mount();
    answerAppDialog.mockRejectedValueOnce(new Error('ipc'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => button('OK').click());
    await settle();
    errors.mockRestore();
    expect(dialog()!.textContent).toContain('first');
  });

  it('reads the queue again when the app ignored the answer', async () => {
    queue = [failed(1, 'first')];
    await mount();
    answerAppDialog.mockResolvedValueOnce(false);
    fetchAppDialogs.mockClear();
    await act(async () => button('OK').click());
    await settle();
    expect(fetchAppDialogs).toHaveBeenCalledTimes(1);
    expect(dialog()!.textContent).toContain('first');
  });

  it('waits while the loading overlay covers the page, then shows it', async () => {
    queue = [failed(1, 'later')];
    await act(async () => setInputBlocked(true));
    await mount();
    expect(fetchAppDialogs).toHaveBeenCalled();
    expect(dialog()).toBeNull();
    await act(async () => setInputBlocked(false));
    expect(dialog()!.textContent).toContain('later');
  });

  it('reads the queue only after the listener is registered', async () => {
    autoRegister = false;
    queue = [failed(1, 'x')];
    await act(async () => root.render(createElement(AppDialogBridge)));
    await settle();
    expect(fetchAppDialogs).not.toHaveBeenCalled();
    await act(async () => registered());
    await settle();
    expect(order).toEqual(['listen', 'read']);
    expect(dialog()).not.toBeNull();
  });

  it('removes a listener that registers after the unmount, and never reads', async () => {
    autoRegister = false;
    await act(async () => root.render(createElement(AppDialogBridge)));
    await act(async () => root.unmount());
    await act(async () => registered());
    await settle();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(fetchAppDialogs).not.toHaveBeenCalled();
    root = createRoot(container);
  });

  it('does not bring an answered dialog back from a read that began before the answer', async () => {
    queue = [failed(1, 'first')];
    await mount();
    let release: (items: AppDialogItem[]) => void = () => {};
    fetchAppDialogs.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    await act(async () => changed());
    await act(async () => button('OK').click());
    await act(async () => release([failed(1, 'first')]));
    await settle();
    expect(dialog()).toBeNull();
  });

  it('does nothing in a browser', async () => {
    app = false;
    queue = [failed(1, 'x')];
    await mount();
    expect(fetchAppDialogs).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('stops listening when it unmounts', async () => {
    await mount();
    await act(async () => root.unmount());
    expect(stop).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });
});
