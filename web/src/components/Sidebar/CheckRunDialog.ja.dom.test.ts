// @vitest-environment happy-dom
//
// The check run detail dialog in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the header,
// the re-run buttons and their confirm, the re-run failure (with the permission hint, but none for
// "already running" by the server's `code`), the Steps and the Log read the dictionary's `ja` side.
// The English side is in `CheckRunDialog.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { CheckLog, CheckRunDetail, CheckRunItem, ChecksInfo, SessionInfo } from '../../api/types';
import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { CheckRunDialog } from './CheckRunDialog';

vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));
vi.mock('../Markdown/Markdown', () => ({ Markdown: () => null }));

const HEAD = 'a'.repeat(40);
const session = { id: 7, kind: { type: 'pull_request', number: 1 }, head_sha: HEAD } as unknown as SessionInfo;

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getCheckRunDetail = vi.fn<(id: number, runId: number) => Promise<CheckRunDetail>>();
const getCheckLog = vi.fn<(id: number, jobId: number) => Promise<CheckLog>>();
const rerunChecks = vi.fn<(id: number, body: unknown) => Promise<void>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getCheckRunDetail: (id: number, runId: number) => getCheckRunDetail(id, runId),
  getCheckLog: (id: number, jobId: number) => getCheckLog(id, jobId),
  rerunChecks: (id: number, body: unknown) => rerunChecks(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item: CheckRunItem = {
  type: 'check_run',
  id: 11,
  name: 'test',
  workflow: 'CI',
  event: 'pull_request',
  status: 'COMPLETED',
  conclusion: 'FAILURE',
  category: 'failing',
  started_at: '2026-10-03T10:00:00Z',
  completed_at: '2026-10-03T10:02:03Z',
  details_url: 'https://github.com/o/r/actions/runs/9/job/11',
  required: false,
  annotations_count: 0,
  actions: { run_id: 9, job_id: 11 },
};
const checks: ChecksInfo = {
  head_sha: HEAD,
  summary: { failing: 1, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
  items: [item],
  poll_interval_secs: 0,
};
const detail: CheckRunDetail = {
  attempt: 2,
  steps: [
    { number: 1, name: 'Checkout', category: 'success', started_at: '2026-10-03T10:00:00Z', completed_at: '2026-10-03T10:00:05Z' },
  ] as unknown as CheckRunDetail['steps'],
  annotations: [],
  annotations_truncated: false,
  output: null,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  apiGet.mockReset();
  getCheckRunDetail.mockReset();
  getCheckLog.mockReset();
  rerunChecks.mockReset();
  apiGet.mockImplementation(async (path: string) => {
    if (path.split('?')[0] === '/api/sessions/7') return session;
    throw new Error(`unexpected ${path}`);
  });
  getCheckRunDetail.mockResolvedValue(detail);
  getCheckLog.mockResolvedValue({ available: false, never_ran: false, truncated: false, lines: [] } as unknown as CheckLog);
  useAppStore.setState({ language: 'ja', checkDialogRunId: 11, conversationDialogOpen: false, checksRerunAt: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.checks(7), checks);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en', checkDialogRunId: null });
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(CheckRunDialog, { sessionId: 7 })));
  });
  await settle();
}
const text = () => container.textContent ?? '';
const buttonByText = (t: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t);
const click = (b: HTMLElement | undefined) =>
  act(async () => {
    b!.click();
  });

describe('CheckRunDialog in Japanese', () => {
  it('words the header, the Steps and the Log', async () => {
    await mount();
    expect(text()).toContain('失敗');
    expect(text()).toContain('2回目の試行');
    expect(text()).toContain('2分3秒');
    expect(text()).toContain('ステップ');
    expect(text()).toContain('5秒');
    expect(text()).toContain('ログ');
    expect(text()).toContain('ログはジョブが終わってから見られます');
    const close = container.querySelector('button[aria-label="閉じる"]');
    expect(close?.getAttribute('title')).toBe('閉じる（Esc）');
  });

  it('words the re-run buttons and the confirm', async () => {
    await mount();
    expect(buttonByText('失敗したジョブを再実行する…')).toBeDefined();
    expect(buttonByText('すべてのジョブを再実行する…')).toBeDefined();
    expect(buttonByText('このジョブを再実行する…')).toBeDefined();
    await click(buttonByText('すべてのジョブを再実行する…'));
    expect(buttonByText('再実行を確定する')).toBeDefined();
  });

  it('words the re-run failure, with the hint for a 403 and none for already running', async () => {
    rerunChecks.mockRejectedValue(new ApiError(403, 'Resource not accessible'));
    await mount();
    await click(buttonByText('すべてのジョブを再実行する…'));
    await click(buttonByText('再実行を確定する'));
    await settle();
    expect(text()).toContain('再実行できませんでした（Resource not accessible）');
    expect(text()).toContain(ja['sidebar.checks.rerunForbiddenHint']);

    rerunChecks.mockRejectedValue(
      new ApiError(403, 'This workflow is already running', undefined, undefined, undefined, undefined, 'already_running'),
    );
    await click(buttonByText('すべてのジョブを再実行する…'));
    await click(buttonByText('再実行を確定する'));
    await settle();
    expect(text()).toContain('再実行できませんでした（This workflow is already running）');
    expect(text()).not.toContain(ja['sidebar.checks.rerunForbiddenHint']);
  });
});
