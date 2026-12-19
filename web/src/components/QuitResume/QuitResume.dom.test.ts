// @vitest-environment happy-dom
//
// The question after a Quit (docs/design.md §67 「Quit のあとの再開」): shown only when rows come back,
// everything checked at first, `選んだ会話を再開` needs a check, and each answer is POSTed.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatResume } from '../../api/chatResumes';
import { ApiError } from '../../api/client';
import { QuitResume } from './QuitResume';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

const isApp = vi.fn<() => boolean>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => isApp(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROWS: ChatResume[] = [
  { chat_id: 1, session_id: 10, bot_id: null, repo: 'noi/serpiff', session_name: 'i55-callers', title: 'Callers', state: 'answering', created_at: '2026-11-20T09:03:00.000Z' },
  { chat_id: 2, session_id: 11, bot_id: null, repo: 'noi/serpiff', session_name: 'review', title: null, state: 'permission', created_at: '2026-11-20T09:04:00.000Z' },
  { chat_id: 3, session_id: 12, bot_id: null, repo: 'noi/serpiff', session_name: 'tasks', title: 'T', state: 'tasks', created_at: '2026-11-20T09:05:00.000Z' },
];

let container: HTMLDivElement;
let root: Root;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

async function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(QuitResume)));
  });
  // The query's notifications are batched with a timer.
  await settle();
}

const boxes = () => [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  isApp.mockReturnValue(true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('QuitResume', () => {
  it('shows nothing when there are no rows', async () => {
    apiGet.mockResolvedValue({ chats: [] });
    await mount();
    expect(apiGet).toHaveBeenCalledWith('/api/chat-resumes');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('shows nothing when the read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    apiGet.mockRejectedValue(new ApiError(403, 'consent required', undefined, undefined, undefined, undefined, 'consent_required'));
    await mount();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    warn.mockRestore();
  });

  it('does not read outside the app', async () => {
    isApp.mockReturnValue(false);
    await mount();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('lists the rows, all checked, with the untitled text', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    await mount();
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('i55-callers');
    expect(dialog.textContent).toContain('(untitled)');
    expect(boxes()).toHaveLength(3);
    expect(boxes().every((b) => b.checked)).toBe(true);
  });

  it('has no ✕: only its buttons answer it', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    await mount();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(document.querySelector('[role="alertdialog"] button[aria-label]')).toBeNull();
  });

  it('disables the resume button when every box is cleared', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    await mount();
    for (const b of boxes()) await act(async () => b.click());
    expect(button('Resume selected').disabled).toBe(true);
    await act(async () => boxes()[0].click());
    expect(button('Resume selected').disabled).toBe(false);
  });

  it('POSTs only the checked ids and closes', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    apiPost.mockResolvedValue({ resuming: [1, 3] });
    await mount();
    await act(async () => boxes()[1].click());
    await act(async () => button('Resume selected').click());
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/chat-resumes', { resume: [1, 3] });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('POSTs an empty list for "Don\'t resume"', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    apiPost.mockResolvedValue({ resuming: [] });
    await mount();
    await act(async () => button("Don't resume").click());
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/chat-resumes', { resume: [] });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('stays open with the error when the POST fails, and Esc does not close it', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    apiPost.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    await act(async () => button('Resume selected').click());
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('boom');
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it('disables the buttons and boxes while sending, and a double press POSTs once', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    apiPost.mockReturnValue(new Promise(() => {}));
    await mount();
    const resume = button('Resume selected');
    await act(async () => {
      resume.click();
      resume.click();
    });
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(button('Resume selected').disabled).toBe(true);
    expect(button("Don't resume").disabled).toBe(true);
    expect(boxes().every((b) => b.disabled)).toBe(true);
  });

  it('keeps keys inside the dialog from reaching the window', async () => {
    apiGet.mockResolvedValue({ chats: ROWS });
    await mount();
    const seen: string[] = [];
    const onKey = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener('keydown', onKey);
    await act(async () => {
      for (const key of ['b', '?', 'r']) boxes()[0].dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      boxes()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
    });
    window.removeEventListener('keydown', onKey);
    expect(seen).toEqual([]);
  });
});
