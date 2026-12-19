// @vitest-environment happy-dom
//
// The Suggestions panel (Issue #347, docs/design.md §24 "画面"): what it lists
// (open and current per file, older commits with `at <sha7>` and no Accept,
// the collapsed Denied), what a `local_branch` session is not offered (Accept,
// Accept all), Accept all (N) with N = open and current, and the run info.
// Same raw `createRoot` setup as `CallsTree.dom.test.ts`; `apiGet` is routed by
// URL, the mutating wrappers and `useJumpTo` are mocked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo, Suggestion, SuggestionRun, SuggestionsResponse } from '../../api/types';
import { useAppStore } from '../../store';
import { SuggestionsPanel } from './SuggestionsPanel';

vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));
vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getSuggestions = vi.fn<(id: number) => Promise<SuggestionsResponse>>();
const acceptAllSuggestions = vi.fn<(id: number) => Promise<unknown>>();
const denyAllSuggestions = vi.fn<(id: number, ids: number[]) => Promise<unknown>>();
const deleteSuggestions = vi.fn<(id: number, ids: number[]) => Promise<unknown>>();
const putSuggestionState = vi.fn<(id: number, suggestionId: number, state: string) => Promise<unknown>>();
const acceptSuggestion = vi.fn<(id: number, suggestionId: number, body?: string) => Promise<unknown>>();
// `confirmAction` asks in the page's own dialog (docs/design.md §48), which these tests do not mount: it is
// answered by the `window.confirm` stub each test sets.
vi.mock('../../lib/tauri', async (importOriginal) =>
  (await import('../../testing/confirmViaWindow')).confirmViaWindow(await importOriginal<typeof import('../../lib/tauri')>()),
);
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getSuggestions: (id: number) => getSuggestions(id),
  acceptAllSuggestions: (id: number) => acceptAllSuggestions(id),
  denyAllSuggestions: (id: number, ids: number[]) => denyAllSuggestions(id, ids),
  deleteSuggestions: (id: number, ids: number[]) => deleteSuggestions(id, ids),
  putSuggestionState: (id: number, suggestionId: number, state: string) => putSuggestionState(id, suggestionId, state),
  acceptSuggestion: (id: number, suggestionId: number, body?: string) => acceptSuggestion(id, suggestionId, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);

function session(kind: SessionInfo['kind']): SessionInfo {
  return { id: 7, kind, head_sha: HEAD, merge_base_sha: BASE } as SessionInfo;
}
const PR = session({ type: 'pull_request', number: 3 });
const LOCAL = session({ type: 'local_branch', name: 'feature' });

let nextId = 1;
function sg(overrides: Partial<Suggestion> = {}): Suggestion {
  return {
    id: nextId++,
    run_id: 1,
    path: 'a.go',
    side: 'right',
    line: 12,
    start_line: null,
    body: 'Body text\nsecond line',
    body_html: '<p>Body text</p>',
    contains_link: false,
    state: 'open',
    head_sha: HEAD,
    merge_base_sha: BASE,
    decided_at: null,
    accepted_comment_id: null,
    ...overrides,
  };
}

const RUN: SuggestionRun = {
  id: 1,
  preset: 'review_en',
  custom_prompt: null,
  model: 'opus',
  status: 'done',
  error: null,
  dropped: 2,
  files_not_sent: ['big.go', 'gen.go'],
  started_at: '2026-09-30T10:00:00Z',
  finished_at: '2026-09-30T10:00:26Z',
  head_sha: HEAD,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function routeApi(info: SessionInfo, data: Partial<SuggestionsResponse>) {
  const body: SuggestionsResponse = { running: null, latest: null, summary: null, suggestions: [], ...data };
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return info;
    throw new Error(`unexpected ${path}`);
  });
  getSuggestions.mockResolvedValue(body);
}

beforeEach(() => {
  nextId = 1;
  apiGet.mockReset();
  getSuggestions.mockReset();
  acceptAllSuggestions.mockReset();
  denyAllSuggestions.mockReset();
  deleteSuggestions.mockReset();
  putSuggestionState.mockReset();
  acceptSuggestion.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SuggestionsPanel, { sessionId: 7 })));
  });
  // The two reads (session, suggestions) settle over a few ticks.
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function settleTicks() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function buttons(label: string): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')].filter((b) => b.textContent === label);
}

describe('SuggestionsPanel', () => {
  it('lists open, current suggestions per file with a line label and the first line', async () => {
    routeApi(PR, { suggestions: [sg({ line: 12 }), sg({ side: 'left', line: 4, path: 'b.go' })] });
    await mount();
    expect(container.textContent).toContain('a.go');
    expect(container.textContent).toContain('b.go');
    expect(container.textContent).toContain('R12');
    expect(container.textContent).toContain('L4');
    expect(container.textContent).toContain('Body text');
    expect(container.textContent).not.toContain('second line');
    expect(buttons('Accept')).toHaveLength(2);
    expect(buttons('Deny')).toHaveLength(2);
  });

  it('Accept all (N) counts only open and current suggestions', async () => {
    routeApi(PR, {
      suggestions: [sg(), sg(), sg({ head_sha: OLD }), sg({ state: 'denied' }), sg({ state: 'accepted' })],
    });
    await mount();
    expect(buttons('Accept all (2)')).toHaveLength(1);
  });

  it('runs Accept all and reports it in a toast', async () => {
    routeApi(PR, { suggestions: [sg(), sg()] });
    acceptAllSuggestions.mockResolvedValue({ accepted: [{ id: 1, comment: {} }, { id: 2, comment: {} }], failed: [] });
    useAppStore.setState({ toasts: [] });
    await mount();
    await act(async () => {
      buttons('Accept all (2)')[0]!.click();
    });
    expect(acceptAllSuggestions).toHaveBeenCalledWith(7);
    expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Accepted 2 suggestions');
  });

  it('lists an older-commit suggestion as "at <sha7>" with Deny but no Accept', async () => {
    routeApi(PR, { suggestions: [sg({ head_sha: OLD })] });
    await mount();
    expect(container.textContent).toContain('at ccccccc');
    expect(buttons('Accept')).toHaveLength(0);
    expect(buttons('Deny')).toHaveLength(1);
    expect(buttons('Accept all (1)')).toHaveLength(0);
  });

  it('does not list an accepted suggestion', async () => {
    routeApi(PR, { suggestions: [sg({ state: 'accepted', body: 'Gone' })] });
    await mount();
    expect(container.textContent).not.toContain('Gone');
  });

  it('collapses Denied (N); opening it shows Restore and Accept (current only)', async () => {
    routeApi(PR, { suggestions: [sg({ state: 'denied', body: 'Denied A' }), sg({ state: 'denied', head_sha: OLD, body: 'Denied B' })] });
    await mount();
    expect(container.textContent).toContain('Denied (2)');
    expect(container.textContent).not.toContain('Denied A');
    await act(async () => {
      [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Denied'))!.click();
    });
    expect(container.textContent).toContain('Denied A');
    expect(buttons('Restore')).toHaveLength(2);
    expect(buttons('Accept')).toHaveLength(1); // only the one that still lines up
  });

  it('a denied suggestion made against another merge-base gets no Accept (not current)', async () => {
    routeApi(PR, { suggestions: [sg({ state: 'denied', body: 'Denied A', merge_base_sha: OLD })] });
    await mount();
    await act(async () => {
      [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Denied'))!.click();
    });
    expect(buttons('Restore')).toHaveLength(1);
    expect(buttons('Accept')).toHaveLength(0);
  });

  it('offers no Accept and no Accept all in a local_branch session, but keeps Deny and Restore', async () => {
    routeApi(LOCAL, { suggestions: [sg(), sg({ state: 'denied', body: 'Denied A' })] });
    await mount();
    expect(buttons('Accept')).toHaveLength(0);
    expect(container.textContent).not.toContain('Accept all');
    expect(buttons('Deny')).toHaveLength(1);
    await act(async () => {
      [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Denied'))!.click();
    });
    expect(buttons('Restore')).toHaveLength(1);
    expect(buttons('Accept')).toHaveLength(0);
  });

  it('shows the last run: model, duration, dropped and files not sent', async () => {
    routeApi(PR, { latest: RUN, suggestions: [sg()] });
    await mount();
    expect(container.textContent).toContain('Opus');
    expect(container.textContent).toContain('26s');
    expect(container.textContent).toContain('2 dropped');
    expect(container.textContent).toContain('2 files not sent');
  });

  it('shows a failed run\'s error and a canceled run', async () => {
    routeApi(PR, { latest: { ...RUN, status: 'failed', error: 'claude not found', dropped: 0, files_not_sent: [] } });
    await mount();
    expect(container.textContent).toContain('claude not found');
    act(() => root.unmount());
    root = createRoot(container);
    qc.clear();
    routeApi(PR, { latest: { ...RUN, status: 'canceled', dropped: 0, files_not_sent: [] } });
    await mount();
    expect(container.textContent).toContain('Canceled');
  });

  it('shows the running line with Cancel', async () => {
    routeApi(PR, { running: { ...RUN, status: 'running', finished_at: null } });
    await mount();
    expect(container.textContent).toContain('Running…');
    expect(buttons('Cancel')).toHaveLength(1);
  });

  it('shows the summary with Contains link and Copy, without Deny / Restore, in PR and local_branch sessions', async () => {
    const summary = { run_id: 1, text: 'All good', html: '<p>All good</p>', contains_link: true };
    for (const s of [PR, LOCAL]) {
      routeApi(s, { summary });
      await mount();
      expect(container.textContent).toContain('All good');
      expect(container.textContent).toContain('Contains link');
      expect(buttons('Copy')).toHaveLength(1);
      expect(buttons('Deny')).toHaveLength(0);
      expect(buttons('Restore')).toHaveLength(0);
      act(() => root.unmount());
      root = createRoot(container);
      qc.clear();
    }
  });

  it('draws the suggestion rows and Accept all / Deny all above the summary, and the summary above Denied (N)', async () => {
    const summary = { run_id: 1, text: 'All good', html: '<p>All good</p>', contains_link: false };
    routeApi(PR, {
      summary,
      suggestions: [sg({ body: 'Open row' }), sg({ state: 'denied', body: 'Denied row' })],
    });
    await mount();
    const find = (text: string) =>
      [...container.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent?.startsWith(text))[0]!;
    const row = find('Open row');
    const acceptAll = find('Accept all');
    const denyAll = find('Deny all');
    const summaryHead = find('✦ Summary');
    const deniedHead = find('Denied (1)');
    const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(row, acceptAll)).toBe(true);
    // [Deny all, Accept all]: the primary is at the right end (docs/design.md §46).
    expect(before(denyAll, acceptAll)).toBe(true);
    expect(before(acceptAll, summaryHead)).toBe(true);
    expect(before(summaryHead, deniedHead)).toBe(true);
  });

  it('shows the summary as a read-only report: Copy and label counts, no summary Deny / Restore / trash', async () => {
    const body = (text: string) => ({ body: text });
    for (const s of [PR, LOCAL]) {
      routeApi(s, {
        summary: { run_id: 1, text: 'x', html: '<p>Body</p>', contains_link: false },
        suggestions: [
          sg({ run_id: 1, ...body('[must]\nA') }),
          sg({ run_id: 1, state: 'denied', ...body('[MUST]\nB') }),
          sg({ run_id: 1, state: 'accepted', ...body('[nits]\nC') }),
          sg({ run_id: 1, ...body('plain') }),
          sg({ run_id: 2, ...body('[imo]\nD') }),
        ],
      });
      await mount();
      expect(container.textContent).toContain('Body');
      expect(container.textContent).toContain('must 2 · imo 0 · nits 1 · other 1');
      expect(buttons('Copy')).toHaveLength(1);
      expect(container.querySelectorAll('button[aria-label="Delete the Claude summary"]')).toHaveLength(0);
      expect(container.textContent).not.toContain('Added to review');
      act(() => root.unmount());
      root = createRoot(container);
      qc.clear();
    }
  });

  it('shows no label counts when no suggestion of the run carries a label', async () => {
    routeApi(PR, {
      summary: { run_id: 1, text: 'x', html: '<p>Body</p>', contains_link: false },
      suggestions: [sg({ run_id: 1, body: 'plain' })],
    });
    await mount();
    expect(container.textContent).not.toContain('must 0');
    expect(container.querySelector('[class*="labelCounts"]')).toBeNull();
  });

  it('shows the empty state that points at Run when there is nothing at all', async () => {
    routeApi(PR, {});
    await mount();
    expect(container.textContent).toContain('Press Run');
  });

  describe('Deny all', () => {
    it('counts every open suggestion, current and older, and only those', async () => {
      routeApi(PR, {
        suggestions: [sg(), sg(), sg({ head_sha: OLD }), sg({ state: 'denied' }), sg({ state: 'accepted' })],
      });
      await mount();
      expect(buttons('Deny all (3)')).toHaveLength(1);
      expect(buttons('Accept all (2)')).toHaveLength(1);
    });

    it('is offered for a local_branch session and absent when nothing is open', async () => {
      routeApi(LOCAL, { suggestions: [sg()] });
      await mount();
      expect(buttons('Deny all (1)')).toHaveLength(1);
      act(() => root.unmount());
      root = createRoot(container);
      routeApi(PR, { suggestions: [sg({ state: 'denied' })] });
      qc.clear();
      await mount();
      expect(container.textContent).not.toContain('Deny all');
    });

    it('sends the listed ids and reports the count in a toast', async () => {
      routeApi(PR, { suggestions: [sg(), sg({ head_sha: OLD }), sg({ state: 'denied' })] });
      denyAllSuggestions.mockResolvedValue({ denied: [1, 2] });
      useAppStore.setState({ toasts: [] });
      await mount();
      await act(async () => {
        buttons('Deny all (2)')[0]!.click();
      });
      expect(denyAllSuggestions).toHaveBeenCalledWith(7, [1, 2]);
      expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Denied 2 suggestions');
    });

    it('shows a failure as "Failed to deny all: …"', async () => {
      routeApi(PR, { suggestions: [sg()] });
      denyAllSuggestions.mockRejectedValue(new Error('boom'));
      useAppStore.setState({ toasts: [] });
      await mount();
      await act(async () => {
        buttons('Deny all (1)')[0]!.click();
      });
      expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Failed to deny all: boom');
    });

    it('holds the row buttons and Accept all back while it runs, and is held back by Accept all', async () => {
      routeApi(PR, { suggestions: [sg(), sg()] });
      let finish: (v: unknown) => void = () => {};
      denyAllSuggestions.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      await mount();
      await act(async () => {
        buttons('Deny all (2)')[0]!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(buttons('Deny all (2)')[0]!.disabled).toBe(true);
      expect(buttons('Accept all (2)')[0]!.disabled).toBe(true);
      for (const label of ['Accept', 'Deny']) {
        for (const b of buttons(label)) expect(b.disabled).toBe(true);
      }
      await act(async () => {
        finish({ denied: [1, 2] });
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
      }
      expect(buttons('Deny all (2)')[0]!.disabled).toBe(false);

      // And the other way round.
      let finishAccept: (v: unknown) => void = () => {};
      acceptAllSuggestions.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishAccept = resolve;
          }),
      );
      await act(async () => {
        buttons('Accept all (2)')[0]!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(buttons('Deny all (2)')[0]!.disabled).toBe(true);
      await act(async () => {
        finishAccept({ accepted: [], failed: [] });
      });
      await settleTicks();
      expect(buttons('Deny all (2)')[0]!.disabled).toBe(false);
    });

    it('is held back while a single Deny is in flight', async () => {
      routeApi(PR, { suggestions: [sg(), sg()] });
      let finishDeny: (v: unknown) => void = () => {};
      putSuggestionState.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishDeny = resolve;
          }),
      );
      await mount();
      await act(async () => {
        buttons('Deny')[0]!.click();
      });
      await settleTicks();
      expect(buttons('Deny all (2)')[0]!.disabled).toBe(true);
      await act(async () => {
        finishDeny({});
      });
      await settleTicks();
      expect(buttons('Deny all (2)')[0]!.disabled).toBe(false);
    });

    it('says so when nothing was denied', async () => {
      routeApi(PR, { suggestions: [sg()] });
      denyAllSuggestions.mockResolvedValue({ denied: [] });
      useAppStore.setState({ toasts: [] });
      await mount();
      await act(async () => {
        buttons('Deny all (1)')[0]!.click();
      });
      expect(useAppStore.getState().toasts.map((t) => t.text)).toContain(
        'No suggestions were denied (they changed in the meantime).',
      );
    });
  });
  describe('Delete (denied)', () => {
    async function openDenied() {
      await act(async () => {
        [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Denied'))!.click();
      });
    }
    const trash = () => [...container.querySelectorAll<HTMLButtonElement>('button[title="Delete"][aria-label^="Delete R"]')];

    it('has a trash button per denied row, and Delete all in the heading even when collapsed', async () => {
      routeApi(PR, { suggestions: [sg({ state: 'denied' }), sg({ state: 'denied' }), sg()] });
      await mount();
      expect(buttons('Delete all…')).toHaveLength(1);
      expect(trash()).toHaveLength(0);
      await openDenied();
      expect(trash()).toHaveLength(2);
      expect(trash().map((b) => b.getAttribute('aria-label'))).toEqual(['Delete R12', 'Delete R12']);
    });

    it('deletes one row without a confirmation and is also offered for local_branch', async () => {
      routeApi(LOCAL, { suggestions: [sg({ state: 'denied' }), sg({ state: 'denied' })] });
      deleteSuggestions.mockResolvedValue({ deleted: [2] });
      const confirmSpy = vi.fn(() => true);
      vi.stubGlobal('confirm', confirmSpy);
      await mount();
      await openDenied();
      await act(async () => {
        trash()[1]!.click();
      });
      expect(deleteSuggestions).toHaveBeenCalledWith(7, [2]);
      expect(confirmSpy).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it('shows a failed row delete under the row', async () => {
      routeApi(PR, { suggestions: [sg({ state: 'denied' })] });
      deleteSuggestions.mockRejectedValue(new Error('boom'));
      await mount();
      await openDenied();
      await act(async () => {
        trash()[0]!.click();
      });
      await settleTicks();
      expect(container.textContent).toContain('Failed to delete the suggestion: boom');
    });

    it('shows a failed delete only under its own row', async () => {
      routeApi(PR, { suggestions: [sg({ state: 'denied', line: 3 }), sg({ state: 'denied', line: 4 })] });
      deleteSuggestions.mockRejectedValue(new Error('boom'));
      await mount();
      await openDenied();
      await act(async () => {
        trash()[0]!.click();
      });
      await settleTicks();
      const rows = [...container.querySelectorAll('li')];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.querySelectorAll('[class*="rowError"]')).toHaveLength(1);
      expect(rows[1]!.querySelectorAll('[class*="rowError"]')).toHaveLength(0);
    });

    it('Delete all confirms, sends every listed denied id and toasts the count', async () => {
      routeApi(PR, {
        suggestions: [sg({ state: 'denied' }), sg(), sg({ state: 'denied', head_sha: OLD })],
        summary: { run_id: 1, text: 'x', html: '<p>x</p>', contains_link: false },
      });
      deleteSuggestions.mockResolvedValue({ deleted: [1, 3] });
      const confirmSpy = vi.fn(() => true);
      vi.stubGlobal('confirm', confirmSpy);
      useAppStore.setState({ toasts: [] });
      await mount();
      await act(async () => {
        buttons('Delete all…')[0]!.click();
      });
      expect(confirmSpy).toHaveBeenCalledWith('Delete 2 denied suggestions? This cannot be undone.');
      expect(deleteSuggestions).toHaveBeenCalledWith(7, [1, 3]);
      expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Deleted 2 suggestions');
      vi.unstubAllGlobals();
    });

    it('Delete all does nothing when the confirmation is declined', async () => {
      routeApi(PR, { suggestions: [sg({ state: 'denied' })] });
      vi.stubGlobal('confirm', () => false);
      await mount();
      await act(async () => {
        buttons('Delete all…')[0]!.click();
      });
      expect(deleteSuggestions).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it('says so when nothing was deleted, and shows a failure as "Failed to delete all: …"', async () => {
      routeApi(PR, { suggestions: [sg({ state: 'denied' })] });
      vi.stubGlobal('confirm', () => true);
      useAppStore.setState({ toasts: [] });
      await mount();
      deleteSuggestions.mockResolvedValueOnce({ deleted: [] });
      await act(async () => {
        buttons('Delete all…')[0]!.click();
      });
      await settleTicks();
      deleteSuggestions.mockRejectedValueOnce(new Error('boom'));
      await act(async () => {
        buttons('Delete all…')[0]!.click();
      });
      const texts = useAppStore.getState().toasts.map((t) => t.text);
      expect(texts).toContain('No suggestions were deleted (they changed in the meantime).');
      expect(texts).toContain('Failed to delete all: boom');
      vi.unstubAllGlobals();
    });

    it('holds Accept / Deny / Restore / Accept all / Deny all back while deleting, and is held back by a Deny', async () => {
      routeApi(PR, { suggestions: [sg(), sg({ state: 'denied' })] });
      let finish: (v: unknown) => void = () => {};
      deleteSuggestions.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      vi.stubGlobal('confirm', () => true);
      await mount();
      await openDenied();
      await act(async () => {
        buttons('Delete all…')[0]!.click();
      });
      await settleTicks();
      for (const label of ['Accept', 'Deny', 'Restore', 'Accept all (1)', 'Deny all (1)', 'Delete all…']) {
        for (const b of buttons(label)) expect(b.disabled).toBe(true);
      }
      expect(trash()[0]!.disabled).toBe(true);
      await act(async () => {
        finish({ deleted: [2] });
      });
      await settleTicks();
      expect(buttons('Delete all…')[0]!.disabled).toBe(false);

      // And the other way round: a Deny in flight holds Delete back.
      let finishDeny: (v: unknown) => void = () => {};
      putSuggestionState.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishDeny = resolve;
          }),
      );
      await act(async () => {
        buttons('Deny')[0]!.click();
      });
      await settleTicks();
      expect(buttons('Delete all…')[0]!.disabled).toBe(true);
      expect(trash()[0]!.disabled).toBe(true);
      await act(async () => {
        finishDeny({});
      });
      await settleTicks();
      expect(buttons('Delete all…')[0]!.disabled).toBe(false);
      vi.unstubAllGlobals();
    });
  });
});
