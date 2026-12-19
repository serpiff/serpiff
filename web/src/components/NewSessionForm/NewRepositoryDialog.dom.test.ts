// @vitest-environment happy-dom
//
// `NewRepositoryDialog` on the shared Dialog (docs/design.md §48): the Escape that must not reach the form
// under it, the "no close while in flight" guard, front-only keys, IME, and the backdrop press; and
// `Clone from URL` (§78): the switch, the destination, the job's polling, and the cancels.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { Dialog } from '../Dialog/Dialog';
import { NewRepositoryDialog } from './NewRepositoryDialog';

const apiPost = vi.fn<(path: string, body?: unknown, headers?: Record<string, string>) => Promise<unknown>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiPost: (path: string, body?: unknown, headers?: Record<string, string>) => apiPost(path, body, headers),
  apiGet: (path: string) => apiGet(path),
  getGitToplevel: async (path: string) => ({ toplevel: path, is_toplevel: true }),
}));
vi.mock('../../lib/tauri', () => ({ canPickDirectory: () => false, pickDirectory: async () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onAdded = vi.fn();
const outerEscape = vi.fn();

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(NewRepositoryDialog, { onClose, onAdded }),
      ),
    );
  });
}
const frame = () => container.querySelector<HTMLElement>('[role="dialog"]')!;
const press = async (init: KeyboardEventInit, target: EventTarget = document) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  await act(async () => void target.dispatchEvent(e));
  return e;
};

beforeEach(() => {
  apiPost.mockReset();
  apiGet.mockReset();
  apiGet.mockResolvedValue([]);
  localStorage.clear();
  onClose.mockReset();
  onAdded.mockReset();
  outerEscape.mockReset();
  document.addEventListener('keydown', outerEscape);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  document.removeEventListener('keydown', outerEscape);
  act(() => root.unmount());
  container.remove();
});

describe('NewRepositoryDialog', () => {
  it('closes on Escape without letting the form under it see the key', async () => {
    await mount();
    expect(document.activeElement).toBe(container.querySelector('#nrd-path'));
    await press({ key: 'Escape' }, container.querySelector('#nrd-path')!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(outerEscape).not.toHaveBeenCalled();
  });

  it('leaves Escape to a dialog above it (over a dialog it was opened from the other way round too), and ignores IME', async () => {
    await mount();
    // The conversion's Escape closes nothing, and does not reach what the dialog sits in (the form's own Escape).
    await press({ key: 'Escape', keyCode: 229 }, container.querySelector('#nrd-path')!);
    expect(onClose).not.toHaveBeenCalled();
    expect(outerEscape).not.toHaveBeenCalled();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    await act(async () => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    await press({ key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => above.unmount());
    host.remove();
  });

  it('opened above another dialog it takes the keys, and the one below takes the focus back when it closes', async () => {
    const lowerInput = createElement('input', { id: 'lower' });
    const lowerClose = vi.fn();
    function Stack({ open }: { open: boolean }) {
      return createElement(
        Dialog,
        { title: 'lower', onClose: lowerClose, initialFocus: () => document.getElementById('lower') },
        lowerInput,
        open ? createElement(NewRepositoryDialog, { onClose, onAdded }) : null,
      );
    }
    const wrap = (open: boolean) =>
      createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Stack, { open }));
    await act(async () => root.render(wrap(false)));
    expect(document.activeElement?.id).toBe('lower');
    await act(async () => root.render(wrap(true)));
    expect(document.activeElement?.id).toBe('nrd-path');
    await press({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(lowerClose).not.toHaveBeenCalled();
    await act(async () => root.render(wrap(false)));
    expect(document.activeElement?.id).toBe('lower');
  });

  it('does not close while registering, and does not close on a press that started inside', async () => {
    apiPost.mockReturnValue(new Promise(() => {}));
    await mount();
    const backdrop = frame().parentElement!;
    await act(async () => {
      frame().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).not.toHaveBeenCalled();
    const input = container.querySelector<HTMLInputElement>('#nrd-path')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '/some/repo');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => void container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    const e = await press({ key: 'Escape' });
    expect(e.defaultPrevented).toBe(true);
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('NewRepositoryDialog: Clone from URL', () => {
  const status = (over: Record<string, unknown> = {}) => ({ state: 'running', progress: '', error: null, repo_id: null, ...over });
  const set = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const byId = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
  const button = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name)!;
  const click = (el: Element) => act(async () => void (el as HTMLElement).click());
  const submit = () =>
    act(async () => void container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  const tick = (ms = 1000) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  /** Serves `GET /api/repos/clone/7` from `answers` in turn (the last one repeats). */
  function serve(answers: unknown[], post: (path: string) => unknown = () => ({ job: 7 })) {
    let i = 0;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [];
      return answers[Math.min(i++, answers.length - 1)];
    });
    apiPost.mockImplementation(async (path) => post(path));
  }
  async function startClone(url = 'noi/sibot', parent = '/Users/noi/dev') {
    await mount();
    await click(button('Clone from URL'));
    await set(byId('nrd-url'), url);
    await set(byId('nrd-clone-parent'), parent);
    await submit();
  }
  const cancelPosts = () => apiPost.mock.calls.filter(([p]) => p.endsWith('/cancel'));

  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('switches to the URL form and shows where the clone will go, only when a name can be read', async () => {
    await mount();
    expect(container.querySelector('#nrd-url')).toBeNull();
    await click(button('Clone from URL'));
    expect(container.querySelector('#nrd-path')).toBeNull();
    await set(byId('nrd-clone-parent'), '/Users/noi/dev/');
    expect(container.textContent).not.toContain('→');
    await set(byId('nrd-url'), 'git@github.com:noi/sibot.git');
    expect(container.textContent).toContain('→ /Users/noi/dev/sibot');
    await set(byId('nrd-url'), 'https://gitlab.com/noi/sibot');
    expect(container.textContent).not.toContain('→');
    await click(button('Local clone'));
    expect(container.querySelector('#nrd-path')).not.toBeNull();
  });

  it('defaults the parent: last used, else the most common parent of the registered clones, else empty', async () => {
    await mount();
    await click(button('Clone from URL'));
    expect(byId('nrd-clone-parent').value).toBe('');
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    act(() => root.unmount());
    container.remove();

    const repos = [{ path: '/a/x/one' }, { path: '/a/x/two' }, { path: '/b/three' }];
    apiGet.mockResolvedValue(repos);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await mount();
    await click(button('Clone from URL'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(byId('nrd-clone-parent').value).toBe('/a/x');
    act(() => root.unmount());
    container.remove();

    localStorage.setItem('serpiff-clone-parent', '/last/used');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await mount();
    await click(button('Clone from URL'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(byId('nrd-clone-parent').value).toBe('/last/used');
  });

  it('posts with the header, shows the progress, selects the repository on success and keeps the parent', async () => {
    serve([status({ progress: 'Receiving objects: 45%' }), status({ state: 'succeeded', repo_id: 12 })]);
    await startClone('noi/sibot', ' /Users/noi/dev ');
    expect(apiPost).toHaveBeenCalledWith('/api/repos/clone', { url: 'noi/sibot', parent: '/Users/noi/dev' }, { 'X-Serpiff-Clone': '1' });
    expect(container.textContent).toContain('Receiving objects: 45%');
    expect(byId('nrd-url').closest('fieldset')!.disabled).toBe(true);
    expect(onAdded).not.toHaveBeenCalled();
    await tick();
    expect(onAdded).toHaveBeenCalledWith(12);
    expect(localStorage.getItem('serpiff-clone-parent')).toBe('/Users/noi/dev');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says a failure in one line: the last non-empty line of the error', async () => {
    serve([status({ state: 'failed', error: 'fatal: could not read\nfatal: Authentication failed\nHint: sign in with gh\n\n' })]);
    await startClone();
    expect(container.querySelector('[class*="error"]')!.textContent).toBe('Hint: sign in with gh');
    expect(byId('nrd-url').closest('fieldset')!.disabled).toBe(false);
    expect(document.activeElement).toBe(byId('nrd-url'));
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('while the start request is out, Cancel is enabled and has the focus', async () => {
    serve([status()], () => new Promise(() => {}));
    await startClone();
    expect(button('Cancel').disabled).toBe(false);
    expect(document.activeElement).toBe(button('Cancel'));
  });

  it('says 409 path_exists with the path, and a 400 with the server message', async () => {
    serve([], () => {
      throw new ApiError(409, 'path already exists: /x', undefined, undefined, undefined, undefined, 'path_exists', undefined, '~/dev/sibot');
    });
    await startClone();
    expect(container.textContent).toContain('~/dev/sibot already exists.');
    apiPost.mockImplementation(async () => {
      throw new ApiError(400, 'not a github remote');
    });
    await submit();
    expect(container.textContent).toContain('not a github remote');
    expect(byId('nrd-url').closest('fieldset')!.disabled).toBe(false);
  });

  it('the Cancel button sends the cancel and closes when the job was cancelled', async () => {
    serve([status()], (path) => (path.endsWith('/cancel') ? status({ state: 'cancelled' }) : { job: 7 }));
    await startClone();
    await click(button('Cancel'));
    expect(cancelPosts()).toEqual([['/api/repos/clone/7/cancel', undefined, undefined]]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('a cancel that answers succeeded is a registered clone', async () => {
    serve([status()], (path) => (path.endsWith('/cancel') ? status({ state: 'succeeded', repo_id: 21 }) : { job: 7 }));
    await startClone();
    await click(button('Cancel'));
    expect(onAdded).toHaveBeenCalledWith(21);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape closes at once and still sends the cancel', async () => {
    serve([status()], () => ({ job: 7 }));
    await startClone();
    apiPost.mockImplementation(() => new Promise(() => {}));
    await press({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(cancelPosts()).toHaveLength(1);
    // Closing again (unmount) does not send a second one.
    act(() => root.unmount());
    root = createRoot(container);
    expect(cancelPosts()).toHaveLength(1);
  });

  it('closed while the start request is out: the cancel goes as soon as the job is known', async () => {
    let release!: (v: unknown) => void;
    serve([status()], (path) => (path.endsWith('/cancel') ? status({ state: 'cancelled' }) : new Promise((r) => (release = r))));
    await startClone();
    await press({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(cancelPosts()).toHaveLength(0);
    await act(async () => release({ job: 7 }));
    expect(cancelPosts()).toHaveLength(1);
  });

  it('unmounting while a clone runs sends the cancel', async () => {
    serve([status()]);
    await startClone();
    act(() => root.unmount());
    root = createRoot(container);
    expect(cancelPosts().map(([p]) => p)).toEqual(['/api/repos/clone/7/cancel']);
  });

  it('closed with Escape, a cancel that answers succeeded still keeps the parent and refreshes the repos, but selects nothing', async () => {
    serve([status()], (path) => (path.endsWith('/cancel') ? status({ state: 'succeeded', repo_id: 30 }) : { job: 7 }));
    await startClone();
    const before = apiGet.mock.calls.filter(([p]) => p === '/api/repos').length;
    await press({ key: 'Escape' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onAdded).not.toHaveBeenCalled();
    expect(localStorage.getItem('serpiff-clone-parent')).toBe('/Users/noi/dev');
    expect(apiGet.mock.calls.filter(([p]) => p === '/api/repos').length).toBeGreaterThan(before);
  });

  it('can clone again after a failure', async () => {
    serve([status({ state: 'failed', error: 'fatal: nope' }), status({ state: 'succeeded', repo_id: 5 })]);
    await startClone();
    expect(container.textContent).toContain('fatal: nope');
    await submit();
    expect(container.textContent).not.toContain('fatal: nope');
    expect(apiPost.mock.calls.filter(([p]) => p === '/api/repos/clone')).toHaveLength(2);
    await tick(0);
    expect(onAdded).toHaveBeenCalledWith(5);
  });

  it('stops polling on an ApiError (404) and keeps retrying on a network error (status 0)', async () => {
    let n = 0;
    serve([]);
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [];
      n++;
      throw new ApiError(404, 'clone job not found');
    });
    await startClone();
    await tick(3000);
    expect(n).toBe(1);
    expect(container.textContent).toContain('Could not get the result of the clone');
    // The repos list is read again: the clone may have been registered.
    expect(apiGet.mock.calls.filter(([p]) => p === '/api/repos').length).toBeGreaterThan(1);

    n = 0;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [];
      n++;
      throw new ApiError(0, 'Failed to fetch');
    });
    await submit();
    await tick(3000);
    expect(n).toBeGreaterThanOrEqual(3);
    expect(container.textContent).not.toContain('Failed to fetch');
  });

  it('disables the Local clone radio while a clone runs, and moves the focus to Cancel', async () => {
    serve([status()]);
    await startClone();
    const radio = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((r) => r.textContent === 'Local clone')!;
    expect(radio.disabled).toBe(true);
    expect(document.activeElement).toBe(button('Cancel'));
  });
});
