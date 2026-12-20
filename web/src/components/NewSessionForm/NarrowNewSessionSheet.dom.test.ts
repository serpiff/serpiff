// @vitest-environment happy-dom
//
// The narrow screen's PR sheet (Issue #1447, #1455, docs/design.md §93): the repository (the one a URL fixes or the select's),
// the PR field that opens the search page and takes its value back, the preview, and Open.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_REPO, REPO } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { NarrowNewSessionSheet } from './NarrowNewSessionSheet';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let reposLoad: Promise<unknown> | null = null;
let container: HTMLDivElement;
let root: Root;
const onOpened = vi.fn<(id: number) => void>();
const onClose = vi.fn();

const EMPTY_SECTIONS = { review_requested: [], review_requested_total: 0, yours: [], yours_total: 0, assigned: [], assigned_total: 0 };
let searchPaths: string[] = [];

function pr(number: number, over: Record<string, unknown> = {}) {
  return {
    number,
    title: `Found ${number}`,
    draft: false,
    updated_at: '2026-10-01T00:00:00Z',
    author: { login: 'mika-dev', avatar_url: '' },
    session_id: null,
    state: 'open',
    labels: [],
    labels_total: 0,
    review_decision: null,
    ...over,
  };
}

function previewOf(number: number) {
  return { number, title: `Title of ${number}`, head_sha: 'a'.repeat(40), base_ref: 'main', head_ref: 'feature', cross_repository: false };
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  onOpened.mockReset();
  onClose.mockReset();
  reposLoad = null;
  searchPaths = [];
  useAppStore.setState({ lastRepoId: null });
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return reposLoad ?? [REPO, OTHER_REPO];
    if (/^\/api\/repos\/\d+\/pulls$/.test(path)) return EMPTY_SECTIONS;
    if (/^\/api\/repos\/\d+\/pulls\/search\?/.test(path)) {
      searchPaths.push(path);
      return { items: [pr(31), pr(32, { session_id: 9 })], total: 2, end_cursor: null, ignored: [] };
    }
    const m = /^\/api\/repos\/(\d+)\/pulls\/(\d+)$/.exec(path);
    if (m) {
      if (m[2] === '404') throw new ApiError(404, 'not found');
      return previewOf(Number(m[2]));
    }
    return [];
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(NarrowNewSessionSheet, { onOpened, onClose })));
  });
  await settle();
}

const settle = (ms = 5) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const PICKER_INPUT = 'input[aria-label="Search pull requests or enter a number"]';
const pickerInput = () => document.querySelector<HTMLInputElement>(PICKER_INPUT);
const field = () => document.querySelector<HTMLButtonElement>('#nns-input')!;

async function openSearch() {
  await act(async () => {
    field().click();
  });
  await settle(10);
}

async function setPickerText(text: string) {
  const input = pickerInput()!;
  await act(async () => {
    // React tracks the value itself: set it through the native setter so `onChange` fires.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submitPicker() {
  await act(async () => {
    pickerInput()!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle(10);
}

/** What the search page's Enter hands over: opens the page, types `text` and presses Enter. */
async function type(text: string) {
  await openSearch();
  await setPickerText(text);
  await submitPicker();
}

async function pickRow(name: RegExp) {
  await act(async () => {
    [...document.querySelectorAll('button')].find((b) => name.test(b.getAttribute('aria-label') ?? ''))!.click();
  });
  await settle(10);
}

const openButton = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open' || b.textContent === 'Opening…')!;
const repoSelect = () => document.querySelector<HTMLSelectElement>('#nns-repo');

async function press() {
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

describe('NarrowNewSessionSheet', () => {
  it('puts the first focus on the PR field, below the repository', async () => {
    await mount();
    expect(field().tagName).toBe('BUTTON');
    const labels = [...document.querySelectorAll('form span, form label')].map((e) => e.textContent);
    expect(labels.indexOf('Repository')).toBeGreaterThanOrEqual(0);
    expect(labels.indexOf('Repository')).toBeLessThan(labels.indexOf('PR URL or number'));
    expect(field().textContent).toBe('Number, URL or search');
  });

  it('starts empty with Open disabled and the first repository chosen', async () => {
    await mount();
    expect(openButton().disabled).toBe(true);
    expect(repoSelect()!.value).toBe(String(REPO.id));
    expect(document.body.textContent).not.toContain('Enter a GitHub PR URL');
  });

  it('fixes the repository from a URL of a registered repository (case-insensitive) and shows the preview', async () => {
    await mount();
    await type('https://github.com/STABLYAI/Orca/pull/12/files?x=1');
    expect(repoSelect()).toBeNull();
    expect(document.body.textContent).toContain('stablyai/orca');
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${OTHER_REPO.id}/pulls/12`);
    expect(document.body.textContent).toContain('Title of 12');
    expect(document.body.textContent).toContain('feature → main');
    expect(openButton().disabled).toBe(false);
  });

  it('says to add an unregistered repository on the computer and keeps Open disabled', async () => {
    await mount();
    await type('https://github.com/someone/else/pull/3');
    expect(document.body.textContent).toContain('Add the repository on your computer first.');
    expect(apiGet.mock.calls.some(([p]) => /\/pulls\/3$/.test(p))).toBe(false);
    expect(openButton().disabled).toBe(true);
  });

  it('lets a number pick the repository, defaulting to the last one used', async () => {
    useAppStore.setState({ lastRepoId: OTHER_REPO.id });
    await mount();
    await type('#7');
    expect(repoSelect()!.value).toBe(String(OTHER_REPO.id));
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${OTHER_REPO.id}/pulls/7`);
    await act(async () => {
      const select = repoSelect()!;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, String(REPO.id));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${REPO.id}/pulls/7`);
  });

  it('shows the preview error and disables Open', async () => {
    await mount();
    await type('404');
    expect(document.body.textContent).toContain('PR #404 not found');
    expect(openButton().disabled).toBe(true);
  });

  it('creates a managed PR session, remembers the repository and opens it', async () => {
    apiPost.mockResolvedValue({ id: 55, repo_id: OTHER_REPO.id });
    await mount();
    await type('https://github.com/stablyai/orca/pull/12');
    await press();
    expect(apiPost).toHaveBeenCalledWith('/api/sessions', { repo_id: OTHER_REPO.id, kind: { type: 'pull_request', number: 12 } });
    expect(onOpened).toHaveBeenCalledWith(55);
    expect(useAppStore.getState().lastRepoId).toBe(OTHER_REPO.id);
  });

  it('opens the existing session on a 409', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'exists', 41));
    await mount();
    await type('5');
    await press();
    expect(onOpened).toHaveBeenCalledWith(41);
  });

  it('shows another failure as text', async () => {
    apiPost.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    await type('5');
    await press();
    expect(onOpened).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('boom');
  });

  it('takes a URL without the scheme out of a pasted title and URL (a text input turns the newline into a space)', async () => {
    await mount();
    await type('Restore tabs github.com/noi/serpiff/pull/12');
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${REPO.id}/pulls/12`);
  });

  it('sends one request for a double press', async () => {
    let resolve!: (v: unknown) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    await mount();
    await type('5');
    await act(async () => {
      const form = document.querySelector('form')!;
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(apiPost).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ id: 9 }));
  });

  it('remembers the repository when a 409 opens the existing session too', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'exists', 41));
    await mount();
    await type('https://github.com/stablyai/orca/pull/5');
    await press();
    expect(useAppStore.getState().lastRepoId).toBe(OTHER_REPO.id);
  });

  it('does not say the repository is unregistered, or missing, while the list is loading', async () => {
    reposLoad = new Promise(() => {});
    await mount();
    expect(document.body.textContent).not.toContain('Add the repository on your computer first.');
    expect(field().disabled).toBe(true);
    expect(document.body.textContent).not.toContain('No repositories');
  });

  it('refreshes the session and review-request lists when a 409 opens the existing session', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'exists', 41));
    const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    await mount();
    await type('5');
    await press();
    const keysSeen = spy.mock.calls.map(([f]) => JSON.stringify((f as { queryKey?: unknown }).queryKey));
    expect(keysSeen).toContain(JSON.stringify(keys.sessions()));
    expect(keysSeen).toContain(JSON.stringify(keys.reviewRequests()));
    spy.mockRestore();
  });

  // -- the search page (Issue #1455) ---------------------------------------------------------------

  const searchDialog = () => document.querySelectorAll('[role="dialog"]').length;

  it('opens the search page for the selected repository from a tap on the PR field', async () => {
    useAppStore.setState({ lastRepoId: OTHER_REPO.id });
    await mount();
    expect(searchDialog()).toBe(1);
    await openSearch();
    expect(searchDialog()).toBe(2);
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${OTHER_REPO.id}/pulls`);
    expect(document.activeElement).toBe(pickerInput());
  });

  it('puts the chosen row\'s number in the field and closes the page (also a row with a session)', async () => {
    await mount();
    await openSearch();
    await setPickerText('is:open');
    await settle(450);
    await settle(50);
    await pickRow(/pull request #32:/);
    expect(searchDialog()).toBe(1);
    expect(field().textContent).toBe('32');
    expect(onOpened).not.toHaveBeenCalled();
    // At once, not after a rest.
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${REPO.id}/pulls/32`);
    expect(document.body.textContent).toContain('Title of 32');
    expect(openButton().disabled).toBe(false);
  });

  it('puts a number typed in the page in the field on Enter', async () => {
    await mount();
    await type('#77');
    expect(searchDialog()).toBe(1);
    expect(field().textContent).toBe('77');
  });

  it('puts a PR URL in the field as typed, searches nothing for it, and fixes the repository', async () => {
    await mount();
    await openSearch();
    await setPickerText('https://github.com/stablyai/orca/pull/12');
    await settle(450);
    expect(searchPaths).toEqual([]);
    expect(document.body.textContent).toContain('A PR URL. Press Enter to use it.');
    await submitPicker();
    expect(searchDialog()).toBe(1);
    expect(field().textContent).toBe('https://github.com/stablyai/orca/pull/12');
    expect(repoSelect()).toBeNull();
    expect(document.body.textContent).toContain('Title of 12');
  });

  it('does not search the start of a URL either, and Enter does nothing for it', async () => {
    await mount();
    await openSearch();
    await setPickerText('https://gi');
    await settle(450);
    expect(searchPaths).toEqual([]);
    await submitPicker();
    expect(searchDialog()).toBe(2);
    expect(field().textContent).toBe('Number, URL or search');
  });

  it('empties the field when Enter confirms an empty input, and starts the page with the field\'s value', async () => {
    await mount();
    await type('5');
    await openSearch();
    expect(pickerInput()!.value).toBe('5');
    await setPickerText('');
    await submitPicker();
    expect(field().textContent).toBe('Number, URL or search');
    expect(document.body.textContent).not.toContain('Title of 5');
  });

  it('searches the repository a URL fixed, and keeps it for the number that is chosen', async () => {
    await mount();
    await type('https://github.com/stablyai/orca/pull/12');
    searchPaths.length = 0;
    await openSearch();
    // The page's input starts with the URL; searching something else goes to the URL's repository.
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${OTHER_REPO.id}/pulls`);
    await setPickerText('is:open');
    await settle(450);
    expect(searchPaths.length).toBeGreaterThan(0);
    await pickRow(/pull request #31:/);
    expect(field().textContent).toBe('31');
    expect(repoSelect()!.value).toBe(String(OTHER_REPO.id));
    expect(apiGet).toHaveBeenCalledWith(`/api/repos/${OTHER_REPO.id}/pulls/31`);
  });

  it('leaves the field as it was when the page is closed with the X', async () => {
    await mount();
    await type('5');
    await openSearch();
    await act(async () => {
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"]')[1]!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });
    await settle(10);
    expect(searchDialog()).toBe(1);
    expect(field().textContent).toBe('5');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes only the page on a popstate (the system back), leaving the sheet', async () => {
    await mount();
    await openSearch();
    const before = history.length;
    expect(searchDialog()).toBe(2);
    await act(async () => {
      history.back();
    });
    await settle(50);
    expect(searchDialog()).toBe(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(history.length).toBe(before);
  });

  it('takes its history entry back when the page is closed by a choice, so the next back is not a no-op', async () => {
    await mount();
    const push = vi.spyOn(history, 'pushState');
    const back = vi.spyOn(history, 'back');
    await openSearch();
    expect(push).toHaveBeenCalledTimes(1);
    expect(back).not.toHaveBeenCalled();
    await setPickerText('8');
    await submitPicker();
    await settle(20);
    expect(field().textContent).toBe('8');
    expect(back).toHaveBeenCalledTimes(1);
    expect((history.state as Record<string, unknown> | null)?.__serpiffLayer).toBeUndefined();
    push.mockRestore();
    back.mockRestore();
  });

  it('searches a word that only looks like the start of a URL (git, github, www)', async () => {
    await mount();
    await openSearch();
    for (const word of ['git', 'github', 'www']) {
      searchPaths.length = 0;
      await setPickerText(word);
      await settle(450);
      await settle(50);
      expect(searchPaths, word).toEqual([`/api/repos/${REPO.id}/pulls/search?q=${word}`]);
      expect(document.body.textContent).not.toContain('Typing a PR URL…');
    }
    await setPickerText('github.com/no');
    await settle(450);
    expect(document.body.textContent).toContain('Typing a PR URL…');
  });

  it('starts a dropdown\'s token from an empty string, not from a URL in the input', async () => {
    await mount();
    await openSearch();
    await setPickerText('https://github.com/stablyai/orca/pull/12');
    await act(async () => {
      [...document.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Author'))!.click();
    });
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('[data-testid="filter-option"]')].find((b) => b.textContent?.includes('@me'))!.click();
    });
    await settle(50);
    expect(pickerInput()!.value).toBe('author:@me');
    expect(searchPaths.some((p) => p.includes('author%3A%40me'))).toBe(true);
  });

  it('names the repository the page searches', async () => {
    await mount();
    await openSearch();
    const dialog = document.querySelectorAll('[role="dialog"]')[1]!;
    expect(dialog.textContent).toContain(`${REPO.owner}/${REPO.name}`);
  });

  it('does not open the page while there is no repository', async () => {
    reposLoad = Promise.resolve([]);
    await mount();
    expect(field().disabled).toBe(true);
  });
});
