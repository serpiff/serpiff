// @vitest-environment happy-dom
//
// The `serp --open` failure dialog (docs/design.md §32): fetched at mount and on
// `serpiff:cli-errors`, 404 ignored, entries listed, appended while open,
// Close / Esc clear. Raw `createRoot` setup like `RunSuggestionsDialog.dom.test.ts`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { CliErrorsResponse } from '../../api/types';
import { resetReviewOnlyForTest } from '../../lib/reviewOnly';
import { setInputBlocked } from '../../lib/inputBlock';
import { useAppStore } from '../../store';
import { CLI_ERRORS_EVENT, CliErrorsDialog } from './CliErrorsDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount() {
  await act(async () => {
    root.render(createElement(CliErrorsDialog));
  });
  await flush();
}

function respond(errors: CliErrorsResponse['errors']) {
  apiGet.mockResolvedValueOnce({ errors });
}

beforeEach(() => {
  apiGet.mockReset();
  useAppStore.setState({ cliErrors: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  resetReviewOnlyForTest();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ cliErrors: [] });
});

describe('CliErrorsDialog', () => {
  it('renders nothing when the queue is empty', async () => {
    respond([]);
    await mount();
    expect(apiGet).toHaveBeenCalledWith('/api/cli-errors');
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('ignores a 404 (serpiffd serve)', async () => {
    apiGet.mockRejectedValueOnce(new ApiError(404, 'not running in the app'));
    await mount();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('shows the queued failures at mount, with the title and each target and message', async () => {
    respond([
      { target: '/a', message: 'first' },
      { target: '/b', message: 'second' },
    ]);
    await mount();
    const dialog = container.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('Could not open a session');
    expect(dialog.textContent).toContain('/a');
    expect(dialog.textContent).toContain('first');
    expect(dialog.textContent).toContain('/b');
    expect(dialog.textContent).toContain('second');
  });

  it('fetches again on the window event and appends while open', async () => {
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    respond([{ target: '/c', message: 'third' }]);
    await act(async () => {
      window.dispatchEvent(new Event(CLI_ERRORS_EVENT));
    });
    await flush();
    const text = container.querySelector('[role="alertdialog"]')!.textContent!;
    expect(text.indexOf('first')).toBeGreaterThan(-1);
    expect(text.indexOf('third')).toBeGreaterThan(text.indexOf('first'));
  });

  it('closes with the Close button', async () => {
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    const close = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Close')!;
    await act(async () => {
      close.click();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useAppStore.getState().cliErrors).toEqual([]);
  });

  it('keeps only the newest five', async () => {
    respond(Array.from({ length: 7 }, (_, i) => ({ target: `t${i}`, message: 'm' })));
    await mount();
    expect(useAppStore.getState().cliErrors.map((e) => e.target)).toEqual(['t2', 't3', 't4', 't5', 't6']);
  });

  it('has a ✕ that closes like Close', async () => {
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    const x = container.querySelector<HTMLButtonElement>('[role="alertdialog"] button[aria-label="Close"]')!;
    expect(x).not.toBeNull();
    await act(async () => {
      x.click();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useAppStore.getState().cliErrors).toEqual([]);
  });

  it('focuses Close, and Tab goes round the ✕ and Close inside', async () => {
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    const close = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Close')!;
    const x = container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    expect(document.activeElement).toBe(close);
    const tab = (shiftKey: boolean) =>
      act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
      });
    await tab(false);
    expect(document.activeElement).toBe(x);
    await tab(false);
    expect(document.activeElement).toBe(close);
    await tab(true);
    expect(document.activeElement).toBe(x);
  });

  it('takes focus only once the loading overlay is gone, and returns it to what had it then', async () => {
    const before = document.createElement('button');
    document.body.appendChild(before);
    before.focus();
    setInputBlocked(true);
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    const close = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Close')!;
    expect(document.activeElement).not.toBe(close);
    await act(async () => setInputBlocked(false));
    expect(document.activeElement).toBe(close);
    await act(async () => close.click());
    expect(document.activeElement).toBe(before);
    before.remove();
  });

  it('takes focus at once while the server is opening (a CLI open does not cover the window)', async () => {
    useAppStore.setState({ openingModes: ['review'] });
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    const close = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Close')!;
    expect(document.activeElement).toBe(close);
    useAppStore.setState({ openingModes: [] });
  });

  it('a dialog already open when the overlay comes and goes still returns focus to what had it before', async () => {
    const before = document.createElement('button');
    document.body.appendChild(before);
    before.focus();
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    const close = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Close')!;
    expect(document.activeElement).toBe(close);
    await act(async () => setInputBlocked(true));
    expect(document.activeElement).toBe(close); // the overlay coming does not move focus around
    await act(async () => setInputBlocked(false));
    expect(document.activeElement).toBe(close);
    await act(async () => close.click());
    expect(document.activeElement).toBe(before);
    before.remove();
  });

  it('closes with Escape', async () => {
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });
});

describe('CliErrorsDialog on the Review-only page (docs/design.md §107)', () => {
  it('does not take the app window\'s queue: no read at mount and none on the event', async () => {
    resetReviewOnlyForTest(true);
    respond([{ target: '/a', message: 'first' }]);
    await mount();
    await act(async () => {
      window.dispatchEvent(new Event(CLI_ERRORS_EVENT));
    });
    await flush();
    expect(apiGet).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });
});
