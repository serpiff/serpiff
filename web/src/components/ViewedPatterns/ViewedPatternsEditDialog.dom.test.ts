// @vitest-environment happy-dom
//
// `ViewedPatternsEditDialog` (Issue #773, docs/design.md §40 「画面」): the repository's name in the
// title, the form starting from the saved settings, the live count a moment after typing, a
// refused pattern's line (while typing and on Save), what Save sends, and where the dialog goes
// next (the confirmation when it was opened from there).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RepoSettings, ViewedPatternsMatches } from '../../api/types';
import { OTHER_REPO, REPO, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { COUNT_DEBOUNCE_MS, ViewedPatternsEditDialog } from './ViewedPatternsEditDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SID = SESSION_INFO.id;
const SETTINGS: RepoSettings = { viewed_patterns: '*_test.go\n', viewed_patterns_auto: false, viewed_patterns_confirm: true, max_managed_worktrees: null, auto_review_sessions: false, auto_review_sessions_since: null };
const MATCHES = (toMark: number, already: number): ViewedPatternsMatches => ({
  head: 'a'.repeat(40),
  patterns: '',
  to_mark: Array.from({ length: toMark }, (_, i) => ({ path: `f${i}`, status: { type: 'modified' as const }, changed_since_viewed: false })),
  already_viewed: Array.from({ length: already }, (_, i) => ({ path: `g${i}`, status: { type: 'modified' as const }, auto_viewed: false })),
});

function invalid(message: string, line?: number): ApiError {
  return new ApiError(400, message, undefined, undefined, undefined, undefined, 'invalid_pattern', undefined, undefined, line);
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  apiGet.mockReset();
  apiPut.mockReset();
  apiPost.mockReset();
  useAppStore.setState({ toasts: [] });
  apiGet.mockImplementation(async (path) => {
    if (path === `/api/repos/${REPO.id}/settings`) return SETTINGS;
    if (path === `/api/sessions/${SID}/viewed-patterns/matches`) return MATCHES(2, 1);
    if (path === `/api/sessions/${SID}/viewed-patterns/matches?patterns=${encodeURIComponent('*.snap')}`) return MATCHES(1, 0);
    if (path === `/api/sessions/${SID}/viewed-patterns/matches?patterns=${encodeURIComponent('[')}`) {
      throw invalid('unclosed character class', 1);
    }
    throw new Error(`unexpected ${path}`);
  });
  useAppStore.setState({ viewedPatternsDialog: { kind: 'edit', sessionId: SID } });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(SID), SESSION_INFO);
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ viewedPatternsDialog: null });
});

async function settle(ms = 0) {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  }
}

async function unmount() {
  await act(async () => root.unmount());
  container.remove();
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ViewedPatternsEditDialog)));
  });
  await settle();
}

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`no button ${text}`);
  return found;
}

function textarea(): HTMLTextAreaElement {
  return container.querySelector('textarea') as HTMLTextAreaElement;
}

async function type(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea(), value);
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function checkbox(label: string): HTMLInputElement {
  const el = [...container.querySelectorAll('label')].find((l) => l.textContent?.trim() === label);
  return el?.querySelector('input') as HTMLInputElement;
}

describe('ViewedPatternsEditDialog', () => {
  it('starts from the saved settings and names the repository', async () => {
    await mount();
    expect(container.querySelector('h2')?.textContent).toBe('Viewed patterns — noi/serpiff');
    expect(container.textContent).toContain('One pattern per line (.gitignore syntax)');
    expect(textarea().value).toBe('*_test.go\n');
    expect(checkbox('Run when a session is created').checked).toBe(false);
    expect(checkbox('Ask before marking files viewed').checked).toBe(true);
    // The saved patterns' matches: 2 to mark + 1 already viewed.
    expect(container.textContent).toContain('Matches 3 files in this session');
  });

  it('focuses the textarea once the settings have arrived', async () => {
    await mount();
    expect(document.activeElement).toBe(textarea());
  });

  it('focuses the dialog itself while the settings are still on their way', async () => {
    apiGet.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(textarea().disabled).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('asks for the count of the typed text only after a pause', async () => {
    await mount();
    await type('*.snap');
    const typedPath = `/api/sessions/${SID}/viewed-patterns/matches?patterns=${encodeURIComponent('*.snap')}`;
    expect(apiGet).not.toHaveBeenCalledWith(typedPath);
    await settle(COUNT_DEBOUNCE_MS + 50);
    expect(apiGet).toHaveBeenCalledWith(typedPath);
    expect(container.textContent).toContain('Matches 1 files in this session');
  });

  it('shows the refused line while typing', async () => {
    await mount();
    await type('[');
    await settle(COUNT_DEBOUNCE_MS + 50);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Line 1: unclosed character class');
    expect(textarea().getAttribute('aria-invalid')).toBe('true');
  });

  it('shows only the message when the server names no line', async () => {
    await mount();
    apiPut.mockRejectedValue(invalid('bad pattern'));
    await type('x');
    await act(async () => button('Apply…').click());
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('bad pattern');
  });

  describe('Apply', () => {
    const toasts = () => useAppStore.getState().toasts.map((t) => t.text);
    const markBody = { paths: ['f0', 'f1'], expected_head: 'a'.repeat(40) };

    it('has only Cancel and Apply…, and no Save', async () => {
      await mount();
      expect([...container.querySelectorAll('button')].map((b) => b.textContent?.trim()).filter((t) => t === 'Cancel' || t === 'Save' || /Apply/.test(t ?? ''))).toEqual([
        'Cancel',
        'Apply…',
      ]);
    });

    it('is Apply (no ellipsis) when not asking first', async () => {
      await mount();
      await act(async () => checkbox('Ask before marking files viewed').click());
      expect(button('Apply').disabled).toBe(false);
    });

    it('is enabled unedited with patterns, and disabled unedited with empty patterns', async () => {
      await mount();
      expect(button('Apply…').disabled).toBe(false);
      await unmount();

      apiGet.mockImplementation(async (path) => {
        if (path === `/api/repos/${REPO.id}/settings`) return { ...SETTINGS, viewed_patterns: '' };
        if (path === `/api/sessions/${SID}/viewed-patterns/matches`) return MATCHES(0, 0);
        throw new Error(`unexpected ${path}`);
      });
      qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(keys.session(SID), SESSION_INFO);
      qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await mount();
      expect(button('Apply…').disabled).toBe(true);
      // Typing a pattern makes it an edit with something to apply.
      await type('*.snap');
      expect(button('Apply…').disabled).toBe(false);
    });

    it('is enabled for patterns emptied by an edit (Apply then just saves)', async () => {
      await mount();
      await type('  \n# only a comment\n');
      expect(button('Apply…').disabled).toBe(false);
    });

    it('with an edit saves first, then swaps to the confirmation (fromEdit)', async () => {
      await mount();
      apiPut.mockResolvedValue(SETTINGS);
      await type('*.snap');
      await act(async () => button('Apply…').click());
      await settle();
      expect(apiPut).toHaveBeenCalledTimes(1);
      expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, {
        viewed_patterns: '*.snap',
        viewed_patterns_auto: false,
        viewed_patterns_confirm: true,
      });
      expect(apiPost).not.toHaveBeenCalled();
      expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, fromEdit: true });
      expect(qc.getQueryData(keys.repoSettings(REPO.id))).toEqual(SETTINGS);
    });

    it('without an edit does not save and swaps to the confirmation (fromEdit)', async () => {
      await mount();
      await act(async () => button('Apply…').click());
      await settle();
      expect(apiPut).not.toHaveBeenCalled();
      expect(apiPost).not.toHaveBeenCalled();
      expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, fromEdit: true });
    });

    it('without an edit marks with a toast, unsaved, when not asking first', async () => {
      const unconfirmed = { ...SETTINGS, viewed_patterns_confirm: false };
      apiGet.mockImplementation(async (path) => {
        if (path === `/api/repos/${REPO.id}/settings`) return unconfirmed;
        if (path === `/api/sessions/${SID}/viewed-patterns/matches`) return MATCHES(2, 1);
        throw new Error(`unexpected ${path}`);
      });
      apiPost.mockResolvedValue({ marked: ['f0', 'f1'] });
      await mount();
      await act(async () => button('Apply').click());
      await settle();
      expect(apiPut).not.toHaveBeenCalled();
      expect(apiPost).toHaveBeenCalledWith(`/api/sessions/${SID}/viewed-patterns/mark`, markBody);
      expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
      expect(toasts().length).toBe(1);
    });

    it('with an edit saves the whole form, then closes and marks with a toast when not asking first', async () => {
      await mount();
      const saved = { viewed_patterns: '*.snap', viewed_patterns_auto: true, viewed_patterns_confirm: false };
      apiPut.mockResolvedValue(saved);
      apiPost.mockResolvedValue({ marked: ['f0', 'f1'] });
      await type('*.snap');
      await act(async () => checkbox('Run when a session is created').click());
      await act(async () => checkbox('Ask before marking files viewed').click());
      await act(async () => button('Apply').click());
      await settle();
      expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, saved);
      expect(qc.getQueryData(keys.repoSettings(REPO.id))).toEqual(saved);
      expect(apiPost).toHaveBeenCalledWith(`/api/sessions/${SID}/viewed-patterns/mark`, markBody);
      expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
      expect(toasts().length).toBe(1);
      expect(toasts()[0]).not.toBe('No files to mark');
    });

    it('with the patterns emptied saves and closes without applying', async () => {
      await mount();
      apiPut.mockResolvedValue({ ...SETTINGS, viewed_patterns: '' });
      await type('');
      await act(async () => button('Apply…').click());
      await settle();
      expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, {
        viewed_patterns: '',
        viewed_patterns_auto: false,
        viewed_patterns_confirm: true,
      });
      expect(apiPost).not.toHaveBeenCalled();
      expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
      expect(toasts()).toEqual([]);
    });

    it('does not apply when the save is refused, and shows the line in the dialog', async () => {
      await mount();
      apiPut.mockRejectedValue(invalid('unclosed character class', 3));
      await type('a\nb\n[');
      await act(async () => button('Apply…').click());
      await settle();
      expect(container.querySelector('[role="alert"]')?.textContent).toBe('Line 3: unclosed character class');
      expect(apiPost).not.toHaveBeenCalled();
      expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'edit', sessionId: SID });
      expect(toasts()).toEqual([]);
    });
  });

  it('closes with Cancel and the × without saving, even when a draft was typed', async () => {
    await mount();
    await type('*.snap');
    await act(async () => button('Cancel').click());
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(apiPut).not.toHaveBeenCalled();

    useAppStore.setState({ viewedPatternsDialog: { kind: 'edit', sessionId: SID } });
    await settle();
    await act(async () => (container.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('closes with Escape without saving', async () => {
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(apiPut).not.toHaveBeenCalled();
  });
});

describe('ViewedPatternsEditDialog on the shared Dialog (docs/design.md §48)', () => {
  const press = async (init: KeyboardEventInit) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    await act(async () => void document.dispatchEvent(e));
    return e;
  };

  it('moves the focus to the textarea once the settings have arrived', async () => {
    await mount();
    expect(document.activeElement).toBe(textarea());
  });

  it('takes no Escape during IME composition or while a dialog is above it', async () => {
    await mount();
    await press({ key: 'Escape', isComposing: true });
    expect(useAppStore.getState().viewedPatternsDialog).not.toBeNull();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    act(() => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    await press({ key: 'Escape' });
    expect(useAppStore.getState().viewedPatternsDialog).not.toBeNull();
    act(() => above.unmount());
    host.remove();
    await press({ key: 'Escape' });
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
  });

  it('keeps Tab inside the dialog', async () => {
    await mount();
    (document.activeElement as HTMLElement).blur();
    const e = await press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(container.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
  });

  it('does not close when a press started inside ends on the backdrop', async () => {
    await mount();
    const frame = container.querySelector('[role="dialog"]')!;
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      frame.parentElement!.click();
    });
    expect(useAppStore.getState().viewedPatternsDialog).not.toBeNull();
  });
});
