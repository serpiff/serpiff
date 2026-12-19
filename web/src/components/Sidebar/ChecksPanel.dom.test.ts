// @vitest-environment happy-dom
//
// The Checks panel (Issue #427, docs/design.md §29 "区画"): rows in the server's order with a
// category mark, `workflow / name`, `Required`, the time; a status's description and `↗`;
// the empty state; GitHub's message (and the permissions hint for a 403) on failure; a click
// opening the row's link through §17's `openExternal`. Same raw `createRoot` setup as
// `SuggestionsPanel.dom.test.ts`; `getChecks` is mocked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { CheckAnnotation, CheckAnnotationsInfo, CheckItem, CheckRunItem, CheckStatusItem, ChecksInfo, FileDiff, FileEntry, SessionInfo } from '../../api/types';
import { en } from '../../i18n/en';
import { useChecks } from '../../api/queries';
import { DevelopScopeProvider } from '../../lib/developScope';
import { useAppStore } from '../../store';
import { ChecksPanel } from './ChecksPanel';

const CHECKS_FORBIDDEN_HINT = en['sidebar.checks.forbiddenHint'];

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const openExternal = vi.fn<(href: string, isApp: boolean) => unknown>();
vi.mock('../../lib/externalLink', () => ({
  openExternal: (href: string, isApp: boolean) => openExternal(href, isApp),
}));

const getChecks = vi.fn<(id: number) => Promise<ChecksInfo>>();
const getCheckAnnotations = vi.fn<(id: number) => Promise<CheckAnnotationsInfo>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getChecks: (id: number) => getChecks(id),
  getCheckAnnotations: (id: number) => getCheckAnnotations(id),
  apiGet: (path: string) => apiGet(path),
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
    conclusion: 'SUCCESS',
    category: 'success',
    started_at: '2026-10-03T10:00:00Z',
    completed_at: '2026-10-03T10:01:23Z',
    details_url: 'https://github.com/o/r/runs/1',
    required: false,
    annotations_count: 0,
    actions: null,
    ...overrides,
  };
}

function status(overrides: Partial<CheckStatusItem> = {}): CheckStatusItem {
  return {
    type: 'status',
    context: 'ci/deploy',
    state: 'SUCCESS',
    category: 'success',
    description: null,
    target_url: 'https://ci.example/1',
    created_at: null,
    required: false,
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
  apiGet.mockReset();
  openExternal.mockReset();
  useAppStore.setState({ checkDialogRunId: null, conversationDialogOpen: false });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// `SidebarPanels` owns the list's fetching and polling (`useChecks`); the panel only reads it.
function Owner({ active }: { active: boolean }) {
  useChecks(7, true);
  return createElement(ChecksPanel, { sessionId: 7, active });
}

async function mount(active = true) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Owner, { active })));
  });
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function rows(): HTMLElement[] {
  return [...container.querySelectorAll('li > *')] as HTMLElement[];
}

describe('ChecksPanel running time', () => {
  const runningItem = () =>
    run({ id: 2, name: 'going', status: 'IN_PROGRESS', conclusion: null, category: 'pending', started_at: new Date(Date.now()).toISOString(), completed_at: null });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function tick(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it('advances every second while the panel is open', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    getChecks.mockResolvedValue(info([runningItem()]));
    await mount();
    await tick(0);
    expect(rows()[0]!.textContent).toContain('0s…');
    await tick(3000);
    expect(rows()[0]!.textContent).toContain('3s…');
  });

  it('does not tick while the panel is folded', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    getChecks.mockResolvedValue(info([runningItem()]));
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    await mount(false);
    await tick(0);
    const before = rows()[0]!.textContent;
    await tick(5000);
    expect(rows()[0]!.textContent).toBe(before);
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it('clears the interval when unmounted', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    getChecks.mockResolvedValue(info([runningItem()]));
    await mount();
    await tick(0);
    act(() => root.unmount());
    qc.clear(); // react-query's own gc timers are not what is being checked
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(container);
  });

  it('catches up at once and ticks again when opened from folded', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    getChecks.mockResolvedValue(info([runningItem()]));
    await mount(false);
    await tick(10_000);
    expect(rows()[0]!.textContent).toMatch(/(^|\D)0s…/);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(Owner, { active: true })));
    });
    await tick(0);
    expect(rows()[0]!.textContent).toMatch(/(^|\D)10s…/);
    await tick(2000);
    expect(rows()[0]!.textContent).toMatch(/(^|\D)12s…/);
  });
});

describe('ChecksPanel', () => {
  it('lists the items in the given order with a category mark each', async () => {
    getChecks.mockResolvedValue(
      info([
        run({ id: 1, name: 'test', conclusion: 'FAILURE', category: 'failing' }),
        run({ id: 2, name: 'e2e', status: 'QUEUED', conclusion: null, category: 'pending', started_at: null, completed_at: null }),
        run({ id: 3, name: 'cancelled-job', conclusion: 'CANCELLED', category: 'cancelled' }),
        run({ id: 4, name: 'lint' }),
        run({ id: 5, name: 'size', conclusion: 'NEUTRAL', category: 'neutral' }),
        run({ id: 6, name: 'docs', conclusion: 'SKIPPED', category: 'skipped' }),
      ]),
    );
    await mount();
    expect(rows().map((r) => r.querySelector('[role="img"]')?.textContent)).toEqual(['✕', '●', '⊘', '✓', '○', '–']);
    expect(rows().map((r) => r.querySelector('[role="img"]')?.getAttribute('aria-label'))).toEqual([
      'failing',
      'pending',
      'cancelled',
      'success',
      'neutral',
      'skipped',
    ]);
    expect(rows()[0]!.textContent).toContain('test');
    expect(rows()[3]!.textContent).toContain('lint');
  });

  it('shows workflow / name for an Actions job, name alone otherwise, context for a status, and Required', async () => {
    getChecks.mockResolvedValue(
      info([
        run({ id: 1, name: 'test', workflow: 'CI', actions: { run_id: 1, job_id: 1 }, required: true }),
        run({ id: 2, name: 'codecov' }),
        status({ context: 'ci/deploy' }),
      ]),
    );
    await mount();
    const [job, plain, st] = rows();
    expect(job!.textContent).toContain('CI / test');
    expect(job!.textContent).toContain('Required');
    expect(plain!.textContent).toContain('codecov');
    expect(plain!.textContent).not.toContain('Required');
    expect(st!.textContent).toContain('ci/deploy');
  });

  it('shows the duration of a finished run, the elapsed time and an ellipsis for a running one', async () => {
    const started = new Date(Date.now() - 95_000).toISOString();
    getChecks.mockResolvedValue(
      info([
        run({ id: 1, name: 'done' }),
        run({ id: 2, name: 'going', status: 'IN_PROGRESS', conclusion: null, category: 'pending', started_at: started, completed_at: null }),
      ]),
    );
    await mount();
    expect(rows()[0]!.textContent).toContain('1m 23s');
    expect(rows()[1]!.textContent).toMatch(/1m 3\ds…/);
  });

  it('shows a status description and ↗, and no ↗ when the status has no link', async () => {
    getChecks.mockResolvedValue(
      info([
        status({ context: 'a', description: 'Deploy failed' }),
        status({ context: 'b', target_url: null, description: 'No link' }),
      ]),
    );
    await mount();
    const [a, b] = rows();
    expect(a!.textContent).toContain('Deploy failed');
    expect(a!.textContent).toContain('↗');
    expect(b!.textContent).toContain('No link');
    expect(b!.textContent).not.toContain('↗');
    expect(a!.tagName).toBe('A');
    expect(b!.tagName).toBe('DIV');
  });

  it('keeps the list and adds a refresh error line when a refetch fails', async () => {
    getChecks.mockResolvedValueOnce(info([run({ name: 'lint' })]));
    await mount();
    getChecks.mockRejectedValue(new ApiError(403, 'Resource not accessible'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['session', 7, 'checks'] });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.textContent).toContain('lint');
    expect(container.textContent).toContain('Failed to refresh checks: Resource not accessible');
    expect(container.textContent).toContain('Checks: read');
  });

  it('shows the refresh error above the empty state when a refetch of an empty list fails', async () => {
    getChecks.mockResolvedValueOnce(info([]));
    await mount();
    getChecks.mockRejectedValue(new ApiError(502, 'GitHub request failed'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['session', 7, 'checks'] });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.textContent).toContain('Failed to refresh checks: GitHub request failed');
    expect(container.textContent).toContain('No checks for this commit');
  });

  it('says so when there are no checks', async () => {
    getChecks.mockResolvedValue(info([]));
    await mount();
    expect(container.textContent).toContain('No checks for this commit');
  });

  it("shows GitHub's message in the panel, with the permissions hint for a 403", async () => {
    getChecks.mockRejectedValue(new ApiError(403, 'Resource not accessible by personal access token'));
    await mount();
    expect(container.textContent).toContain('Resource not accessible by personal access token');
    expect(container.textContent).toContain(CHECKS_FORBIDDEN_HINT);
    expect(container.textContent).toContain('Checks: read');
  });

  it('shows the message without the hint for another failure', async () => {
    getChecks.mockRejectedValue(new ApiError(502, 'GitHub request failed'));
    await mount();
    expect(container.textContent).toContain('GitHub request failed');
    expect(container.textContent).not.toContain('Checks: read');
  });

  it("opens a status's target_url as an external link, and a check run's row opens the detail dialog instead", async () => {
    getChecks.mockResolvedValue(info([status({ target_url: 'https://ci.example/9' }), run({ id: 5, details_url: 'https://github.com/o/r/runs/5' })]));
    await mount();
    const [st, cr] = rows();
    expect(st!.tagName).toBe('A');
    expect(cr!.tagName).toBe('BUTTON');
    await act(async () => {
      st!.click();
    });
    expect(openExternal).toHaveBeenLastCalledWith('https://ci.example/9', false);
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
    await act(async () => {
      cr!.click();
    });
    expect(useAppStore.getState().checkDialogRunId).toBe(5);
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it('opens the dialog for a check run without a details_url too', async () => {
    getChecks.mockResolvedValue(info([run({ id: 6, details_url: null })]));
    await mount();
    await act(async () => {
      rows()[0]!.click();
    });
    expect(useAppStore.getState().checkDialogRunId).toBe(6);
  });

  it('does nothing on a click when a status has no link', async () => {
    getChecks.mockResolvedValue(info([status({ target_url: null })]));
    await mount();
    await act(async () => {
      rows()[0]!.click();
    });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('adds no observer of its own: the list has one fetching observer (the owner), so one poll timer', async () => {
    getChecks.mockResolvedValue(info([run()]));
    await mount();
    const query = qc.getQueryCache().find({ queryKey: ['session', 7, 'checks'], exact: true });
    expect(query).toBeDefined();
    const fetching = query!.observers.filter((o) => o.options.enabled !== false);
    expect(fetching).toHaveLength(1);
    expect(getChecks).toHaveBeenCalledTimes(1);
  });
});

describe('ChecksPanel "N outside the diff" (Issue #427)', () => {
  const HEAD = 'a'.repeat(40);
  const annotation = (over: Partial<CheckAnnotation>): CheckAnnotation => ({
    check_run_id: 1,
    check_name: 'build',
    path: 'a.go',
    start_line: 2,
    end_line: 2,
    start_column: null,
    end_column: null,
    level: 'failure',
    title: null,
    message: 'm',
    raw_details: null,
    ...over,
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

  function setup(annotations: CheckAnnotation[], head = HEAD) {
    getChecks.mockResolvedValue(
      info([run({ id: 1, name: 'build', annotations_count: annotations.length }), run({ id: 2, name: 'lint' })]),
    );
    getCheckAnnotations.mockResolvedValue({ head_sha: head, truncated: false, annotations });
    const session = { id: 7, kind: { type: 'pull_request', number: 1 }, head_sha: HEAD } as unknown as SessionInfo;
    apiGet.mockImplementation(async (path: string) => {
      if (path.split('?')[0] === '/api/sessions/7') return session;
      if (path === '/api/sessions/7/files') return [entry('a.go'), entry('b.go')];
      if (path === '/api/sessions/7/diff/a.go') return fileDiff(5);
      if (path === '/api/sessions/7/diff/b.go') return fileDiff(5);
      throw new Error(`unexpected ${path}`);
    });
  }

  it('counts the annotations that bind to no line of the diff on the check run\'s second line', async () => {
    setup([
      annotation({ path: 'README.md' }),
      annotation({ path: '.github' }),
      annotation({ path: 'a.go', end_line: 99 }),
      annotation({ path: 'a.go', end_line: 2 }),
    ]);
    await mount();
    expect(rows()[0]!.textContent).toContain('3 outside the diff');
    expect(rows()[1]!.textContent).not.toContain('outside the diff');
  });

  it('says nothing until the file list has arrived', async () => {
    setup([annotation({ path: 'README.md' })]);
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((path: string) =>
      path === '/api/sessions/7/files' ? new Promise(() => {}) : original(path),
    );
    await mount();
    expect(container.textContent).not.toContain('outside the diff');
  });

  it('says nothing when every annotation binds', async () => {
    setup([annotation({ path: 'a.go', end_line: 2 }), annotation({ path: 'b.go', end_line: 5 })]);
    await mount();
    expect(container.textContent).not.toContain('outside the diff');
  });

  it("does not use annotations of another head than the session's", async () => {
    setup([annotation({ path: 'README.md' })], 'b'.repeat(40));
    await mount();
    expect(container.textContent).not.toContain('outside the diff');
  });

  // docs/design.md §68: the Develop screen has no diff, so no count and no read of the file list or the diffs.
  it('says nothing in the Develop screen, even for a pull request session, and reads no file list', async () => {
    setup([annotation({ path: 'README.md' }), annotation({ path: 'a.go', end_line: 99 })]);
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(DevelopScopeProvider, { value: true }, createElement(Owner, { active: true }))),
      );
    });
    for (let i = 0; i < 3; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(rows()).toHaveLength(2);
    expect(container.textContent).not.toContain('outside the diff');
    expect(apiGet.mock.calls.some(([p]) => p.includes('/files') || p.includes('/diff/'))).toBe(false);
    // §68: which commit the results are of, only here.
    expect(container.querySelector('[data-checks-commit]')?.textContent).toBe('for aaaaaaa');
  });

  it('does not say which commit in the Review mode', async () => {
    setup([]);
    await mount();
    expect(container.querySelector('[data-checks-commit]')).toBeNull();
  });
});
