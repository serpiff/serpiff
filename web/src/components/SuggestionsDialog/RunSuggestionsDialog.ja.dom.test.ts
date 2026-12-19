// @vitest-environment happy-dom
//
// The Suggestions run dialog in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the labels and
// the note read the dictionary's `ja` side, and the failure is kept as the error and worded when drawn, so a
// language change re-words it. The English side is in `RunSuggestionsDialog.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { FileEntry, SessionInfo, StartSuggestionRunBody, SuggestionsResponse } from '../../api/types';
import { RUN_PREFERENCES_KEY } from '../../lib/suggestionPrefs';
import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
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
  useAppStore.setState({ language: 'ja' });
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
  useAppStore.setState({ language: 'en' });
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


const runBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent === ja['common.run'])!;

describe('RunSuggestionsDialog in Japanese', () => {
  it('reads the labels, what is sent and the note in Japanese', async () => {
    route(PR);
    await mount();
    const text = container.textContent ?? '';
    expect(text).toContain(ja['sidebar.suggestions.run.title']);
    expect(text).toContain(ja['sidebar.suggestions.run.instructions']);
    expect(text).toContain(ja['sidebar.suggestions.run.skip']);
    expect(text).toContain(ja['sidebar.suggestions.run.sendsPrText']);
    expect(text).toContain('差分（最大2ファイル。生成ファイル、Viewedパターンに一致するファイル、バイナリファイル、画像ファイルは除きます）');
    expect(text).toContain('ローカルのclaudeコマンドを実行します。');
    expect(text).toContain('自分の保留中のレビューに加わるだけです');
    expect(container.querySelector('code')?.textContent).toBe('claude');
    expect(runBtn()).toBeTruthy();
  });

  it('starts on the Japanese review and names the presets in Japanese', async () => {
    route(PR);
    await mount();
    const select = container.querySelector('select') as HTMLSelectElement;
    const options = [...select.querySelectorAll('option')];
    expect(options.map((o) => o.textContent)).toEqual([
      ja['sidebar.suggestions.preset.reviewEn'],
      ja['sidebar.suggestions.preset.reviewJa'],
      ja['sidebar.suggestions.preset.custom'],
    ]);
    expect(options.map((o) => o.textContent)).toEqual(['レビュー（English）', 'レビュー（日本語）', 'カスタム']);
    expect(select.value).toBe('review_ja');
  });

  it('keeps the selection when the language changes while open', async () => {
    route(PR);
    await mount();
    await act(async () => {
      useAppStore.setState({ language: 'en' });
    });
    expect((container.querySelector('select') as HTMLSelectElement).value).toBe('review_ja');
  });

  it('keeps the stored preset', async () => {
    localStorage.setItem(RUN_PREFERENCES_KEY, JSON.stringify({ preset: 'review_en', model: 'opus' }));
    route(PR);
    await mount();
    expect((container.querySelector('select') as HTMLSelectElement).value).toBe('review_en');
  });

  it('re-words a failed start when the language changes', async () => {
    route(PR);
    postSuggestionRun.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    await act(async () => {
      runBtn().click();
    });
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(container.textContent).toContain('実行を開始できませんでした（boom）');
    await act(async () => {
      useAppStore.setState({ language: 'en' });
    });
    expect(container.textContent).toContain('Failed to start the run: boom');
    expect(container.textContent).not.toContain('実行を開始できませんでした');
  });
});
