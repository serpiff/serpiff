// @vitest-environment happy-dom
//
// The Checks panel in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the rows, the time,
// the empty and loading texts and the permission hint read the dictionary's `ja` side; a rate-limited 403
// (by the server's `code`) gets no hint. The English side is in `ChecksPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { useChecks } from '../../api/queries';
import type { CheckAnnotationsInfo, CheckItem, CheckRunItem, ChecksInfo } from '../../api/types';
import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { ChecksPanel } from './ChecksPanel';
import { apiErrorWithCode } from '../../api/apiErrorWithCode';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const getChecks = vi.fn<(id: number) => Promise<ChecksInfo>>();
const getCheckAnnotations = vi.fn<(id: number) => Promise<CheckAnnotationsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getChecks: (id: number) => getChecks(id),
  getCheckAnnotations: (id: number) => getCheckAnnotations(id),
  apiGet: async (path: string) => {
    if (path.split('?')[0] === '/api/sessions/7') return { id: 7, kind: { type: 'pull_request', number: 1 }, head_sha: 'a'.repeat(40) };
    throw new Error(`unexpected ${path}`);
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function run(overrides: Partial<CheckRunItem> = {}): CheckRunItem {
  return {
    type: 'check_run',
    id: 1,
    name: 'build',
    workflow: null,
    event: null,
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    category: 'failing',
    started_at: '2026-10-03T10:00:00Z',
    completed_at: '2026-10-03T10:01:23Z',
    details_url: 'https://github.com/o/r/runs/1',
    required: true,
    annotations_count: 0,
    actions: null,
    ...overrides,
  };
}

function info(items: CheckItem[]): ChecksInfo {
  return {
    head_sha: 'a'.repeat(40),
    summary: { failing: 0, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
    items,
    poll_interval_secs: 0,
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  getChecks.mockReset();
  getCheckAnnotations.mockReset();
  useAppStore.setState({ language: 'ja', checkDialogRunId: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  act(() => root.unmount());
  container.remove();
});

function Owner() {
  useChecks(7, true);
  return createElement(ChecksPanel, { sessionId: 7, active: true });
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Owner)));
  });
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe('ChecksPanel in Japanese', () => {
  it('words the category mark, 必須 and the time of a row', async () => {
    getChecks.mockResolvedValue(info([run()]));
    await mount();
    expect(container.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('失敗');
    expect(container.textContent).toContain('必須');
    expect(container.textContent).toContain('1分23秒');
  });

  it('words the empty state', async () => {
    getChecks.mockResolvedValue(info([]));
    await mount();
    expect(container.textContent).toContain('このコミットのチェックはありません');
  });

  it("puts GitHub's message in the parentheses and adds the permission hint for a 403", async () => {
    getChecks.mockRejectedValue(new ApiError(403, 'Resource not accessible by personal access token'));
    await mount();
    expect(container.textContent).toContain('チェックを読み込めませんでした（Resource not accessible by personal access token）');
    expect(container.textContent).toContain(ja['sidebar.checks.forbiddenHint']);
    expect(container.textContent).toContain('Checks: read');
  });

  it('adds no hint for a rate-limited 403 (by code)', async () => {
    getChecks.mockRejectedValue(
      apiErrorWithCode(403, 'API rate limit exceeded', 'rate_limited'),
    );
    await mount();
    expect(container.textContent).toContain('チェックを読み込めませんでした（API rate limit exceeded）');
    expect(container.textContent).not.toContain(ja['sidebar.checks.forbiddenHint']);
  });
});
