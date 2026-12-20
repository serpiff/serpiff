// @vitest-environment happy-dom
//
// `SetupLogDialog` (Issue #416, docs/design.md §39「画面」): the state at the top right, the log (and the
// note for a cut one), polling every second only while the script runs, Cancel run / Run (before the first run) / Run again and
// their errors, Close and Escape, and the `Script` field (Save, Save & Run, empty, no close while saving).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import { SETUP_LOG_POLL_MS, keys } from '../../api/queries';
import type { RepoRecord, SetupScriptLog, SetupScriptRun } from '../../api/types';
import { Dialog } from '../Dialog/Dialog';
import { SetupLogDialog } from './SetupLogDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body: unknown, headers?: Record<string, string>) => Promise<unknown>>();
const apiPatch = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiPatch: (path: string, body: unknown) => apiPatch(path, body),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body: unknown, headers?: Record<string, string>) => apiPost(path, body, headers),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RUNNING: SetupScriptRun = { status: 'running', exit_code: null, reason: null, finished_at: null };
const FAILED: SetupScriptRun = { status: 'failed', exit_code: 3, reason: null, finished_at: '2026-10-14T00:00:00Z' };
const OK: SetupScriptRun = { status: 'succeeded', exit_code: 0, reason: null, finished_at: '2026-10-14T00:00:00Z' };

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const onClose = vi.fn();
const REPO_WITH_SCRIPT: RepoRecord = { ...REPO, setup_script: 'npm ci' };

function logOf(setup: SetupScriptRun | null, log: string, truncated = false): SetupScriptLog {
  return { setup, log, truncated };
}

async function mount(setup: SetupScriptRun | null, response: SetupScriptLog) {
  // A fresh tree per call: the query observers are bound to the client they first saw.
  await act(async () => root.render(null));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiGet.mockResolvedValue(response);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup, repo: REPO_WITH_SCRIPT, onClose })));
  });
  // The log arrives (until then the area is empty, afterwards it is the log or `No output yet.`); never run has no area.
  if (setup === null) {
    // No log area to wait for: wait for the query to succeed and let TanStack Query's notification (setTimeout 0) through.
    await vi.waitFor(() => expect(qc.getQueryState(keys.setupLog(7))?.status).toBe('success'));
    await act(() => new Promise((r) => setTimeout(r, 0)));
  } else {
    await vi.waitFor(() => expect(logText()).not.toBe(''));
  }
}

const button = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement | undefined;
const logText = () => container.querySelector('pre')!.textContent;

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  apiPatch.mockReset();
  onClose.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('SetupLogDialog', () => {
  it('shows the title, the state at the top right and the log', async () => {
    await mount(FAILED, logOf(FAILED, 'npm ERR! boom\n'));
    expect(container.querySelector('h2')!.textContent).toBe('Setup script');
    expect(container.querySelector('[role="status"]')!.textContent).toBe('Failed (exit 3)');
    expect(logText()).toBe('npm ERR! boom\n');
    expect(apiGet).toHaveBeenCalledWith('/api/sessions/7/setup/log');
  });

  it('says so when a log is cut, and when there is no output', async () => {
    await mount(OK, logOf(OK, 'tail\n', true));
    expect(container.textContent).toContain('The beginning of the log is cut off');
    await mount(OK, logOf(OK, ''));
    expect(container.textContent).not.toContain('The beginning of the log is cut off');
    expect(logText()).toBe('No output yet.');
  });

  it('offers Run again (not Cancel run) when it is not running, and starts a run', async () => {
    apiPost.mockResolvedValue({ setup: RUNNING });
    await mount(FAILED, logOf(FAILED, 'x'));
    expect(button('Cancel run')).toBeUndefined();
    await act(async () => button('Run again')!.click());
    // The run starts a process: it carries the custom header (docs/design.md §3, §39).
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/setup/run', undefined, { 'X-Serpiff-Setup': '1' });
  });

  it('offers Run (not Run again) before the first run, and starts a run', async () => {
    apiPost.mockResolvedValue({ setup: RUNNING });
    await mount(null, logOf(null, ''));
    expect(container.querySelector('[role="status"]')!.textContent).toBe('Not run yet');
    expect(button('Run again')).toBeUndefined();
    // Never run: no log area, no truncated line (docs/design.md §39, Issue #786).
    expect(container.querySelector('pre')).toBeNull();
    expect(container.textContent).not.toContain('No output yet.');
    await act(async () => button('Run')!.click());
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/setup/run', undefined, { 'X-Serpiff-Setup': '1' });
  });

  it('still shows the load error when it has never run', async () => {
    await act(async () => root.render(null));
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiGet.mockRejectedValue(new ApiError(500, 'boom'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: null, repo: REPO_WITH_SCRIPT, onClose })));
    });
    await vi.waitFor(() => expect(logText()).toContain('Failed to load the log: boom'));
  });

  it('hides the truncated line too before the first run', async () => {
    await mount(null, logOf(null, '', true));
    expect(container.textContent).not.toContain('The beginning of the log is cut off');
  });

  it('shows the log area once a run starts after Not run yet', async () => {
    apiPost.mockResolvedValue({ setup: RUNNING });
    await mount(null, logOf(null, ''));
    expect(container.querySelector('pre')).toBeNull();
    apiGet.mockResolvedValue(logOf(RUNNING, 'installing…\n'));
    await act(async () => button('Run')!.click());
    await vi.waitFor(() => expect(logText()).toBe('installing…\n'));
  });

  it('offers Cancel run while it runs, and cancels', async () => {
    apiPost.mockResolvedValue({ setup: { ...RUNNING, status: 'canceled' } });
    await mount(RUNNING, logOf(RUNNING, 'installing…\n'));
    expect(container.querySelector('[role="status"]')!.textContent).toBe('Running…');
    expect(button('Run again')).toBeUndefined();
    await act(async () => button('Cancel run')!.click());
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/setup/cancel', undefined, undefined);
  });

  it('shows the error of a Run again that the server refuses (409)', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'the setup script is already running'));
    await mount(FAILED, logOf(FAILED, 'x'));
    await act(async () => button('Run again')!.click());
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('the setup script is already running');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks for the log every second only while the script runs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    apiGet.mockResolvedValue(logOf(RUNNING, 'a'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: RUNNING, repo: REPO_WITH_SCRIPT, onClose })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const first = apiGet.mock.calls.length;
    expect(first).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_LOG_POLL_MS * 3);
    });
    expect(apiGet.mock.calls.length).toBe(first + 3);

    // Once the log says it ended, polling stops.
    apiGet.mockResolvedValue(logOf(OK, 'a\ndone\n'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_LOG_POLL_MS);
    });
    const stopped = apiGet.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_LOG_POLL_MS * 5);
    });
    expect(apiGet.mock.calls.length).toBe(stopped);
    expect(logText()).toBe('a\ndone\n');
    expect(container.querySelector('[role="status"]')!.textContent).toBe('Succeeded');
  });

  it('ignores Escape while an IME is composing', async () => {
    await mount(OK, logOf(OK, 'x'));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Close, the × and Escape', async () => {
    await mount(OK, logOf(OK, 'x'));
    await act(async () => button('Close')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

const FOCUSABLE_SELECTOR = 'button:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

describe('focus', () => {
  async function mountWith(extra: { fallback?: HTMLElement; setup?: SetupScriptRun | null } = {}) {
    apiGet.mockResolvedValue(logOf(OK, 'x'));
    const fallbackFocusRef = { current: extra.fallback ?? null };
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: extra.setup ?? OK, repo: REPO_WITH_SCRIPT, onClose, fallbackFocusRef })),
      );
    });
    await vi.waitFor(() => expect(container.querySelector('pre')!.textContent).not.toBe(''));
  }

  it('goes back to the fallback when the element that opened it is gone (View log, the … menu row)', async () => {
    const opener = document.createElement('button');
    const fallback = document.createElement('div');
    fallback.tabIndex = -1;
    document.body.append(opener, fallback);
    opener.focus();
    await mountWith({ fallback });
    expect(document.activeElement).not.toBe(opener);
    opener.remove();
    await act(async () => root.render(null));
    expect(document.activeElement).toBe(fallback);
    fallback.remove();
  });

  it('goes back to the opener when it is still there', async () => {
    const opener = document.createElement('button');
    const fallback = document.createElement('div');
    fallback.tabIndex = -1;
    document.body.append(opener, fallback);
    opener.focus();
    await mountWith({ fallback });
    await act(async () => root.render(null));
    expect(document.activeElement).toBe(opener);
    opener.remove();
    fallback.remove();
  });

  it('brings Tab back to the first element when focus is outside the dialog (on <body>)', async () => {
    await mountWith();
    (document.activeElement as HTMLElement).blur();
    expect(container.contains(document.activeElement)).toBe(false);
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => void document.body.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Close"]'));
    // Shift+Tab from outside goes to the last element.
    (document.activeElement as HTMLElement).blur();
    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => void document.body.dispatchEvent(back));
    expect(back.defaultPrevented).toBe(true);
    const items = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it('brings Tab back in from an element outside the dialog that is not <body>', async () => {
    await mountWith();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    const items = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
    outside.focus();
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => void outside.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(items[0]);
    outside.focus();
    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => void outside.dispatchEvent(back));
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(items[items.length - 1]);
    // Other keys from outside are still the page's own.
    outside.focus();
    const d = new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true });
    await act(async () => void outside.dispatchEvent(d));
    expect(d.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('leaves Cmd+Tab and a Tab during IME composition from an outside element alone', async () => {
    await mountWith();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { isComposing: true }, { keyCode: 229 }]) {
      const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...init });
      await act(async () => void outside.dispatchEvent(e));
      expect(e.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(outside);
    }
    outside.remove();
  });

  it('keeps Tab inside the dialog: the last element wraps to the first, and Shift+Tab the other way', async () => {
    await mountWith();
    const buttons = [...container.querySelectorAll<HTMLElement>('button:not(:disabled), textarea, pre[tabindex]')];
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    expect(first.getAttribute('aria-label')).toBe('Close');
    // [Close, Run] (docs/design.md §46): the primary is last in the row.
    expect(last.textContent).toBe('Run again');
    last.focus();
    const tab = (shiftKey: boolean) => new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
    const forward = tab(false);
    await act(async () => last.dispatchEvent(forward));
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    const back = tab(true);
    await act(async () => first.dispatchEvent(back));
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
    // The script field is in the cycle, and so is Save once there is something to save.
    expect(buttons.some((b) => b.tagName === 'TEXTAREA')).toBe(true);
    // In the middle Tab moves by script to the next element (and Shift+Tab the previous), never to the browser.
    const middle = buttons[1];
    middle.focus();
    const mid = tab(false);
    await act(async () => middle.dispatchEvent(mid));
    expect(mid.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(buttons[2]);
    const midBack = tab(true);
    await act(async () => buttons[2].dispatchEvent(midBack));
    expect(midBack.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(middle);
  });

  it('moves Tab through the whole cycle one element at a time', async () => {
    await mountWith();
    const order = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
    expect(order.some((el) => el.tagName === 'TEXTAREA')).toBe(true);
    expect(order.some((el) => el.tagName === 'PRE')).toBe(true);
    order[0].focus();
    for (const next of [...order.slice(1), order[0]]) {
      const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      await act(async () => document.activeElement!.dispatchEvent(e));
      expect(e.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(next);
    }
  });

  it('moves Shift+Tab from the dialog itself to the last element', async () => {
    await mountWith();
    const dialogEl = container.querySelector<HTMLElement>('[role="dialog"]')!;
    const items = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
    dialogEl.focus();
    const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => dialogEl.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it('leaves Tab to a dialog above it (the serp errors)', async () => {
    await mountWith();
    const items = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
    items[1].focus();
    // A real dialog drawn after (above) this one, in its own root.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    await act(async () => above.render(createElement(Dialog, { title: 'above' })));
    items[1].focus();
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => void document.dispatchEvent(e));
    // The dialog above takes the key (it has nothing to move to); this one does not pull the focus in.
    expect(document.activeElement).toBe(items[1]);
    await act(async () => above.unmount());
    host.remove();
  });
});

describe('state changes', () => {
  it('reads the log again when SessionInfo.setup changes, and drops a stale run error', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'the setup script is already running'));
    await mount(FAILED, logOf(FAILED, 'x'));
    await act(async () => button('Run again')!.click());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    const before = apiGet.mock.calls.length;
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: RUNNING, repo: REPO_WITH_SCRIPT, onClose })));
    });
    await vi.waitFor(() => expect(apiGet.mock.calls.length).toBeGreaterThan(before));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('stops asking for the log once it is closed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    apiGet.mockResolvedValue(logOf(RUNNING, 'a'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: RUNNING, repo: REPO_WITH_SCRIPT, onClose })));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_LOG_POLL_MS * 2);
    });
    await act(async () => root.render(null));
    const closed = apiGet.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_LOG_POLL_MS * 5);
    });
    expect(apiGet.mock.calls.length).toBe(closed);
  });
});

describe('following the tail', () => {
  function stubScroll(pre: HTMLPreElement) {
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(pre, 'clientHeight', { configurable: true, get: () => 100 });
    // happy-dom does no layout: a plain value stands in for the scroll offset.
    let top = 0;
    Object.defineProperty(pre, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => void (top = v) });
  }
  const grow = async (log: string) => {
    await act(async () => {
      qc.setQueryData(keys.setupLog(7), logOf(RUNNING, log));
      // TanStack hands observers the update through `setTimeout(0)`.
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('follows the end while it is at the end, stops when scrolled up, and follows again after Run again', async () => {
    apiPost.mockResolvedValue({ setup: RUNNING });
    await mount(RUNNING, logOf(RUNNING, 'a\n'));
    const pre = container.querySelector('pre')!;
    stubScroll(pre);
    await grow('a\nb\n');
    expect(pre.scrollTop).toBe(1000);

    pre.scrollTop = 0;
    await act(async () => {
      pre.dispatchEvent(new Event('scroll'));
    });
    await grow('a\nb\nc\n');
    expect(pre.scrollTop).toBe(0);

    // Run again (from a finished state) goes back to the end.
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: FAILED, repo: REPO_WITH_SCRIPT, onClose })));
    });
    await act(async () => {
      qc.setQueryData(keys.setupLog(7), logOf(FAILED, 'a\nb\nc\n'));
      await new Promise((r) => setTimeout(r, 0));
    });
    // Scrolled up as it stands (the previous step left it at the top).
    expect(pre.scrollTop).toBe(0);
    await act(async () => button('Run again')!.click());
    await grow('d\n');
    expect(pre.scrollTop).toBe(1000);
  });
});

describe('the Script field', () => {
  const textarea = () => container.querySelector('textarea')!;
  async function type(value: string) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea(), value);
      textarea().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const runCalls = () => apiPost.mock.calls.filter((c) => c[0] === '/api/sessions/7/setup/run');

  it("shows the repository's script with its notes, and Save is disabled until it is edited", async () => {
    await mount(FAILED, logOf(FAILED, 'x'));
    expect(textarea().value).toBe('npm ci');
    expect(container.textContent).toContain('Runs with /bin/sh each time a managed worktree is given to a session.');
    expect(container.textContent).toContain('It may run code from pull requests.');
    expect(container.textContent).toContain('Shared by every session of noi/serpiff.');
    expect(button('Save')!.disabled).toBe(true);
    expect(button('Run again')).toBeDefined();
  });

  it('leaves the field out until the repository is known', async () => {
    await act(async () => root.render(null));
    apiGet.mockResolvedValue(logOf(OK, 'x'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: OK, repo: null, onClose })));
    });
    await vi.waitFor(() => expect(logText()).not.toBe(''));
    expect(container.querySelector('textarea')).toBeNull();
    expect(button('Run again')!.disabled).toBe(false);
  });

  it('Save sends the PATCH', async () => {
    apiPatch.mockResolvedValue({ ...REPO_WITH_SCRIPT, setup_script: 'make' });
    await mount(FAILED, logOf(FAILED, 'x'));
    await type('make');
    expect(button('Save')!.disabled).toBe(false);
    await act(async () => button('Save')!.click());
    expect(apiPatch).toHaveBeenCalledWith(`/api/repos/${REPO.id}`, { setup_script: 'make' });
    expect(runCalls()).toHaveLength(0);
  });

  it('Save & Run saves first, then runs', async () => {
    const order: string[] = [];
    apiPatch.mockImplementation(async () => {
      order.push('patch');
      return { ...REPO_WITH_SCRIPT, setup_script: 'make' };
    });
    apiPost.mockImplementation(async () => {
      order.push('run');
      return { setup: RUNNING };
    });
    await mount(FAILED, logOf(FAILED, 'x'));
    await type('make');
    expect(button('Run again')).toBeUndefined();
    await act(async () => button('Save & Run')!.click());
    expect(order).toEqual(['patch', 'run']);
  });

  it('does not run when the save fails, and shows the error', async () => {
    apiPatch.mockRejectedValue(new ApiError(500, 'disk full'));
    await mount(FAILED, logOf(FAILED, 'x'));
    await type('make');
    await act(async () => button('Save & Run')!.click());
    expect(runCalls()).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('disk full');
    expect(textarea().value).toBe('make');
  });

  it('disables Run / Save & Run for an empty script, but Save stays available', async () => {
    await mount(FAILED, logOf(FAILED, 'x'));
    await type('  \n ');
    expect(button('Save & Run')!.disabled).toBe(true);
    expect(button('Save')!.disabled).toBe(false);
    apiPatch.mockResolvedValue({ ...REPO_WITH_SCRIPT, setup_script: null });
    await act(async () => button('Save')!.click());
    expect(apiPatch).toHaveBeenCalledWith(`/api/repos/${REPO.id}`, { setup_script: null });
  });

  it('follows the repository while untouched, and keeps a draft while editing', async () => {
    await mount(FAILED, logOf(FAILED, 'x'));
    const render = async (repo: RepoRecord) =>
      act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: FAILED, repo, onClose })));
      });
    await render({ ...REPO, setup_script: 'yarn' });
    expect(textarea().value).toBe('yarn');
    await type('draft');
    await render({ ...REPO, setup_script: 'pnpm i' });
    expect(textarea().value).toBe('draft');
  });

  it('does not close while the save is in flight (Escape, backdrop, ×, Close)', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPatch.mockReturnValue(new Promise((r) => (finish = r)));
    await mount(FAILED, logOf(FAILED, 'x'));
    await type('make');
    await act(async () => button('Save')!.click());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => {
      const backdrop = container.firstElementChild!;
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => button('Close')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish({ ...REPO_WITH_SCRIPT, setup_script: 'make' }));
    await act(async () => button('Close')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not let the textarea's keys reach the page behind (single keys, Tab)", async () => {
    await mount(FAILED, logOf(FAILED, 'x'));
    const behind = vi.fn();
    document.body.addEventListener('keydown', behind);
    textarea().focus();
    for (const key of ['j', 'c', 'Tab']) {
      await act(async () => void textarea().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
    }
    document.body.removeEventListener('keydown', behind);
    expect(behind).not.toHaveBeenCalled();
  });

  it('lets Save be pressed while the script runs', async () => {
    apiPatch.mockResolvedValue({ ...REPO_WITH_SCRIPT, setup_script: 'make' });
    await mount(RUNNING, logOf(RUNNING, 'x'));
    await type('make');
    expect(button('Cancel run')).toBeDefined();
    expect(button('Save')!.disabled).toBe(false);
    await act(async () => button('Save')!.click());
    expect(apiPatch).toHaveBeenCalledWith(`/api/repos/${REPO.id}`, { setup_script: 'make' });
  });

  it('shows the saved value after Save, then follows the repository again', async () => {
    apiPatch.mockResolvedValue({ ...REPO_WITH_SCRIPT, setup_script: 'make' });
    await mount(FAILED, logOf(FAILED, 'x'));
    const render = async (repo: RepoRecord) =>
      act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SetupLogDialog, { sessionId: 7, setup: FAILED, repo, onClose })));
      });
    await type('make');
    await act(async () => button('Save')!.click());
    await render({ ...REPO, setup_script: 'make' });
    expect(textarea().value).toBe('make');
    expect(button('Save')!.disabled).toBe(true);
    await render({ ...REPO, setup_script: 'yarn' });
    expect(textarea().value).toBe('yarn');
  });

  it('disables Save & Run and Save while saving, and makes the field read-only (focus stays)', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPatch.mockReturnValue(new Promise((r) => (finish = r)));
    apiPost.mockResolvedValue({ setup: RUNNING });
    await mount(FAILED, logOf(FAILED, 'x'));
    await type('make');
    textarea().focus();
    await act(async () => button('Save & Run')!.click());
    expect(button('Save & Run')!.disabled).toBe(true);
    expect(button('Save')!.disabled).toBe(true);
    expect(textarea().readOnly).toBe(true);
    expect(textarea().disabled).toBe(false);
    expect(document.activeElement).toBe(textarea());
    await act(async () => button('Save & Run')!.click());
    await act(async () => button('Save')!.click());
    expect(apiPatch).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ...REPO_WITH_SCRIPT, setup_script: 'make' }));
    expect(runCalls()).toHaveLength(1);
  });

  it('keeps single keys from the page and returns focus to the dialog after Save drops it', async () => {
    apiPatch.mockResolvedValue({ ...REPO_WITH_SCRIPT, setup_script: 'make' });
    await mount(FAILED, logOf(FAILED, 'x'));
    await type('make');
    button('Save')!.focus();
    await act(async () => button('Save')!.click());
    // Save went disabled: focus moved to the field rather than being lost.
    expect(document.activeElement).toBe(textarea());
    // And if it does fall to <body> anyway, the key stops there and focus comes back to the dialog.
    (document.activeElement as HTMLElement).blur();
    expect(container.contains(document.activeElement)).toBe(false);
    const behind = vi.fn();
    window.addEventListener('keydown', behind);
    const e = new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true });
    await act(async () => void document.body.dispatchEvent(e));
    window.removeEventListener('keydown', behind);
    expect(behind).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });
});

describe('keys and the backdrop', () => {
  const key = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };

  describe('with another modal on top', () => {
    let other: HTMLDivElement;
    let otherButton: HTMLButtonElement;
    beforeEach(() => {
      other = document.createElement('div');
      other.setAttribute('aria-modal', 'true');
      otherButton = document.createElement('button');
      other.appendChild(otherButton);
      document.body.appendChild(other);
    });
    afterEach(() => other.remove());

    it('leaves Enter, Tab and letters alone and keeps the focus', async () => {
      await mount(OK, logOf(OK, 'x'));
      otherButton.focus();
      for (const k of ['Enter', 'Tab', ' ', 'd']) {
        let e!: KeyboardEvent;
        await act(async () => void (e = key({ key: k }, otherButton)));
        expect(e.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(otherButton);
      }
    });

    it('does not close on Escape (the other modal owns it)', async () => {
      await mount(OK, logOf(OK, 'x'));
      otherButton.focus();
      let e!: KeyboardEvent;
      await act(async () => void (e = key({ key: 'Escape' }, otherButton)));
      expect(onClose).not.toHaveBeenCalled();
      expect(e.defaultPrevented).toBe(false);
    });

    it('takes nothing while the focus is on <body> either (Escape, Tab, single keys)', async () => {
      await mount(OK, logOf(OK, 'x'));
      (document.activeElement as HTMLElement).blur();
      for (const k of ['Escape', 'Tab', 'd']) {
        let e!: KeyboardEvent;
        await act(async () => void (e = key({ key: k })));
        expect(e.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(document.body);
      }
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  it('does not take Cmd / Ctrl keys even with the focus on <body>', async () => {
    await mount(OK, logOf(OK, 'x'));
    (document.activeElement as HTMLElement).blur();
    for (const init of [{ key: 'r', metaKey: true }, { key: 'r', ctrlKey: true }]) {
      let e!: KeyboardEvent;
      await act(async () => void (e = key(init)));
      expect(e.defaultPrevented).toBe(false);
    }
    expect(document.activeElement).toBe(document.body);
  });

  it('closes on a backdrop press + click, not on a press inside released on the backdrop', async () => {
    await mount(OK, logOf(OK, 'x'));
    const backdrop = container.firstElementChild!;
    const dialog = container.querySelector('[role="dialog"]')!;
    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('SetupLogDialog without a worktree (docs/design.md §42)', () => {
  async function mountWith(worktreeStatus: 'ok' | 'preparing' | 'unassigned') {
    apiGet.mockResolvedValue(logOf(FAILED, 'x'));
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(SetupLogDialog, { sessionId: 7, setup: FAILED, repo: REPO_WITH_SCRIPT, worktreeStatus, onClose }),
        ),
      );
    });
    await vi.waitFor(() => expect(logText()).not.toBe(''));
  }

  it.each([
    ['preparing', 'The worktree is being prepared. Run is available once it is ready.'],
    ['unassigned', 'This session has no worktree right now, so the script cannot run. Use Prepare worktree in the ⚠ list first.'],
  ] as const)('disables Run again while %s and says why', async (status, note) => {
    await mountWith(status);
    expect(button('Run again')!.disabled).toBe(true);
    expect(container.textContent).toContain(note);
  });

  it('leaves Run again on for a session with a worktree', async () => {
    await mountWith('ok');
    expect(button('Run again')!.disabled).toBe(false);
  });

  it.each([
    ['worktree_preparing', 'The worktree is still being prepared. Run it again in a moment.'],
    ['worktree_unassigned', 'This session has no worktree right now. Use Prepare worktree in the ⚠ list first.'],
  ])('words the 409 %s', async (code, text) => {
    apiPost.mockRejectedValue(new ApiError(409, 'server text', undefined, undefined, undefined, undefined, code));
    await mountWith('ok');
    await act(async () => button('Run again')!.click());
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(text);
  });
});
