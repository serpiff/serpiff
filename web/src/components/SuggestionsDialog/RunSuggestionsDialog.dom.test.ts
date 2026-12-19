// @vitest-environment happy-dom
//
// The Suggestions run dialog (Issue #347, docs/design.md §24 "画面"): the
// options and what is sent ("up to N files", PR title/description only for a PR
// session), Run's request, the `custom` text limit, the last choice kept in
// `localStorage`, a 409 / other failure shown inside the dialog, Esc to close.
// Same raw `createRoot` setup as `CallsTree.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { FileEntry, SessionInfo, StartSuggestionRunBody, SuggestionsResponse } from '../../api/types';
import { RUN_PREFERENCES_KEY } from '../../lib/suggestionPrefs';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { RunSuggestionsDialog } from './RunSuggestionsDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getSuggestions = vi.fn<(id: number) => Promise<SuggestionsResponse>>();
const postSuggestionRun = vi.fn<(id: number, body: StartSuggestionRunBody) => Promise<{ run_id: number }>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getSuggestions: (id: number) => getSuggestions(id),
  postSuggestionRun: (id: number, body: StartSuggestionRunBody) => postSuggestionRun(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function file(path: string, overrides: Partial<FileEntry> = {}): FileEntry {
  return {
    path,
    kind: { type: 'modified' },
    added: 3,
    removed: 1,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
    ...overrides,
  };
}
const FILES = [file('a.go'), file('b.go'), file('gen.go', { generated: true }), file('vendor.go', { viewed_pattern: true }), file('logo.png', { image: { base: null, head: null } as never })];

const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) } as SessionInfo;
const LOCAL = { ...PR, kind: { type: 'local_branch', name: 'x' } } as SessionInfo;

/** A real dialog drawn after (above) the one under test, in its own root. */
function openDialogAbove(): () => void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const above = createRoot(host);
  act(() => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
  return () => {
    act(() => above.unmount());
    host.remove();
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function route(info: SessionInfo, running = false) {
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return info;
    if (path === '/api/sessions/7/files') return FILES;
    throw new Error(`unexpected ${path}`);
  });
  getSuggestions.mockResolvedValue({
    running: running ? ({ id: 1, status: 'running' } as never) : null,
    latest: null,
    summary: null,
    suggestions: [],
  });
}

beforeEach(() => {
  localStorage.clear();
  apiGet.mockReset();
  getSuggestions.mockReset();
  postSuggestionRun.mockReset().mockResolvedValue({ run_id: 1 });
  useAppStore.setState({ selectedSessionId: 7, suggestionRunDialogOpen: true });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ suggestionRunDialogOpen: false });
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(RunSuggestionsDialog)));
  });
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function runButton(): HTMLButtonElement {
  return [...container.querySelectorAll('button')].find((b) => b.textContent === 'Run')!;
}

async function pick(select: HTMLSelectElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function type(textarea: HTMLTextAreaElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function skipBox(): HTMLInputElement {
  return container.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

async function toggleSkip() {
  await act(async () => {
    skipBox().click();
  });
}

describe('RunSuggestionsDialog', () => {
  it('renders nothing while closed', async () => {
    useAppStore.setState({ suggestionRunDialogOpen: false });
    route(PR);
    await mount();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('is a modal dialog with the presets, the models and Opus / Review (English) preselected', async () => {
    route(PR);
    await mount();
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const selects = container.querySelectorAll('select');
    expect([...selects[0]!.options].map((o) => o.textContent)).toEqual(['Review (English)', 'Review (日本語)', 'Custom']);
    expect([...selects[1]!.options].map((o) => o.textContent)).toEqual(['Opus', 'Sonnet']);
    expect(selects[0]!.value).toBe('review_en');
    expect(selects[1]!.value).toBe('opus');
  });

  it('says what is sent: the PR title and description plus up to N files, with the skipped kinds named', async () => {
    route(PR);
    await mount();
    expect(container.textContent).toContain("The pull request's title and description");
    expect(container.textContent).toContain('up to 2 files');
    expect(container.textContent).toContain('(generated, Viewed-pattern, binary and image files are left out)');
    expect(container.textContent).toContain('nothing is published to GitHub until you Accept');
    expect(container.textContent).toContain('and the review comments on the diff, so Claude does not repeat them');
  });

  it('leaves the PR title and description out for a local_branch session', async () => {
    route(LOCAL);
    await mount();
    expect(container.textContent).not.toContain('title and description');
    expect(container.textContent).toContain('up to 2 files');
    expect(container.textContent).toContain('(including denied ones), so Claude does not repeat them');
    expect(container.textContent).not.toContain('review comments');
  });

  it('Run posts the chosen preset and model, remembers them and closes', async () => {
    route(PR);
    await mount();
    const selects = container.querySelectorAll('select');
    await pick(selects[0]!, 'review_ja');
    await pick(selects[1]!, 'sonnet');
    await act(async () => {
      runButton().click();
    });
    expect(postSuggestionRun).toHaveBeenCalledWith(7, { preset: 'review_ja', model: 'sonnet', skip_unreviewed: true });
    expect(JSON.parse(localStorage.getItem(RUN_PREFERENCES_KEY)!)).toEqual({ preset: 'review_ja', model: 'sonnet', customPrompt: '', skipUnreviewed: true });
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(false);
  });

  it('starts from the remembered choice', async () => {
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ preset: 'custom', model: 'sonnet', customPrompt: 'Look at locks' }));
    route(PR);
    await mount();
    const selects = container.querySelectorAll('select');
    expect(selects[0]!.value).toBe('custom');
    expect(selects[1]!.value).toBe('sonnet');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Look at locks');
  });

  it('a custom run sends the trimmed text; blank or over 8 KiB disables Run', async () => {
    route(PR);
    await mount();
    await pick(container.querySelectorAll('select')[0]!, 'custom');
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(runButton().disabled).toBe(true);
    await type(textarea, 'x'.repeat(8 * 1024 + 1));
    expect(runButton().disabled).toBe(true);
    expect(container.textContent).toContain('over 8 KiB');
    await type(textarea, '  Check the locking  ');
    expect(runButton().disabled).toBe(false);
    await act(async () => {
      runButton().click();
    });
    expect(postSuggestionRun).toHaveBeenCalledWith(7, { preset: 'custom', model: 'opus', skip_unreviewed: true, custom_prompt: 'Check the locking' });
  });

  it('shows a 409 as "in progress" inside the dialog and stays open', async () => {
    route(PR);
    postSuggestionRun.mockRejectedValue(new ApiError(409, 'a run is already in progress'));
    await mount();
    await act(async () => {
      runButton().click();
    });
    expect(container.textContent).toContain('A run is already in progress.');
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(true);
  });

  it('shows any other failure inside the dialog', async () => {
    route(PR);
    postSuggestionRun.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    await act(async () => {
      runButton().click();
    });
    expect(container.textContent).toContain('Failed to start the run: boom');
  });

  it('disables Run while a run is in flight', async () => {
    route(PR, true);
    await mount();
    expect(runButton().disabled).toBe(true);
  });

  it('Ctrl+Enter (and Cmd+Enter) runs, from the capture phase', async () => {
    route(PR);
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    });
    expect(postSuggestionRun).toHaveBeenCalledWith(7, { preset: 'review_en', model: 'opus', skip_unreviewed: true });
    postSuggestionRun.mockClear();
    useAppStore.setState({ suggestionRunDialogOpen: true });
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    });
    expect(postSuggestionRun).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+Enter and Escape do nothing while another dialog is drawn above it', async () => {
    route(PR);
    await mount();
    const removeAbove = openDialogAbove();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    removeAbove();
    expect(postSuggestionRun).not.toHaveBeenCalled();
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(true);
  });

  it('puts the focus back where it was when it closes', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    route(PR);
    await mount();
    expect(document.activeElement).toBe(container.querySelector('select'));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('closes on Escape', async () => {
    route(PR);
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(false);
  });

  describe('skip generated and Viewed-pattern files (Issue #821)', () => {
    it('has the checkbox, on by default, after the model and the custom text', async () => {
      route(PR);
      await mount();
      expect(skipBox().checked).toBe(true);
      expect(skipBox().closest('label')!.textContent).toBe('Skip generated files and files matching the Viewed patterns');
      const model = container.querySelectorAll('select')[1]!;
      expect(model.compareDocumentPosition(skipBox()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await pick(container.querySelectorAll('select')[0]!, 'custom');
      const textarea = container.querySelector('textarea')!;
      expect(textarea.compareDocumentPosition(skipBox()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(container.textContent).toContain('generated, Viewed-pattern, binary and image files are left out');
    });

    it('toggling it changes "up to N files" and the note at once', async () => {
      route(PR);
      await mount();
      expect(container.textContent).toContain('up to 2 files');
      await toggleSkip();
      expect(skipBox().checked).toBe(false);
      expect(container.textContent).toContain('up to 4 files');
      expect(container.textContent).toContain('(binary and image files are left out)');
      await toggleSkip();
      expect(container.textContent).toContain('up to 2 files');
    });

    it('Run posts skip_unreviewed: false when off and remembers it', async () => {
      route(PR);
      await mount();
      await toggleSkip();
      await act(async () => {
        runButton().click();
      });
      expect(postSuggestionRun).toHaveBeenCalledWith(7, { preset: 'review_en', model: 'opus', skip_unreviewed: false });
      expect(JSON.parse(localStorage.getItem(RUN_PREFERENCES_KEY)!).skipUnreviewed).toBe(false);
    });

    it('starts from the remembered choice', async () => {
      localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ skipUnreviewed: false }));
      route(PR);
      await mount();
      expect(skipBox().checked).toBe(false);
      expect(container.textContent).toContain('up to 4 files');
    });
  });
});

describe('RunSuggestionsDialog on the shared Dialog (docs/design.md §48)', () => {
  const press = async (init: KeyboardEventInit) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    await act(async () => void document.dispatchEvent(e));
    return e;
  };

  it('closes only when front-most, and ignores Escape during IME composition', async () => {
    route(PR);
    await mount();
    await press({ key: 'Escape', keyCode: 229 });
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(true);
    const removeAbove = openDialogAbove();
    await press({ key: 'Escape' });
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(true);
    removeAbove();
    await press({ key: 'Escape' });
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(false);
  });

  it('keeps Tab inside the dialog', async () => {
    route(PR);
    await mount();
    (document.activeElement as HTMLElement).blur();
    const e = await press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(container.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
  });

  it('does not close when a press started inside ends on the backdrop', async () => {
    route(PR);
    await mount();
    const frame = container.querySelector('[role="dialog"]')!;
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      frame.parentElement!.click();
    });
    expect(useAppStore.getState().suggestionRunDialogOpen).toBe(true);
  });
});
