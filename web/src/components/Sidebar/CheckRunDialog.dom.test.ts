// @vitest-environment happy-dom
//
// The check run detail dialog (Issue #427 stage 4, docs/design.md §29 "詳細のダイアログ"): closing
// (×, Esc, the backdrop), what it shows (steps, annotations, output, the log), the annotation
// click that lands on the diff and closes the dialog, a running job's log not being fetched, and
// the dialog not drawing a run the list no longer has. Same raw `createRoot` setup as
// `ChecksPanel.dom.test.ts`; the API wrappers are mocked, `Markdown` is a stub.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type {
  CheckAnnotation,
  CheckLog,
  CheckRunDetail,
  CheckRunItem,
  ChecksInfo,
  FileDiff,
  FileEntry,
  LogLine,
  SessionInfo,
} from '../../api/types';
import { en } from '../../i18n/en';
import { DevelopScopeProvider } from '../../lib/developScope';
import { useAppStore } from '../../store';
import { rememberCheckDialogOpener } from '../../lib/checkDialogOpener';
import { Dialog } from '../Dialog/Dialog';
import { CheckRunDialog } from './CheckRunDialog';

const CHECKS_FORBIDDEN_HINT = en['sidebar.checks.forbiddenHint'];
const CHECKS_RERUN_FORBIDDEN_HINT = en['sidebar.checks.rerunForbiddenHint'];
const CHECK_LOG_FORBIDDEN_HINT = en['sidebar.checks.logForbiddenHint'];

vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));
vi.mock('../Markdown/Markdown', () => ({
  Markdown: ({ rendered }: { rendered: { segments: { type: string; html?: string }[] } }) =>
    createElement('div', { 'data-testid': 'markdown' }, rendered.segments.map((s) => s.html ?? '').join('')),
}));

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

const HEAD = 'a'.repeat(40);

function run(overrides: Partial<CheckRunItem> = {}): CheckRunItem {
  return {
    type: 'check_run',
    id: 11,
    name: 'test',
    workflow: 'CI',
    event: 'pull_request',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    category: 'failing',
    started_at: '2026-10-03T10:00:00Z',
    completed_at: '2026-10-03T10:01:23Z',
    details_url: 'https://github.com/o/r/actions/runs/9/job/11',
    required: false,
    annotations_count: 0,
    actions: { run_id: 9, job_id: 11 },
    ...overrides,
  };
}

function checks(items: CheckRunItem[]): ChecksInfo {
  return {
    head_sha: HEAD,
    summary: { failing: 0, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
    items,
    poll_interval_secs: 0,
  };
}

function annotation(over: Partial<CheckAnnotation> = {}): CheckAnnotation {
  return {
    check_run_id: 11,
    check_name: 'test',
    path: 'a.go',
    start_line: 2,
    end_line: 3,
    start_column: null,
    end_column: null,
    level: 'failure',
    title: 'Bad thing',
    message: 'undefined: x',
    raw_details: null,
    ...over,
  };
}

function detail(over: Partial<CheckRunDetail> = {}): CheckRunDetail {
  return { attempt: 2, steps: [], annotations: [], annotations_truncated: false, output: null, ...over };
}

const line = (text: string, kind: LogLine['kind'] = 'plain', group?: number): LogLine => ({
  kind,
  ...(group !== undefined ? { group } : {}),
  segments: [{ text }],
});

const fileDiff = (lines: number): FileDiff => ({
  rows: Array.from({ length: lines }, (_, i) => ({
    left: { number: i + 1, text: 'x' },
    right: { number: i + 1, text: 'x' },
    kind: 'context' as const,
  })),
  added: 0,
  removed: 0,
  binary: false,
  too_large: false,
  head_sha: HEAD,
  decls: null,
  decls_unavailable: null,
});

const entry = (path: string): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
});

const session = { id: 7, kind: { type: 'pull_request', number: 1 }, head_sha: HEAD } as unknown as SessionInfo;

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
    if (path === '/api/sessions/7/files') return [entry('a.go')];
    if (path === '/api/sessions/7/diff/a.go') return fileDiff(5);
    throw new Error(`unexpected ${path}`);
  });
  useAppStore.setState({ checkDialogRunId: null, conversationDialogOpen: false, selectDecl: vi.fn(), checksRerunAt: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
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

/** Mounts the dialog with `items` as the cached list and the run `openId` asked for. */
async function mount(items: CheckRunItem[], openId: number | null = 11) {
  qc.setQueryData(keys.checks(7), checks(items));
  useAppStore.setState({ checkDialogRunId: openId });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(CheckRunDialog, { sessionId: 7 })));
  });
  await settle();
}

const dialog = () => container.querySelector('[role="dialog"]');
const text = () => container.textContent ?? '';

describe('CheckRunDialog visibility', () => {
  it('renders nothing while closed', async () => {
    await mount([run()], null);
    expect(dialog()).toBeNull();
  });

  it('renders nothing, and resets the id, when the run is not in the list', async () => {
    await mount([run({ id: 12 })], 11);
    expect(dialog()).toBeNull();
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
    expect(getCheckRunDetail).not.toHaveBeenCalled();
  });

  it('closes when the run leaves the list', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    await mount([run()]);
    expect(dialog()).not.toBeNull();
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run({ id: 99, name: 'other' })]));
    });
    await settle(); // react-query notifies its observers on a timer
    expect(dialog()).toBeNull();
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });
});

describe('CheckRunDialog closing', () => {
  beforeEach(() => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
  });

  it('closes with the × button', async () => {
    await mount([run()]);
    await act(async () => {
      (container.querySelector('button[aria-label="Close"]') as HTMLElement).click();
    });
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
    expect(dialog()).toBeNull();
  });

  it('closes with Escape, and swallows it', async () => {
    await mount([run()]);
    const other = vi.fn();
    window.addEventListener('keydown', other);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    window.removeEventListener('keydown', other);
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
    expect(other).not.toHaveBeenCalled();
  });

  describe('with a modal Dialog above it (docs/design.md §48 「ポップアウトの Escape」)', () => {
    let aboveRoot: Root;
    let aboveHost: HTMLDivElement;
    const onCloseAbove = vi.fn();
    const esc = (init: KeyboardEventInit = {}) =>
      act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }));
      });
    beforeEach(async () => {
      onCloseAbove.mockReset();
      await mount([run()]);
      // Mounted after the pop-out, so its listener registers later, as Request reviewers' does.
      aboveHost = document.createElement('div');
      document.body.appendChild(aboveHost);
      aboveRoot = createRoot(aboveHost);
      await act(async () => {
        aboveRoot.render(createElement(Dialog, { title: 'Above', onClose: onCloseAbove }, createElement('button', null, 'b')));
      });
    });
    afterEach(() => {
      act(() => aboveRoot.unmount());
      aboveHost.remove();
    });

    it('leaves Escape to the Dialog: it closes, the pop-out stays', async () => {
      await esc();
      expect(onCloseAbove).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().checkDialogRunId).toBe(11);
    });

    it('closes neither on an Escape during IME composition', async () => {
      await esc({ isComposing: true });
      await esc({ keyCode: 229 });
      expect(onCloseAbove).not.toHaveBeenCalled();
      expect(useAppStore.getState().checkDialogRunId).toBe(11);
    });
  });

  describe('with a modal Dialog opened above it during a re-run confirm', () => {
    it('leaves Escape to the Dialog: only it closes, the confirm stays', async () => {
      await mount([run()]);
      // Confirming first: a state change re-registers the pop-out's listener, so it must happen before
      // the Dialog opens for the pop-out to be the earlier listener (as it is in the app).
      await act(async () => {
        buttons().find((b) => b.textContent === 'Re-run all jobs…')!.click();
      });
      const host = document.createElement('div');
      document.body.appendChild(host);
      const aboveRoot = createRoot(host);
      const onCloseAbove = vi.fn();
      try {
        await act(async () => {
          aboveRoot.render(createElement(Dialog, { title: 'Above', onClose: onCloseAbove }, createElement('button', null, 'b')));
        });
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        expect(onCloseAbove).toHaveBeenCalledTimes(1);
        expect(buttons().find((b) => b.textContent === 'Confirm re-run')).toBeDefined();
        expect(useAppStore.getState().checkDialogRunId).toBe(11);
      } finally {
        act(() => aboveRoot.unmount());
        host.remove();
      }
    });
  });

  it('closes on a click on the backdrop but not inside the dialog', async () => {
    await mount([run()]);
    await act(async () => {
      (dialog() as HTMLElement).click();
    });
    expect(useAppStore.getState().checkDialogRunId).toBe(11);
    await act(async () => {
      (dialog()!.parentElement as HTMLElement).click();
    });
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });

  it('gives focus back to the element that opened it, not to whatever had focus at mount', async () => {
    const opener = document.createElement('button');
    const stolen = document.createElement('button');
    document.body.append(opener, stolen);
    // E.g. the Conversation pop-out closing under the click moved focus to its own button.
    stolen.focus();
    rememberCheckDialogOpener(opener);
    await mount([run()]);
    expect(document.activeElement).toBe(dialog());
    await act(async () => {
      (container.querySelector('button[aria-label="Close"]') as HTMLElement).click();
    });
    expect(document.activeElement).toBe(opener);
    opener.remove();
    stolen.remove();
  });

  it('returns focus to the newest opener after switching rows with the dialog open', async () => {
    const first = document.createElement('button');
    const second = document.createElement('button');
    document.body.append(first, second);
    rememberCheckDialogOpener(first);
    await mount([run({ id: 11 }), run({ id: 12 })]);
    rememberCheckDialogOpener(second);
    await act(async () => {
      useAppStore.getState().setCheckDialogRunId(12);
    });
    await settle();
    await act(async () => {
      (container.querySelector('button[aria-label="Close"]') as HTMLElement).click();
    });
    expect(document.activeElement).toBe(second);
    first.remove();
    second.remove();
  });

  it('has role dialog without aria-modal and takes focus', async () => {
    await mount([run()]);
    expect(dialog()!.getAttribute('aria-modal')).toBeNull();
    expect(document.activeElement).toBe(dialog());
  });
});

describe('CheckRunDialog content', () => {
  it('shows the header: name with workflow, category, duration, attempt and the GitHub link', async () => {
    getCheckRunDetail.mockResolvedValue(detail({ attempt: 2 }));
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    await mount([run()]);
    expect(text()).toContain('CI / test');
    expect(text()).toContain('failing');
    expect(text()).toContain('1m 23s');
    expect(text()).toContain('attempt 2');
    expect(container.querySelector('a[href="https://github.com/o/r/actions/runs/9/job/11"]')).not.toBeNull();
  });

  it('says Loading… while the detail is in flight', async () => {
    getCheckRunDetail.mockReturnValue(new Promise(() => {}));
    await mount([run({ actions: null })]);
    expect(text()).toContain('Loading…');
  });

  it("shows GitHub's message with the permissions hint for a 403 on the detail", async () => {
    getCheckRunDetail.mockRejectedValue(new ApiError(403, 'Resource not accessible'));
    await mount([run({ actions: null })]);
    expect(text()).toContain('Resource not accessible');
    expect(text()).toContain(CHECKS_FORBIDDEN_HINT);
  });

  it('lists the steps with number, name and duration', async () => {
    getCheckRunDetail.mockResolvedValue(
      detail({
        steps: [
          { number: 1, name: 'Set up job', status: 'COMPLETED', conclusion: 'SUCCESS', category: 'success', started_at: '2026-10-03T10:00:00Z', completed_at: '2026-10-03T10:00:03Z' },
          { number: 2, name: 'Run tests', status: 'COMPLETED', conclusion: 'FAILURE', category: 'failing', started_at: null, completed_at: null },
        ],
      }),
    );
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    await mount([run()]);
    const steps = [...container.querySelectorAll('ol li')];
    expect(steps.map((s) => s.textContent)).toEqual(['✓1Set up job3s', '✕2Run tests']);
  });

  it('shows no Steps / Annotations / Output sections when there is nothing', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    await mount([run({ actions: null })]);
    expect(text()).not.toContain('Steps');
    expect(text()).not.toContain('Annotations');
    expect(text()).not.toContain('Output');
    expect(text()).not.toContain('Log');
  });

  it('shows the output title and the rendered summary / text', async () => {
    getCheckRunDetail.mockResolvedValue(
      detail({
        output: {
          title: 'Probe result',
          summary_rendered: { segments: [{ type: 'html', html: 'SUMMARY' }] },
          text_rendered: { segments: [{ type: 'html', html: 'TEXTBODY' }] },
        },
      }),
    );
    await mount([run({ actions: null })]);
    expect(text()).toContain('Probe result');
    expect([...container.querySelectorAll('[data-testid="markdown"]')].map((e) => e.textContent)).toEqual(['SUMMARY', 'TEXTBODY']);
  });

  it('notes when the annotations were truncated', async () => {
    getCheckRunDetail.mockResolvedValue(detail({ annotations: [annotation()], annotations_truncated: true }));
    await mount([run({ actions: null })]);
    expect(text()).toContain('(first 1)');
  });
});

describe('CheckRunDialog detail refresh', () => {
  it('reads the detail again when the list says the run finished', async () => {
    const running = run({ status: 'IN_PROGRESS', conclusion: null, category: 'pending', started_at: '2026-10-03T10:00:00Z', completed_at: null });
    getCheckRunDetail.mockResolvedValue(detail({ steps: [] }));
    await mount([running]);
    expect(getCheckRunDetail).toHaveBeenCalledTimes(1);
    getCheckRunDetail.mockResolvedValue(detail({ annotations: [annotation({ message: 'late annotation' })] }));
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run()]));
    });
    await settle();
    expect(getCheckRunDetail).toHaveBeenCalledTimes(2);
    expect(text()).toContain('late annotation');
  });

  it('reads each run once when switching to another run with the dialog open', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    await mount([run({ id: 11 }), run({ id: 12, actions: null, conclusion: 'SUCCESS', category: 'success' })]);
    expect(getCheckRunDetail).toHaveBeenCalledTimes(1);
    await act(async () => {
      useAppStore.getState().setCheckDialogRunId(12);
    });
    await settle();
    expect(getCheckRunDetail).toHaveBeenCalledTimes(2);
    expect(getCheckRunDetail).toHaveBeenLastCalledWith(7, 12);
  });

  it('does not read it again when the list changes without the run changing', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    await mount([run()]);
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run(), run({ id: 12 })]));
    });
    await settle();
    expect(getCheckRunDetail).toHaveBeenCalledTimes(1);
  });
});

// Issue #1167 (docs/design.md §68): the Develop screen mounts the dialog for a branch session that has a pull request;
// it has no diff, so an annotation is listed and nothing more: no jump, no "outside the diff" mark, no file list read.
describe('CheckRunDialog in the Develop screen', () => {
  const branch = {
    id: 7,
    kind: { type: 'local_branch', name: 'feature/x' },
    head_sha: 'c'.repeat(40),
    branch_pr: { number: 1, title: 'T', state: 'open', head_sha: HEAD },
  } as unknown as SessionInfo;

  async function mountDevelop(sessionInfo: SessionInfo, items: CheckRunItem[]) {
    apiGet.mockImplementation(async (path: string) => {
      if (path.split('?')[0] === '/api/sessions/7') return sessionInfo;
      throw new Error(`unexpected ${path}`);
    });
    qc.setQueryData(keys.checks(7), checks(items));
    useAppStore.setState({ checkDialogRunId: 11 });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(DevelopScopeProvider, { value: true }, createElement(CheckRunDialog, { sessionId: 7 })),
        ),
      );
    });
    await settle();
  }

  it('opens for a branch session (the Review mode draws no dialog for it)', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    await mountDevelop(branch, [run()]);
    expect(dialog()).not.toBeNull();
    useAppStore.setState({ checkDialogRunId: null });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(CheckRunDialog, { sessionId: 7 })));
    });
    useAppStore.setState({ checkDialogRunId: 11 });
    await settle();
    expect(dialog()).toBeNull();
    useAppStore.setState({ checkDialogRunId: null });
  });

  it('lists the annotations without a jump button or an outside mark, and reads no file list', async () => {
    const inDiff = annotation({ path: 'a.go', start_line: 2, end_line: 3, title: 'Bad thing' });
    const outDiff = annotation({ path: '.github', start_line: 1, end_line: 1, title: null, message: 'exit code 3' });
    getCheckRunDetail.mockResolvedValue(detail({ annotations: [outDiff, inDiff] }));
    await mountDevelop(session, [run({ actions: null })]);
    const items = [...container.querySelectorAll('ul li')];
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('.github:1');
    expect(items[1]!.textContent).toContain('a.go:2–3');
    expect(container.querySelector('ul li button')).toBeNull();
    expect(text()).not.toContain('outside the diff');
    expect(apiGet.mock.calls.some(([p]) => p.includes('/files') || p.includes('/diff/'))).toBe(false);
  });
});

describe('CheckRunDialog annotations', () => {
  const inDiff = annotation({ path: 'a.go', start_line: 2, end_line: 3, title: 'Bad thing' });
  const outDiff = annotation({ path: '.github', start_line: 1, end_line: 1, title: null, message: 'Process completed with exit code 3.' });

  it('shows path:line (a range for several lines), title and message in the server order', async () => {
    getCheckRunDetail.mockResolvedValue(detail({ annotations: [outDiff, inDiff] }));
    await mount([run({ actions: null })]);
    const items = [...container.querySelectorAll('ul li')];
    expect(items[0]!.textContent).toContain('.github:1');
    expect(items[1]!.textContent).toContain('a.go:2–3');
    expect(items[1]!.textContent).toContain('Bad thing');
    expect(items[1]!.textContent).toContain('undefined: x');
  });

  it('makes a bound annotation a button and an outside one plain text saying outside the diff', async () => {
    getCheckRunDetail.mockResolvedValue(detail({ annotations: [outDiff, inDiff] }));
    await mount([run({ actions: null })]);
    const items = [...container.querySelectorAll('ul li')];
    expect(items[0]!.querySelector('button')).toBeNull();
    expect(items[0]!.textContent).toContain('outside the diff');
    expect(items[1]!.querySelector('button')).not.toBeNull();
    expect(items[1]!.textContent).not.toContain('outside the diff');
  });

  it("lands on the annotation's end_line on the right side and closes the dialog", async () => {
    getCheckRunDetail.mockResolvedValue(detail({ annotations: [inDiff] }));
    await mount([run({ actions: null })]);
    const selectDecl = useAppStore.getState().selectDecl as unknown as ReturnType<typeof vi.fn>;
    await act(async () => {
      (container.querySelector('ul li button') as HTMLElement).click();
    });
    await settle();
    expect(selectDecl).toHaveBeenCalledTimes(1);
    expect(selectDecl).toHaveBeenCalledWith('a.go', null, {
      unfold: true,
      anchor: { kind: 'row', rowIndex: 2, side: 'right', line: 3 },
      flash: true,
    });
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });

  // docs/design.md §24 "ジャンプはカードが見える状態で着地する" (#800): `useJumpToRow` turns `c` off.
  it('turns hideComments off when the jump lands', async () => {
    getCheckRunDetail.mockResolvedValue(detail({ annotations: [inDiff] }));
    await mount([run({ actions: null })]);
    useAppStore.setState({ hideComments: true });
    await act(async () => {
      (container.querySelector('ul li button') as HTMLElement).click();
    });
    await settle();
    expect(useAppStore.getState().hideComments).toBe(false);
  });
});

describe('CheckRunDialog log', () => {
  // happy-dom lays nothing out, so the virtual list would see a 0-high scroll area and draw no rows.
  const offsets = { h: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'), w: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth') };
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
  });
  afterEach(() => {
    if (offsets.h) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsets.h);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
    if (offsets.w) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsets.w);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth;
  });

  it('does not fetch the log of a running job and says when it will be available', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    await mount([
      run({ status: 'IN_PROGRESS', conclusion: null, category: 'pending', started_at: new Date().toISOString(), completed_at: null }),
    ]);
    expect(getCheckLog).not.toHaveBeenCalled();
    expect(text()).toContain('Logs are available after the job finishes.');
    expect(container.querySelector('a[href="https://github.com/o/r/actions/runs/9/job/11"]')).not.toBeNull();
  });

  it('says the same when the response is available: false', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: false, never_ran: false, truncated: false, lines: [] });
    await mount([run()]);
    expect(getCheckLog).toHaveBeenCalledWith(7, 11);
    expect(text()).toContain('Logs are available after the job finishes.');
  });

  it('says a job that never ran has no log when the response is never_ran: true', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: false, never_ran: true, truncated: false, lines: [] });
    await mount([run({ conclusion: 'CANCELLED', category: 'cancelled' })]);
    expect(getCheckLog).toHaveBeenCalledWith(7, 11);
    expect(text()).toContain('This job did not run, so it has no log.');
    expect(text()).not.toContain('Logs are available after the job finishes.');
  });

  it('does not fetch the log of a skipped job and says it did not run', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    await mount([run({ conclusion: 'SKIPPED', category: 'skipped', started_at: null, completed_at: null })]);
    expect(getCheckLog).not.toHaveBeenCalled();
    expect(text()).toContain('This job did not run, so it has no log.');
  });

  it('does not fetch the log of a queued job either (pending, not started)', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    await mount([run({ status: 'QUEUED', conclusion: null, category: 'pending', started_at: null, completed_at: null })]);
    expect(getCheckLog).not.toHaveBeenCalled();
    expect(text()).toContain('Logs are available after the job finishes.');
  });

  it('keeps the log on screen when a re-read fails, with a note above it', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValueOnce({ available: true, never_ran: false, truncated: false, lines: [line('boom', 'error')] });
    await mount([run()]);
    expect(container.querySelector('[role="log"]')!.textContent).toContain('boom');
    getCheckLog.mockRejectedValue(new ApiError(502, 'GitHub request failed'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.checkLog(7, 11) });
    });
    await settle();
    expect(container.querySelector('[role="log"]')!.textContent).toContain('boom');
    expect(text()).toContain('Failed to refresh the log: GitHub request failed');
  });

  it('shows the refresh failure above the not-available note when the re-read of an unavailable log fails', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValueOnce({ available: false, never_ran: false, truncated: false, lines: [] });
    await mount([run()]);
    getCheckLog.mockRejectedValue(new ApiError(403, 'Resource not accessible'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.checkLog(7, 11) });
    });
    await settle();
    expect(text()).toContain('Failed to refresh the log: Resource not accessible');
    expect(text()).toContain(CHECK_LOG_FORBIDDEN_HINT);
    expect(text()).toContain('Logs are available after the job finishes.');
  });

  it('does not fetch a log for a check run that is not an Actions job', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    await mount([run({ actions: null })]);
    expect(getCheckLog).not.toHaveBeenCalled();
  });

  it('shows the log with the first error fold open and the others closed', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({
      available: true,
      never_ran: false,
      truncated: true,
      lines: [
        line('Run build', 'group_start', 0),
        line('compiling', 'plain', 0),
        line('Run test', 'group_start', 1),
        line('boom', 'error', 1),
        line('[command]go test', 'command'),
      ],
    });
    await mount([run()]);
    expect(text()).toContain('Showing the last 20 MB of the log.');
    const log = container.querySelector('[role="log"]')!;
    const groups = [...log.querySelectorAll('button[aria-expanded]')];
    expect(groups.map((g) => g.getAttribute('aria-expanded'))).toEqual(['false', 'true']);
    expect(log.textContent).toContain('boom');
    expect(log.textContent).not.toContain('compiling');
    // Opening the first fold shows its lines.
    await act(async () => {
      (groups[0] as HTMLElement).click();
    });
    expect(log.textContent).toContain('compiling');
  });

  it('shows the permissions hint for Actions: read on a 403', async () => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockRejectedValue(new ApiError(403, 'Resource not accessible'));
    await mount([run()]);
    expect(text()).toContain('Failed to load the log: Resource not accessible');
    expect(text()).toContain(CHECK_LOG_FORBIDDEN_HINT);
  });
});

const esc = () =>
  act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button')];
const buttonByText = (t: string) => buttons().find((b) => b.textContent === t);
const click = (b: HTMLElement | undefined) =>
  act(async () => {
    b!.click();
  });

describe('CheckRunDialog following a re-run', () => {
  beforeEach(() => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
  });

  it('follows a vanished id to the run of the same name without dropping the dialog, and points the store at it', async () => {
    await mount([run({ id: 11 })]);
    const before = dialog();
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run({ id: 5, name: 'lint' }), run({ id: 21 }), run({ id: 22 })]));
    });
    await settle();
    expect(dialog()).toBe(before);
    expect(useAppStore.getState().checkDialogRunId).toBe(21);
    expect(getCheckRunDetail).toHaveBeenCalledWith(7, 21);
  });

  it('closes when no run of that name is left', async () => {
    await mount([run({ id: 11 })]);
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run({ id: 5, name: 'lint' })]));
    });
    await settle();
    expect(dialog()).toBeNull();
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });
});

describe('CheckRunDialog re-run buttons', () => {
  beforeEach(() => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
    rerunChecks.mockResolvedValue(undefined);
  });

  it('shows the three buttons for an Actions job with a failing run', async () => {
    await mount([run()]);
    expect(buttonByText('Re-run failed jobs…')).toBeDefined();
    expect(buttonByText('Re-run all jobs…')).toBeDefined();
    expect(buttonByText('Re-run this job…')).toBeDefined();
  });

  it('shows none of them on a .ts.net host (docs/design.md §94)', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    try {
      await mount([run()]);
      expect(buttonByText('Re-run failed jobs…')).toBeUndefined();
      expect(buttonByText('Re-run all jobs…')).toBeUndefined();
      expect(buttonByText('Re-run this job…')).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('leaves out Re-run failed jobs when no run of that workflow run is failing; other workflow runs do not count', async () => {
    await mount([
      run({ category: 'success', conclusion: 'SUCCESS' }),
      run({ id: 12, actions: { run_id: 10, job_id: 12 } }),
    ]);
    expect(buttonByText('Re-run failed jobs…')).toBeUndefined();
    expect(buttonByText('Re-run all jobs…')).toBeDefined();
    expect(buttonByText('Re-run this job…')).toBeDefined();
  });

  it('shows them for a running job too', async () => {
    await mount([run({ category: 'pending', status: 'IN_PROGRESS', conclusion: null, completed_at: null })]);
    expect(buttonByText('Re-run all jobs…')).toBeDefined();
  });

  it('shows none for a check run that is not an Actions job', async () => {
    await mount([run({ actions: null, workflow: null })]);
    expect(text()).not.toContain('Re-run');
  });

  it('turns into Confirm re-run on the first press without sending, and sends the body on the second', async () => {
    await mount([run()]);
    await click(buttonByText('Re-run failed jobs…'));
    expect(rerunChecks).not.toHaveBeenCalled();
    expect(buttonByText('Confirm re-run')).toBeDefined();
    expect(buttonByText('Re-run all jobs…')).toBeDefined();
    await click(buttonByText('Confirm re-run'));
    expect(rerunChecks).toHaveBeenCalledWith(7, { kind: 'failed', run_id: 9 });
  });

  it('sends kind all with the run id, and kind job with the job id', async () => {
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await click(buttonByText('Confirm re-run'));
    expect(rerunChecks).toHaveBeenLastCalledWith(7, { kind: 'all', run_id: 9 });
    await settle();
    await click(buttonByText('Re-run this job…'));
    await click(buttonByText('Confirm re-run'));
    expect(rerunChecks).toHaveBeenLastCalledWith(7, { kind: 'job', job_id: 11 });
  });

  it('moves the confirm to the button pressed next', async () => {
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await click(buttonByText('Re-run this job…'));
    expect(buttons().filter((b) => b.textContent === 'Confirm re-run')).toHaveLength(1);
    expect(buttonByText('Re-run all jobs…')).toBeDefined();
    expect(buttonByText('Re-run this job…')).toBeUndefined();
    expect(rerunChecks).not.toHaveBeenCalled();
  });

  it('goes back after 3 seconds', async () => {
    await mount([run()]);
    // After the mount: `settle` itself waits on a real `setTimeout`.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await click(buttonByText('Re-run all jobs…'));
      await act(async () => {
        vi.advanceTimersByTime(2999);
      });
      expect(buttonByText('Confirm re-run')).toBeDefined();
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(buttonByText('Confirm re-run')).toBeUndefined();
      expect(buttonByText('Re-run all jobs…')).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes back on a click elsewhere in the dialog', async () => {
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await click(container.querySelector('h2') as HTMLElement);
    expect(buttonByText('Confirm re-run')).toBeUndefined();
    expect(dialog()).not.toBeNull();
  });

  it('takes the confirm back on Escape without closing, and closes on the next Escape', async () => {
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await esc();
    expect(buttonByText('Confirm re-run')).toBeUndefined();
    expect(dialog()).not.toBeNull();
    expect(useAppStore.getState().checkDialogRunId).toBe(11);
    await esc();
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });

  it('says Re-running… on the button being sent only, the others keeping their text and being aria-disabled', async () => {
    let resolve!: () => void;
    rerunChecks.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await click(buttonByText('Confirm re-run'));
    const sending = buttons().filter((b) => b.textContent === 'Re-running…');
    expect(sending).toHaveLength(1);
    const others = ['Re-run failed jobs…', 'Re-run this job…'].map((t) => buttonByText(t)!);
    expect(others.every((b) => b.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(sending[0].getAttribute('aria-disabled')).toBe('true');
    // Presses meanwhile do nothing: no second send, and no Confirm either.
    await click(others[1]);
    await click(others[1]);
    expect(rerunChecks).toHaveBeenCalledTimes(1);
    expect(others[1].textContent).toBe('Re-run this job…');
    await act(async () => resolve());
    await settle();
    expect(buttonByText('Re-run all jobs…')).toBeDefined();
  });

  it('on success reads the list again and stamps the time', async () => {
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    useAppStore.setState({ selectedSessionId: 7 });
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await click(buttonByText('Confirm re-run'));
    await settle();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.checks(7) });
    expect(useAppStore.getState().checksRerunAt).toEqual(expect.any(Number));
    expect(text()).not.toContain('Failed to re-run');
  });

  it("shows GitHub's message without the permission hint for already running", async () => {
    rerunChecks.mockRejectedValue(new ApiError(403, 'This workflow is already running', undefined, undefined, undefined, undefined, 'already_running'));
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await click(buttonByText('Confirm re-run'));
    await settle();
    expect(text()).toContain('Failed to re-run: This workflow is already running');
    expect(text()).not.toContain(CHECKS_RERUN_FORBIDDEN_HINT);
    expect(useAppStore.getState().checksRerunAt).toBeNull();
  });

  it('adds the Actions: write hint to another 403, and clears the error on the next press', async () => {
    rerunChecks.mockRejectedValue(new ApiError(403, 'Resource not accessible by personal access token'));
    await mount([run()]);
    await click(buttonByText('Re-run all jobs…'));
    await click(buttonByText('Confirm re-run'));
    await settle();
    expect(text()).toContain('Failed to re-run: Resource not accessible by personal access token');
    expect(text()).toContain(CHECKS_RERUN_FORBIDDEN_HINT);
    await click(buttonByText('Re-run all jobs…'));
    expect(text()).not.toContain('Failed to re-run');
  });
});

describe('CheckRunDialog focus and switching', () => {
  beforeEach(() => {
    getCheckRunDetail.mockResolvedValue(detail());
    getCheckLog.mockResolvedValue({ available: true, never_ran: false, truncated: false, lines: [] });
  });

  it('keeps the focus inside the dialog when it follows a run to a new id', async () => {
    await mount([run({ id: 11 })]);
    const d = dialog() as HTMLElement;
    (buttonByText('Re-run all jobs…') as HTMLElement).focus();
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run({ id: 21 })]));
    });
    await settle();
    expect(dialog()).toBe(d);
    expect(d.contains(document.activeElement)).toBe(true);
  });

  it('does not take the focus from an input elsewhere when it follows a run', async () => {
    const input = document.createElement('input');
    document.body.append(input);
    await mount([run({ id: 11 })]);
    input.focus();
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run({ id: 21 })]));
    });
    await settle();
    expect(dialog()).not.toBeNull();
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it('does not take the focus back to the row on close when it has been moved elsewhere', async () => {
    const opener = document.createElement('button');
    const input = document.createElement('input');
    document.body.append(opener, input);
    rememberCheckDialogOpener(opener);
    await mount([run({ id: 11 })]);
    input.focus();
    await esc();
    expect(document.activeElement).toBe(input);
    opener.remove();
    input.remove();
  });

  it('gives the focus back to the row of the followed run when the opener has been re-created', async () => {
    const row = (id: number) => {
      const b = document.createElement('button');
      b.dataset.checkRunId = String(id);
      document.body.append(b);
      return b;
    };
    const opener = row(11);
    rememberCheckDialogOpener(opener);
    await mount([run({ id: 11 })]);
    // The re-run re-keys the rows: the old button is gone, a new one stands for the new id.
    opener.remove();
    const fresh = row(21);
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run({ id: 21 })]));
    });
    await settle();
    await esc();
    expect(document.activeElement).toBe(fresh);
    fresh.remove();
  });

  it('does not follow with the previous row\'s name after switching to another row', async () => {
    await mount([run({ id: 11, name: 'test' }), run({ id: 12, name: 'lint' })]);
    await act(async () => {
      useAppStore.getState().setCheckDialogRunId(12);
    });
    await settle();
    await act(async () => {
      qc.setQueryData(keys.checks(7), checks([run({ id: 21, name: 'test' })]));
    });
    await settle();
    expect(dialog()).toBeNull();
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });
});
