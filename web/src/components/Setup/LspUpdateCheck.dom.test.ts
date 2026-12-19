// @vitest-environment happy-dom
//
// The Setup screen's `Check for updates` button and the line under it (Issue #1033, docs/design.md §8
// 「入っている言語サーバーの更新」 → 画面): `Checked <when>`, `Checking…` for at least 500ms, the failure line.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { LspUpdates } from '../../api/types';
import { useAppStore } from '../../store';
import { LspUpdateCheck } from './LspUpdateCheck';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string) => apiPost(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-11-10T01:00:00Z');
const CHECKED: LspUpdates = { checked_at: '2026-11-10T00:58:00Z', checking: false, languages: {} };

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const flush = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
const button = () => container.querySelector('button')!;
// The visible line is the span right before the hidden live region.
const status = () => container.querySelector('[aria-live]')!.previousElementSibling!.textContent;
const announced = () => container.querySelector('[aria-live]')!.textContent;

async function mount(initial: LspUpdates) {
  apiGet.mockResolvedValue(initial);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(LspUpdateCheck)));
  });
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  useAppStore.setState({ ...useAppStore.getInitialState(), language: 'en' }, true);
  apiGet.mockReset();
  apiPost.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('LspUpdateCheck', () => {
  it('shows Checked <when> under the button, and nothing before the first check', async () => {
    await mount(CHECKED);
    expect(button().textContent).toBe('Check for updates');
    expect(status()).toBe('Checked 2m ago');
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ checked_at: null, checking: false, languages: {} });
    expect(status()).toBe('');
  });

  it('words it in Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    await mount(CHECKED);
    expect(button().textContent).toBe('更新を確認');
    expect(status()).toBe('最終確認：2分前');
  });

  it('keeps the time current while the screen stays open', async () => {
    await mount(CHECKED);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(status()).toBe('Checked 7m ago');
  });

  it('posts the check, shows Checking… at least 500ms (aria-disabled, ignoring presses), then the new time', async () => {
    let release: (v: LspUpdates) => void = () => undefined;
    apiPost.mockImplementation(() => new Promise<LspUpdates>((r) => (release = r)));
    await mount(CHECKED);
    await act(async () => button().click());
    await flush();
    expect(apiPost).toHaveBeenCalledWith('/api/lsp/updates/check');
    expect(status()).toBe('Checking…');
    expect(button().getAttribute('aria-disabled')).toBe('true');
    await act(async () => button().click());
    expect(apiPost).toHaveBeenCalledTimes(1);
    // The answer lands at once, but Checking… stays up for the minimum time.
    await act(async () => release({ checked_at: '2026-11-10T01:00:00Z', checking: false, languages: {} }));
    await flush();
    expect(status()).toBe('Checking…');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(status()).toBe('Checked just now');
    expect(button().getAttribute('aria-disabled')).toBe('false');
  });

  it('keeps the visible line out of a live region: Checked 2m ago is not read every minute', async () => {
    await mount(CHECKED);
    expect(container.querySelector('[aria-live]')!.previousElementSibling!.closest('[aria-live]')).toBeNull();
    expect(announced()).toBe('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(announced()).toBe('');
  });

  it('announces only the end of a check, once: Checked just now', async () => {
    apiPost.mockResolvedValue({ checked_at: '2026-11-10T01:00:00Z', checking: false, languages: {} });
    await mount(CHECKED);
    await act(async () => button().click());
    await flush();
    expect(announced()).toBe('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(announced()).toBe('Checked just now');
  });

  async function pressAndFinish() {
    await act(async () => button().click());
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
  }

  it('says the registries could not be reached when the server says unreachable', async () => {
    apiPost.mockResolvedValue({ ...CHECKED, outcome: 'unreachable' });
    await mount(CHECKED);
    await pressAndFinish();
    expect(status()).toBe("Couldn't reach the registries");
    expect(announced()).toBe("Couldn't reach the registries");
  });

  it('does not say unreachable when checked_at did not move but the server says checked (same second)', async () => {
    apiPost.mockResolvedValue({ ...CHECKED, outcome: 'checked' });
    await mount(CHECKED);
    await pressAndFinish();
    expect(status()).toBe('Checked 2m ago');
    // Nothing moved, so nothing is claimed as just now.
    expect(announced()).toBe('');
  });

  it('announces Checked just now for an own check only when checked_at moved since the press', async () => {
    apiPost.mockResolvedValue({ ...CHECKED, checked_at: '2026-11-10T01:00:00Z', outcome: 'checked' });
    await mount(CHECKED);
    await pressAndFinish();
    expect(announced()).toBe('Checked just now');
  });

  it('says there is nothing to check, in Japanese too', async () => {
    apiPost.mockResolvedValue({ ...CHECKED, outcome: 'nothing_to_check' });
    await mount(CHECKED);
    await pressAndFinish();
    expect(status()).toBe('No language servers to check');
    expect(announced()).toBe('No language servers to check');
    act(() => root.unmount());
    root = createRoot(container);
    useAppStore.setState({ language: 'ja' });
    apiPost.mockResolvedValue({ ...CHECKED, outcome: 'nothing_to_check' });
    await mount(CHECKED);
    await pressAndFinish();
    expect(status()).toBe('確かめる言語サーバーがありません');
  });

  it('stays quiet when the consent is missing (withheld): the old Checked line, nothing announced', async () => {
    apiPost.mockResolvedValue({ ...CHECKED, outcome: 'withheld' });
    await mount(CHECKED);
    await pressAndFinish();
    expect(status()).toBe('Checked 2m ago');
    expect(announced()).toBe('');
  });

  it('announces somebody else\'s check only when it succeeded (checked_at moved)', async () => {
    await mount({ ...CHECKED, checking: true });
    // It ends offline: checked_at is the same.
    await act(async () => qc.setQueryData(keys.lspUpdates(), CHECKED));
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(announced()).toBe('');
    // Another one starts and succeeds.
    await act(async () => qc.setQueryData(keys.lspUpdates(), { ...CHECKED, checking: true }));
    await flush();
    await act(async () => qc.setQueryData(keys.lspUpdates(), { ...CHECKED, checked_at: '2026-11-10T01:00:00Z' }));
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(announced()).toBe('Checked just now');
  });

  it('drops that line when a later check moves checked_at, and a failure line likewise', async () => {
    apiPost.mockRejectedValue(new Error('no server'));
    await mount(CHECKED);
    await act(async () => button().click());
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(status()).toBe('Could not check — is the server running?');
    // Another window's check lands: the answer has a new checked_at.
    await act(async () => qc.setQueryData(keys.lspUpdates(), { ...CHECKED, checked_at: '2026-11-10T01:00:00Z' }));
    await flush();
    expect(status()).toBe('Checked just now');
  });

  it('reads as Checking… while a check somebody else started is running', async () => {
    await mount({ ...CHECKED, checking: true });
    expect(status()).toBe('Checking…');
    expect(button().getAttribute('aria-disabled')).toBe('true');
  });

  it('says it could not check when the server does not answer', async () => {
    apiPost.mockRejectedValue(new Error('no server'));
    await mount(CHECKED);
    await act(async () => button().click());
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(status()).toBe('Could not check — is the server running?');
  });
});
