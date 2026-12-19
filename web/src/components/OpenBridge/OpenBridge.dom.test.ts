// @vitest-environment happy-dom
//
// `OpenBridge` (docs/design.md §7「セッションを開く間の表示」): `GET /api/open` at mount, on
// `serpiff:open` and every second while the server says `opening`; the server's `opening_modes` is
// mirrored as it is (both modes from an older server); a session id switches sessions in place, once per request number (`seq`);
// a `develop_pr` (the Chrome extension's D, §37) opens the Develop dialog once per request number;
// 404 is silent.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { OpenResponse } from '../../api/types';
import { useAppStore } from '../../store';
import { resetReviewOnlyForTest } from '../../lib/reviewOnly';
import { OPEN_MODE_READ_MS } from '../../lib/sessionMode';
import { OPEN_EVENT, OPEN_POLL_MS, OpenBridge } from './OpenBridge';
import { OpeningIndicator } from '../AppModeToggle/OpeningIndicator';
import { resetOpenSeqForTest } from './openSeq';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

const focusSelf = vi.fn();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  focusSelf: () => focusSelf(),
}));

const takeFresh = vi.fn<() => boolean>(() => false);
vi.mock('../../lib/windowRole', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/windowRole')>()),
  takeFreshWindow: () => takeFresh(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
// What `GET /api/open` answers next (or rejects with).
let serverAnswer: () => Promise<OpenResponse>;
// What `GET /api/sessions/{id}` answers (the open reads it to choose the mode, Issue #1168).
let sessionAnswer: (id: number) => Promise<unknown> = (id) => Promise.resolve({ id, develop: false, kind: { type: 'pull_request', number: 1 } });
const respond = (r: Partial<OpenResponse>) => {
  serverAnswer = () => Promise.resolve({ opening: false, session_id: null, seq: null, mode: null, ...r });
};
const openCalls = () => apiGet.mock.calls.filter(([p]) => p === '/api/open').length;

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(OpenBridge)));
  });
  await flush();
}

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function fire(event: string) {
  await act(async () => {
    window.dispatchEvent(new Event(event));
  });
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  // `openSeq` keeps a module-level value across tests.
  resetOpenSeqForTest();
  focusSelf.mockReset();
  takeFresh.mockReset().mockReturnValue(false);
  sessionStorage.clear();
  respond({});
  sessionAnswer = (id) => Promise.resolve({ id, develop: false, kind: { type: 'pull_request', number: 1 } });
  apiGet.mockReset().mockImplementation((path) => {
    const m = /^\/api\/sessions\/(\d+)/.exec(path);
    return m ? sessionAnswer(Number(m[1])) : serverAnswer();
  });
  qc = new QueryClient();
  useAppStore.setState({ ...useAppStore.getInitialState(), selectedSessionId: 1 }, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  resetReviewOnlyForTest();
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('OpenBridge', () => {
  it('reads the server at startup and mirrors opening', async () => {
    respond({ opening: true });
    await mount();
    expect(apiGet).toHaveBeenCalledWith('/api/open');
    expect(useAppStore.getState().openingModes).toEqual(['review', 'develop']);
    expect(useAppStore.getState().selectedSessionId).toBe(1);
  });

  it('reads again on serpiff:open, and an idle server clears the flag', async () => {
    respond({ opening: true });
    await mount();
    respond({});
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().openingModes).toEqual([]);
  });

  it('polls every second while opening and picks up the end of the work without any event', async () => {
    respond({ opening: true });
    await mount();
    expect(openCalls()).toBe(1);
    await tick(OPEN_POLL_MS);
    expect(openCalls()).toBe(2);
    expect(useAppStore.getState().openingModes).toEqual(['review', 'develop']);
    respond({}); // the server finished; the event was missed
    await tick(OPEN_POLL_MS);
    expect(useAppStore.getState().openingModes).toEqual([]);
    const calls = openCalls();
    await tick(OPEN_POLL_MS * 3);
    expect(openCalls()).toBe(calls); // and the polling stopped
  });

  it('does not poll while the server is idle', async () => {
    await mount();
    await tick(OPEN_POLL_MS * 3);
    expect(openCalls()).toBe(1);
  });

  it('selects the session, refreshes the list and closes the modals on a session id', async () => {
    useAppStore.setState({ openingModes: ['review'], helpOpen: true, settingsOpen: true, reviewOpen: true, reviewRequestsOpen: true, conversationDialogOpen: true, checkDialogRunId: 5, suggestionRunDialogOpen: true, setupOpen: true });
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    respond({ session_id: 7, seq: 1 });
    await mount();
    const s = useAppStore.getState();
    expect(s.selectedSessionId).toBe(7);
    expect(s.openingModes).toEqual([]);
    expect(s.selectedSessionAt).toBeGreaterThan(0);
    expect([s.helpOpen, s.settingsOpen, s.reviewOpen, s.reviewRequestsOpen, s.conversationDialogOpen, s.suggestionRunDialogOpen, s.setupOpen]).toEqual(Array(7).fill(false));
    expect(s.checkDialogRunId).toBeNull();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.sessions() });
  });

  it('keeps the Merge dialog while its own session’s merge is running, and closes it otherwise', async () => {
    useAppStore.setState({ mergeSessionId: 3, mergeRunningFor: 3, helpOpen: true });
    respond({ session_id: 7, seq: 1 });
    await mount();
    expect(useAppStore.getState().mergeSessionId).toBe(3);
    expect(useAppStore.getState().helpOpen).toBe(false);

    // A merge still running for a session whose dialog was closed does not hold another session's dialog.
    useAppStore.setState({ mergeSessionId: 4, mergeRunningFor: 3 });
    respond({ session_id: 8, seq: 2 });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().mergeSessionId).toBeNull();

    useAppStore.setState({ mergeSessionId: 3, mergeRunningFor: null });
    respond({ session_id: 9, seq: 3 });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });

  it('closes the PR action confirmation even while a merge is running (Issue #1619)', async () => {
    useAppStore.setState({ prActionRequest: { sessionId: 3, action: 'close' }, mergeSessionId: 3, mergeRunningFor: 3 });
    respond({ session_id: 7, seq: 1 });
    await mount();
    const s = useAppStore.getState();
    expect(s.prActionRequest).toBeNull();
    expect(s.mergeSessionId).toBe(3);
  });

  const developBranch = (id: number) => ({ id, develop: true, kind: { type: 'local_branch', name: 'feat' } });

  it('opens a Develop branch session in Develop even without mode develop (Issue #1168)', async () => {
    useAppStore.setState({ appMode: 'review', developSessionId: null });
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    sessionAnswer = (id) => Promise.resolve(developBranch(id));
    respond({ session_id: 7, seq: 1 });
    await mount();
    const s = useAppStore.getState();
    expect(s.appMode).toBe('develop');
    expect(s.developSessionId).toBe(7);
    expect(s.selectedSessionId).toBe(1);
    expect(qc.getQueryData(keys.session(7))).toMatchObject({ id: 7, develop: true });
    // The wait's timer is cleared once the answer is in.
    expect(clear).toHaveBeenCalled();
  });

  it('opens a Develop PR session in Review (it is listed there)', async () => {
    useAppStore.setState({ appMode: 'develop' });
    sessionAnswer = (id) => Promise.resolve({ id, develop: true, kind: { type: 'pull_request', number: 3 } });
    respond({ session_id: 7, seq: 1 });
    await mount();
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.selectedSessionId).toBe(7);
  });

  it('keeps `opening` up while the session is read', async () => {
    let answer: (v: unknown) => void = () => {};
    sessionAnswer = () => new Promise((resolve) => (answer = resolve));
    respond({ opening: false, session_id: 7, seq: 1 });
    await mount();
    expect(useAppStore.getState().openingModes).toEqual(['review']);
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    await act(async () => answer({ id: 7, develop: false, kind: { type: 'pull_request', number: 1 } }));
    await flush();
    expect(useAppStore.getState().openingModes).toEqual([]);
    expect(useAppStore.getState().selectedSessionId).toBe(7);
  });

  // docs/design.md §89 「1 つのウィンドウにだけ出すもの」: the header shows a request of the current mode only; the store
  // holds the server's modes, and the real OpeningIndicator picks the current one.
  describe('with a mode per request', () => {
    let indicatorRoot: Root;
    let indicatorBox: HTMLDivElement;
    beforeEach(() => {
      indicatorBox = document.createElement('div');
      document.body.appendChild(indicatorBox);
      indicatorRoot = createRoot(indicatorBox);
      act(() => indicatorRoot.render(createElement(OpeningIndicator)));
    });
    afterEach(() => {
      act(() => indicatorRoot.unmount());
      indicatorBox.remove();
    });
    const shown = () => indicatorBox.textContent;

    it('shows it only in the window of a running request\'s mode', async () => {
      useAppStore.setState({ fixedMode: 'develop', appMode: 'develop' });
      respond({ opening: true, opening_modes: ['review'] });
      await mount();
      expect(shown()).toBe('');
      respond({ opening: true, opening_modes: ['review', 'develop'] });
      await fire(OPEN_EVENT);
      expect(shown()).toBe('Opening…');
    });

    it('shows it in the Review window for a Review request', async () => {
      useAppStore.setState({ fixedMode: 'review', appMode: 'review' });
      respond({ opening: true, opening_modes: ['review'] });
      await mount();
      expect(shown()).toBe('Opening…');
    });

    it('is the same with one window: a request of the other mode does not show, and a switch of mode follows at once', async () => {
      respond({ opening: true, opening_modes: ['develop'] });
      await mount();
      expect(useAppStore.getState().openingModes).toEqual(['develop']);
      expect(shown()).toBe('');
      const reads = openCalls();
      act(() => useAppStore.getState().setAppMode('develop'));
      expect(shown()).toBe('Opening…');
      act(() => useAppStore.getState().setAppMode('review'));
      expect(shown()).toBe('');
      expect(openCalls()).toBe(reads); // no read was waited for
    });

    it('treats a server that sends no opening_modes as both modes: shown in either', async () => {
      respond({ opening: true });
      await mount();
      expect(shown()).toBe('Opening…');
      act(() => useAppStore.getState().setAppMode('develop'));
      expect(shown()).toBe('Opening…');
    });

    it('keeps polling on the server\'s opening even where nothing is shown, and picks up the end', async () => {
      useAppStore.setState({ fixedMode: 'develop', appMode: 'develop' });
      respond({ opening: true, opening_modes: ['review'] });
      await mount();
      await tick(OPEN_POLL_MS);
      expect(openCalls()).toBe(2);
      respond({ opening: true, opening_modes: ['develop'] });
      await tick(OPEN_POLL_MS);
      expect(shown()).toBe('Opening…');
      respond({});
      await tick(OPEN_POLL_MS);
      expect(shown()).toBe('');
      await tick(OPEN_POLL_MS * 3);
      expect(openCalls()).toBe(4);
    });

    it('does not show it in the Develop window while a Review request\'s session is read', async () => {
      useAppStore.setState({ fixedMode: 'develop', appMode: 'develop' });
      let answer: (v: unknown) => void = () => {};
      sessionAnswer = () => new Promise((resolve) => (answer = resolve));
      respond({ opening: false, session_id: 7, seq: 1 });
      await mount();
      // The session is still being read.
      expect(shown()).toBe('');
      await act(async () => answer({ id: 7, develop: false, kind: { type: 'pull_request', number: 1 } }));
    });

    it('shows it in the Review window while a Review request\'s session is read', async () => {
      useAppStore.setState({ fixedMode: 'review', appMode: 'review' });
      let answer: (v: unknown) => void = () => {};
      sessionAnswer = () => new Promise((resolve) => (answer = resolve));
      respond({ opening: false, session_id: 7, seq: 1 });
      await mount();
      // The session is still being read.
      expect(shown()).toBe('Opening…');
      await act(async () => answer({ id: 7, develop: false, kind: { type: 'pull_request', number: 1 } }));
    });

    it('shows nothing in one window viewing Develop while a Review request comes, and the display does not stay once it switched to Review', async () => {
      useAppStore.setState({ appMode: 'develop' });
      let answer: (v: unknown) => void = () => {};
      sessionAnswer = () => new Promise((resolve) => (answer = resolve));
      respond({ opening: true, opening_modes: ['review'] });
      await mount();
      expect(shown()).toBe(''); // processing
      respond({ opening: false, session_id: 7, seq: 1, mode: 'review' });
      await fire(OPEN_EVENT);
      expect(shown()).toBe(''); // the session is being read, and the window is in Develop
      await act(async () => answer({ id: 7, develop: false, kind: { type: 'pull_request', number: 1 } }));
      await flush();
      expect(useAppStore.getState().appMode).toBe('review');
      expect(useAppStore.getState().selectedSessionId).toBe(7);
      expect(useAppStore.getState().openingModes).toEqual([]);
      expect(shown()).toBe('');
    });

    it('keeps a parallel Develop request\'s display while a Review request\'s session is read', async () => {
      useAppStore.setState({ appMode: 'develop' });
      let answer: (v: unknown) => void = () => {};
      sessionAnswer = () => new Promise((resolve) => (answer = resolve));
      respond({ opening: true, opening_modes: ['develop'], session_id: 7, seq: 1 });
      await mount();
      // The session is still being read.
      expect(shown()).toBe('Opening…');
      await act(async () => answer({ id: 7, develop: false, kind: { type: 'pull_request', number: 1 } }));
    });
  });

  it('opens in Review when the read fails and nothing is cached', async () => {
    sessionAnswer = () => Promise.reject(new Error('down'));
    respond({ session_id: 7, seq: 1 });
    await mount();
    expect(useAppStore.getState().appMode).toBe('review');
    expect(useAppStore.getState().selectedSessionId).toBe(7);
  });

  it('decides from the cached list when the read fails', async () => {
    qc.setQueryData(keys.sessions(), [developBranch(7)]);
    sessionAnswer = () => Promise.reject(new Error('down'));
    respond({ session_id: 7, seq: 1 });
    await mount();
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(7);
  });

  it('stops waiting after the limit and decides from the caches', async () => {
    qc.setQueryData(keys.sessions(), [developBranch(7)]);
    sessionAnswer = () => new Promise(() => {});
    respond({ session_id: 7, seq: 1 });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    await tick(OPEN_MODE_READ_MS);
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it('opens the session in the Develop mode on mode develop, leaving the Review selection alone', async () => {
    useAppStore.setState({ appMode: 'review', developSessionId: null });
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    useAppStore.setState({ helpOpen: true });
    respond({ session_id: 7, seq: 1, mode: 'develop' });
    await mount();
    const s = useAppStore.getState();
    expect(s.appMode).toBe('develop');
    expect(s.developSessionId).toBe(7);
    expect(s.selectedSessionId).toBe(1);
    expect(s.helpOpen).toBe(false);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.sessions() });
  });

  it('a develop request also reads the repositories and the marks again', async () => {
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    respond({ session_id: 7, seq: 1, mode: 'develop' });
    await mount();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.repos() });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.developStatus() });
  });

  it('switches from another Develop session on a develop request, and does not move the session for the same id (but still counts as an open)', async () => {
    useAppStore.setState({ appMode: 'develop', developSessionId: 4 });
    respond({ session_id: 7, seq: 1, mode: 'develop' });
    await mount();
    expect(useAppStore.getState().developSessionId).toBe(7);
    const nonce = useAppStore.getState().developOpenNonce;
    respond({ session_id: 7, seq: 2, mode: 'develop' });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().developSessionId).toBe(7);
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    // The same id again is still an open from outside: it closes the screen's own dialogs.
    expect(useAppStore.getState().developOpenNonce).toBe(nonce + 1);
  });

  it('applies a develop request once per seq', async () => {
    respond({ session_id: 7, seq: 1, mode: 'develop' });
    await mount();
    useAppStore.setState({ developSessionId: 3, helpOpen: true });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().developSessionId).toBe(3);
    expect(useAppStore.getState().helpOpen).toBe(true);
  });

  it('opens in the Review mode on mode review, even from the Develop mode', async () => {
    useAppStore.setState({ appMode: 'develop', developSessionId: 4 });
    respond({ session_id: 7, seq: 1, mode: 'review' });
    await mount();
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.selectedSessionId).toBe(7);
    expect(s.developSessionId).toBe(4);
  });

  it('treats a response without mode (an older server) as a review', async () => {
    useAppStore.setState({ appMode: 'develop' });
    serverAnswer = () => Promise.resolve({ opening: false, session_id: 7, seq: 1 } as OpenResponse);
    await mount();
    expect(useAppStore.getState().appMode).toBe('review');
    expect(useAppStore.getState().selectedSessionId).toBe(7);
  });

  it('opens the Develop dialog of a pull request once on develop_pr, closing the modals (session_id null)', async () => {
    const requestDevelopFromPr = vi.fn();
    useAppStore.setState({ helpOpen: true, requestDevelopFromPr });
    respond({ session_id: null, seq: 5, mode: 'develop', develop_pr: { repo_id: 3, number: 42 } });
    await mount();
    expect(requestDevelopFromPr).toHaveBeenCalledTimes(1);
    expect(requestDevelopFromPr).toHaveBeenCalledWith(3, 42);
    expect(useAppStore.getState().helpOpen).toBe(false);
    // The same seq again: not applied twice, and what the user opened since stays.
    useAppStore.setState({ helpOpen: true });
    await fire(OPEN_EVENT);
    expect(requestDevelopFromPr).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().helpOpen).toBe(true);
  });

  it('switches to Develop with the pull request request on the real store, leaving the Review selection', async () => {
    useAppStore.setState({ appMode: 'review', selectedSessionId: 1 });
    respond({ session_id: null, seq: 5, mode: 'develop', develop_pr: { repo_id: 3, number: 42 } });
    await mount();
    const s = useAppStore.getState();
    expect(s.appMode).toBe('develop');
    expect(s.developPrRequest).toEqual({ repoId: 3, prNumber: 42, nonce: s.developOpenNonce });
    expect(s.selectedSessionId).toBe(1);
  });

  it('copies opening:false and applies a develop_pr that arrives in the read that ends the polling', async () => {
    const requestDevelopFromPr = vi.fn();
    useAppStore.setState({ requestDevelopFromPr });
    respond({ opening: true });
    await mount();
    expect(useAppStore.getState().openingModes).toEqual(['review', 'develop']);
    respond({ opening: false, session_id: null, seq: 5, mode: 'develop', develop_pr: { repo_id: 3, number: 42 } });
    await tick(OPEN_POLL_MS);
    expect(useAppStore.getState().openingModes).toEqual([]);
    expect(requestDevelopFromPr).toHaveBeenCalledTimes(1);
    const calls = openCalls();
    await tick(OPEN_POLL_MS * 3);
    expect(openCalls()).toBe(calls);
  });

  it('applies a session open (seq 6) after a develop_pr (seq 5), and the reverse', async () => {
    const requestDevelopFromPr = vi.fn();
    useAppStore.setState({ requestDevelopFromPr });
    respond({ session_id: null, seq: 5, mode: 'develop', develop_pr: { repo_id: 3, number: 42 } });
    await mount();
    respond({ session_id: 7, seq: 6, mode: 'review', develop_pr: null });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().selectedSessionId).toBe(7);
    expect(requestDevelopFromPr).toHaveBeenCalledTimes(1);
    respond({ session_id: null, seq: 7, mode: 'develop', develop_pr: { repo_id: 3, number: 43 } });
    await fire(OPEN_EVENT);
    expect(requestDevelopFromPr).toHaveBeenCalledTimes(2);
    expect(requestDevelopFromPr).toHaveBeenLastCalledWith(3, 43);
  });

  it('does not apply the same develop_pr seq again after a reload (sessionStorage remembers it)', async () => {
    const requestDevelopFromPr = vi.fn();
    useAppStore.setState({ requestDevelopFromPr });
    respond({ session_id: null, seq: 5, mode: 'develop', develop_pr: { repo_id: 3, number: 42 } });
    await mount();
    expect(requestDevelopFromPr).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    resetOpenSeqForTest();
    root = createRoot(container);
    await mount();
    expect(requestDevelopFromPr).toHaveBeenCalledTimes(1);
  });

  it('opens the session when develop_pr is null', async () => {
    const requestDevelopFromPr = vi.fn();
    useAppStore.setState({ requestDevelopFromPr });
    respond({ session_id: 7, seq: 1, mode: 'review', develop_pr: null });
    await mount();
    expect(requestDevelopFromPr).not.toHaveBeenCalled();
    expect(useAppStore.getState().selectedSessionId).toBe(7);
  });

  // An older server leaving the `develop_pr` key out is covered by 'treats a response without mode…' below.

  it('leaves the selection, its drafts and the cli errors alone for the session already shown', async () => {
    useAppStore.setState({ conversationDrafts: { 1: 'half a reply' }, reviewDrafts: { 1: 'half a review' }, selectedSessionAt: 123, helpOpen: true, cliErrors: [{ target: 't', message: 'm' }] });
    respond({ session_id: 1, seq: 1 });
    await mount();
    const s = useAppStore.getState();
    expect(s.selectedSessionAt).toBe(123);
    expect(s.conversationDrafts).toEqual({ 1: 'half a reply' });
    expect(s.reviewDrafts).toEqual({ 1: 'half a review' });
    expect(s.cliErrors).toHaveLength(1);
    expect(s.helpOpen).toBe(false);
  });

  it('keeps the drafts of the session it switches away from', async () => {
    useAppStore.setState({ conversationDrafts: { 1: 'half a reply' }, reviewDrafts: { 1: 'half a review' } });
    respond({ session_id: 7, seq: 1 });
    await mount();
    expect(useAppStore.getState().conversationDrafts).toEqual({ 1: 'half a reply' });
    expect(useAppStore.getState().reviewDrafts).toEqual({ 1: 'half a review' });
  });

  it('sends the reads one at a time', async () => {
    let resolveFirst!: (r: OpenResponse) => void;
    serverAnswer = () => new Promise((resolve) => (resolveFirst = resolve));
    await mount();
    await fire(OPEN_EVENT);
    expect(openCalls()).toBe(1);
    respond({ opening: true });
    await act(async () => resolveFirst({ opening: false, session_id: null, seq: null, mode: null }));
    await flush();
    expect(openCalls()).toBe(2);
    expect(useAppStore.getState().openingModes).toEqual(['review', 'develop']);
  });

  it('lets requests that pile up behind a slow read become one more read', async () => {
    let resolveFirst!: (r: OpenResponse) => void;
    serverAnswer = () => new Promise((resolve) => (resolveFirst = resolve));
    await mount();
    await fire(OPEN_EVENT);
    await fire(OPEN_EVENT);
    await fire(OPEN_EVENT);
    expect(openCalls()).toBe(1);
    respond({});
    await act(async () => resolveFirst({ opening: true, session_id: null, seq: null, mode: null }));
    await flush();
    expect(openCalls()).toBe(2);
    await tick(OPEN_POLL_MS * 3);
    // opening went back to false on the second read: nothing is left queued.
    expect(openCalls()).toBe(2);
  });

  it('sends nothing after it is unmounted, applies nothing it took, and leaves the request for the next mount', async () => {
    let resolveFirst!: (r: OpenResponse) => void;
    serverAnswer = () => new Promise((resolve) => (resolveFirst = resolve));
    await mount();
    await fire(OPEN_EVENT);
    act(() => root.unmount());
    await act(async () => resolveFirst({ opening: true, session_id: 7, seq: 1, mode: 'review' }));
    await flush();
    expect(openCalls()).toBe(1);
    expect(useAppStore.getState().openingModes).toEqual([]);
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    // Not remembered either: the next mount's read still applies it (StrictMode's second mount).
    root = createRoot(container);
    respond({ session_id: 7, seq: 1 });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(7);
  });

  describe('applying each request once', () => {
    // The user picks another session and opens a modal after the request was applied; the next
    // read returns the same request again and must change nothing.
    async function applyThenMoveOn(seq: number) {
      respond({ session_id: 7, seq });
      await mount();
      expect(useAppStore.getState().selectedSessionId).toBe(7);
      useAppStore.setState({ selectedSessionId: 3, helpOpen: true });
    }

    it('does not apply the same seq again, nor close the modals', async () => {
      const invalidate = vi.spyOn(qc, 'invalidateQueries');
      await applyThenMoveOn(1);
      invalidate.mockClear();
      await fire(OPEN_EVENT);
      expect(openCalls()).toBe(2);
      expect(useAppStore.getState().selectedSessionId).toBe(3);
      expect(useAppStore.getState().helpOpen).toBe(true);
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('applies a new seq', async () => {
      await applyThenMoveOn(1);
      respond({ session_id: 9, seq: 2 });
      await fire(OPEN_EVENT);
      expect(useAppStore.getState().selectedSessionId).toBe(9);
      expect(useAppStore.getState().helpOpen).toBe(false);
    });

    it('applies a smaller seq too (the last to finish is not the last to start)', async () => {
      await applyThenMoveOn(5);
      respond({ session_id: 9, seq: 4 });
      await fire(OPEN_EVENT);
      expect(useAppStore.getState().selectedSessionId).toBe(9);
    });

    it('does not apply the seq again after a reload, which leaves sessionStorage behind', async () => {
      sessionStorage.setItem('serpiff-token', 'launch-a');
      sessionStorage.setItem('serpiff-open-seq', JSON.stringify({ token: 'launch-a', seq: 3 }));
      useAppStore.setState({ helpOpen: true });
      const invalidate = vi.spyOn(qc, 'invalidateQueries');
      respond({ session_id: 7, seq: 3 });
      await mount();
      expect(useAppStore.getState().selectedSessionId).toBe(1);
      expect(useAppStore.getState().helpOpen).toBe(true);
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('applies the same seq under another launch token', async () => {
      sessionStorage.setItem('serpiff-token', 'launch-b');
      sessionStorage.setItem('serpiff-open-seq', JSON.stringify({ token: 'launch-a', seq: 3 }));
      respond({ session_id: 7, seq: 3 });
      await mount();
      expect(useAppStore.getState().selectedSessionId).toBe(7);
    });

    it.each([['not json'], ['{"seq":"3"}'], ['null']])('treats an unreadable stored value (%s) as nothing applied', async (raw) => {
      sessionStorage.setItem('serpiff-open-seq', raw);
      await applyThenMoveOn(3);
      await fire(OPEN_EVENT);
      expect(useAppStore.getState().selectedSessionId).toBe(3);
      expect(useAppStore.getState().helpOpen).toBe(true);
    });

    it('trusts memory over an older stored number when only writing fails', async () => {
      vi.stubGlobal('sessionStorage', {
        getItem: (k: string) => (k === 'serpiff-open-seq' ? JSON.stringify({ token: null, seq: 2 }) : null),
        setItem: () => {
          throw new DOMException('full', 'QuotaExceededError');
        },
      });
      await applyThenMoveOn(4);
      await fire(OPEN_EVENT);
      expect(useAppStore.getState().selectedSessionId).toBe(3);
      expect(useAppStore.getState().helpOpen).toBe(true);
    });

    it('remembers in memory when sessionStorage throws', async () => {
      const blocked = () => {
        throw new DOMException('blocked', 'SecurityError');
      };
      vi.stubGlobal('sessionStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
      await applyThenMoveOn(1);
      await fire(OPEN_EVENT);
      expect(useAppStore.getState().selectedSessionId).toBe(3);
      expect(useAppStore.getState().helpOpen).toBe(true);
    });
  });

  it('is silent on a 404 and warns on anything else', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    serverAnswer = () => Promise.reject(new ApiError(404, 'not running in the app'));
    await mount();
    expect(warn).not.toHaveBeenCalled();
    serverAnswer = () => Promise.reject(new ApiError(500, 'boom'));
    await fire(OPEN_EVENT);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// Two windows (docs/design.md §89 「CLI から開く要求」): each applies only the requests of its own mode.
describe('OpenBridge in a window fixed to a mode', () => {
  const fix = (mode: 'review' | 'develop') => useAppStore.getState().setFixedMode(mode);

  it('applies a request of its own mode and brings the window forward', async () => {
    fix('review');
    respond({ session_id: 7, seq: 1, mode: 'review' });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(7);
    expect(focusSelf).toHaveBeenCalledTimes(1);
  });

  it('drops a develop request in the Review window and counts it as applied (not again once the window is let go)', async () => {
    fix('review');
    respond({ opening: true, session_id: 7, seq: 1, mode: 'develop' });
    await mount();
    expect(useAppStore.getState().appMode).toBe('review');
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(focusSelf).not.toHaveBeenCalled();
    useAppStore.getState().setFixedMode(null);
    respond({ session_id: 7, seq: 1, mode: 'develop' });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().appMode).toBe('review');
  });

  it('shows Opening… as the server says: gone after a dropped request, and a next request still unsettled shows in both windows', async () => {
    fix('review');
    respond({ opening: true, session_id: 7, seq: 1, mode: 'develop' });
    await mount();
    respond({ opening: false, session_id: 7, seq: 1, mode: 'develop' });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().openingModes).toEqual([]);
    // The next request has no destination yet: it is shown here as in the other window.
    respond({ opening: true, session_id: null, seq: null, mode: null });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().openingModes).toEqual(['review', 'develop']);
  });

  it('does not apply the request the server still holds in a window the menu just opened, but one being processed', async () => {
    takeFresh.mockReturnValueOnce(true);
    fix('review');
    respond({ session_id: 7, seq: 1, mode: 'review' });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    expect(focusSelf).not.toHaveBeenCalled();
    // The next one is applied.
    respond({ session_id: 8, seq: 2, mode: 'review' });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().selectedSessionId).toBe(8);
  });

  it('counts the held request as applied in a fresh window even when opening is true (a request being processed has no seq yet)', async () => {
    takeFresh.mockReturnValueOnce(true);
    fix('review');
    respond({ opening: true, session_id: 7, seq: 1, mode: 'review' });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    respond({ session_id: 8, seq: 2, mode: 'review' });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().selectedSessionId).toBe(8);
  });

  it('decides without the caches when the session cannot be read, with the same default in both windows (Review)', async () => {
    qc.setQueryData(keys.sessions(), [{ id: 7, develop: true, kind: { type: 'local_branch', name: 'b' } }]);
    sessionAnswer = () => Promise.reject(new Error('down'));
    fix('develop');
    respond({ session_id: 7, seq: 1, mode: null });
    await mount();
    // The Develop window drops it (the Review window applies it); the cache that says develop is not consulted.
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(focusSelf).not.toHaveBeenCalled();
  });

  it('drops a Review request in the Develop window, and applies a Develop one', async () => {
    fix('develop');
    respond({ session_id: 7, seq: 1, mode: null });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    expect(useAppStore.getState().appMode).toBe('develop');
    respond({ session_id: 8, seq: 2, mode: 'develop' });
    await fire(OPEN_EVENT);
    expect(useAppStore.getState().developSessionId).toBe(8);
    expect(focusSelf).toHaveBeenCalledTimes(1);
  });

  it('decides a Review-side open by the session: a Develop branch session belongs to the Develop window', async () => {
    sessionAnswer = (id) => Promise.resolve({ id, develop: true, kind: { type: 'local_branch', name: 'b' } });
    fix('review');
    respond({ session_id: 7, seq: 1, mode: null });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    expect(focusSelf).not.toHaveBeenCalled();
    // The Review raise while the session was read is gone with the dropped request.
    expect(useAppStore.getState().openingModes).toEqual([]);
  });

  it('drops the Chrome extension develop_pr request in the Review window', async () => {
    fix('review');
    respond({ session_id: null, seq: 1, mode: null, develop_pr: { repo_id: 3, number: 9 } });
    await mount();
    expect(useAppStore.getState().developPrRequest).toBeNull();
    expect(useAppStore.getState().appMode).toBe('review');
  });

  it('does not call focusSelf for a window that is not fixed', async () => {
    respond({ session_id: 7, seq: 1, mode: 'review' });
    await mount();
    expect(useAppStore.getState().selectedSessionId).toBe(7);
    expect(focusSelf).not.toHaveBeenCalled();
  });
});

describe('OpenBridge on the Review-only page (docs/design.md §107)', () => {
  it('sends no request and listens to nothing: the CLI\'s open requests are the app window\'s', async () => {
    resetReviewOnlyForTest(true);
    respond({ opening: true, session_id: 5, seq: 1, mode: 'review' });
    await mount();
    await fire(OPEN_EVENT);
    await tick(OPEN_POLL_MS * 3);
    expect(apiGet).not.toHaveBeenCalled();
    expect(useAppStore.getState().selectedSessionId).toBe(1);
  });
});
