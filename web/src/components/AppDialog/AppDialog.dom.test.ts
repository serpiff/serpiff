// @vitest-environment happy-dom
//
// The dialog for what the app raises (docs/design.md §48 「アプリ内の確認と知らせ」).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppDialogItem } from '../../lib/tauri';
import { useAppStore } from '../../store';
import { AppDialog } from './AppDialog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onAnswer = vi.fn();

const question: AppDialogItem = { id: 1, kind: 'updateAvailable', newVersion: '0.2.0', currentVersion: '0.1.0', chats: 0 };
const notice: AppDialogItem = { id: 2, kind: 'updateFailed', error: 'disk full:\n/Users/someone/a-very-long-path-without-any-break' };

const render = (item: AppDialogItem) => act(async () => root.render(createElement(AppDialog, { item, onAnswer })));
const dialog = () => container.querySelector('[role="alertdialog"]')!;
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
const escape = () =>
  act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });

beforeEach(() => {
  onAnswer.mockReset();
  useAppStore.setState({ language: 'en' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('AppDialog', () => {
  it('asks the update question with Later and Update Now, Update Now focused', async () => {
    await render(question);
    expect(dialog().querySelector('h2')!.textContent).toBe('A new version of serpiff is available');
    expect(dialog().textContent).toContain('serpiff 0.2.0 is available');
    expect(document.activeElement).toBe(button('Update Now'));
    expect(button('Update Now').getAttribute('data-variant')).toBe('primary');
    expect(container.querySelector('[data-modal-layer]')!.className).toMatch(/gate/);
    expect(container.querySelectorAll('button')).toHaveLength(3); // ✕, Later, Update Now
  });

  it('answers update on Update Now (Enter on the focused button is its click)', async () => {
    await render(question);
    await act(async () => button('Update Now').click());
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('update');
  });

  it.each([
    ['Later', async () => act(async () => button('Later').click())],
    ['Escape', escape],
    ['the ✕', async () => act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click())],
    [
      'the backdrop',
      async () =>
        act(async () => {
          const backdrop = dialog().parentElement as HTMLElement;
          backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
          backdrop.click();
        }),
    ],
  ])('answers later on %s', async (_name, close) => {
    await render(question);
    await close();
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('later');
  });

  it('shows a notice with one OK button, focused, and keeps its line breaks and long path', async () => {
    await render(notice);
    expect(dialog().querySelector('h2')!.textContent).toBe("Couldn't update serpiff");
    const body = document.getElementById(dialog().getAttribute('aria-describedby')!)!;
    expect(body.textContent).toBe('disk full:\n/Users/someone/a-very-long-path-without-any-break');
    expect(document.activeElement).toBe(button('OK'));
    expect(button('Later')).toBeUndefined();
  });

  it.each([
    ['OK', async () => act(async () => button('OK').click())],
    ['Escape', escape],
  ])('answers ok on %s', async (_name, close) => {
    await render(notice);
    await close();
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('ok');
  });

  it('follows the display language', async () => {
    useAppStore.setState({ language: 'ja' });
    await render(question);
    expect(dialog().querySelector('h2')!.textContent).toBe('serpiffの新しい版があります');
    expect(button('今すぐアップデートする')).toBeDefined();
    expect(button('あとで')).toBeDefined();
  });
});
