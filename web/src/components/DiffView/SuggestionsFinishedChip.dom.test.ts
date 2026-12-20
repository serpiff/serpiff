// @vitest-environment happy-dom
//
// `SuggestionsFinishedChip` (Issue #380): hidden at 0, counts the unseen
// sessions, lists them with their result, and a row switches session (which
// drops it). Same raw `createRoot` setup as `NoticesOverflowChip.dom.test.ts`.

import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionRecord } from '../../api/types';
import { resetReviewOnlyForTest } from '../../lib/reviewOnly';
import { useAppStore } from '../../store';
import { SuggestionsFinishedChip } from './SuggestionsFinishedChip';

const run = (id: number, status: 'running' | 'done' | 'failed', comments = 0) => ({ id, status, comments });
const aSession = (id: number, suggestion_run: ReturnType<typeof run> | null, title: string | null = null) =>
  ({ id, kind: { type: 'pull_request', number: 10 + id }, title, suggestion_run }) as unknown as SessionRecord;

let sessions: SessionRecord[] = [];

vi.mock('../../api/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/queries')>()),
  useSessions: () => ({ data: sessions }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  resetReviewOnlyForTest();
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  useAppStore.setState({ suggestionRunUnseen: {}, suggestionRunSeenRunning: {}, selectedSessionId: null, appMode: 'review', developSessionId: null });
  sessions = [];
});

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const paneRef = createRef<HTMLElement>();
  act(() => root!.render(createElement(SuggestionsFinishedChip, { diffPaneRef: paneRef })));
}

const chipButton = () => container!.querySelector('button[aria-haspopup="dialog"]') as HTMLButtonElement | null;

const rowButtons = () =>
  [...container!.querySelectorAll('[data-testid="suggestions-finished-row"]')] as HTMLElement[];
const dismissButtons = () =>
  rowButtons().map((r) => r.nextElementSibling as HTMLButtonElement);
const unseen = (runId: number, status: 'done' | 'failed' = 'done', comments = 0) => ({ runId, status, comments });

describe('SuggestionsFinishedChip', () => {
  it('is a grey ✦ 0 while there is nothing running or unseen: No Suggestions runs…, opens nothing (docs/design.md §38)', () => {
    sessions = [aSession(1, null), aSession(2, run(3, 'done'))];
    mount();
    expect(chipButton()).toBeNull();
    const empty = container!.querySelector('button[aria-disabled="true"]') as HTMLButtonElement;
    expect(empty.textContent).toBe('0');
    expect(empty.getAttribute('aria-label')).toBe('No Suggestions runs in other sessions');
    expect(empty.getAttribute('title')).toBe('No Suggestions runs in other sessions');
    expect(empty.className).toContain('chipEmpty');
    expect(empty.className).not.toContain('chipJump');
    act(() => empty.click());
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
  });

  it('closes the list and hands focus to the diff pane when the count reaches 0', () => {
    const pane = document.createElement('div');
    pane.tabIndex = -1;
    document.body.appendChild(pane);
    sessions = [aSession(2, run(11, 'done', 1))];
    useAppStore.setState({ selectedSessionId: null, suggestionRunUnseen: { 2: unseen(11, 'done', 1) } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const paneRef = { current: pane as HTMLElement | null };
    act(() => root!.render(createElement(SuggestionsFinishedChip, { diffPaneRef: paneRef })));
    act(() => chipButton()!.click());
    dismissButtons()[0].focus();

    act(() => dismissButtons()[0].click());
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
    expect(container!.querySelector('button[aria-disabled="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(pane);
    pane.remove();
  });

  it('counts running and unseen sessions together, not the viewed one nor a seen run', () => {
    sessions = [
      aSession(1, run(10, 'running')),
      aSession(2, run(11, 'running')),
      aSession(3, run(12, 'done', 2)),
      aSession(4, run(13, 'running')),
      aSession(5, run(14, 'running')),
    ];
    useAppStore.setState({
      selectedSessionId: 5,
      suggestionRunUnseen: { 3: unseen(12, 'done', 2) },
      suggestionRunSeenRunning: { 2: 11 },
    });
    mount();
    // 1 and 4 (running), 3 (unseen); 2 was seen, 5 is viewed.
    expect(chipButton()!.textContent).toBe('3');
    expect(chipButton()!.getAttribute('aria-label')).toBe('Suggestions in 3 other sessions');
  });

  it('counts a seen run again once it finished and is unseen', () => {
    sessions = [aSession(1, run(10, 'done', 1))];
    useAppStore.setState({ suggestionRunUnseen: { 1: unseen(10, 'done', 1) }, suggestionRunSeenRunning: { 1: 10 } });
    mount();
    expect(chipButton()!.textContent).toBe('1');
  });

  it('lists running rows first, with their wording, and a row opens that session', () => {
    sessions = [
      aSession(1, run(10, 'done', 3), 'One'),
      aSession(2, run(11, 'failed'), 'Two'),
      aSession(3, run(12, 'running'), 'Three'),
      aSession(4, run(13, 'done', 0), 'Four'),
    ];
    useAppStore.setState({
      suggestionRunUnseen: { 1: unseen(10, 'done', 3), 2: unseen(11, 'failed'), 4: unseen(13, 'done', 0) },
    });
    mount();
    expect(chipButton()!.textContent).toBe('4');

    act(() => chipButton()!.click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('Suggestions in other sessions');
    expect(dialog.textContent).toContain('Suggestions in other sessions');
    expect(rowButtons().map((r) => r.textContent)).toEqual([
      '#13 ThreeRunning',
      '#11 One3 suggestions',
      '#12 TwoFailed',
      '#14 FourNo suggestions',
    ]);

    act(() => rowButtons()[1].click());
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    expect(Object.keys(useAppStore.getState().suggestionRunUnseen)).toEqual(['2', '4']);
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
  });

  it('dismisses a row without going there: unseen is dropped, running becomes seen, focus moves on', () => {
    const pane = document.createElement('div');
    pane.tabIndex = -1;
    document.body.appendChild(pane);
    sessions = [aSession(1, run(10, 'running')), aSession(2, run(11, 'done', 1))];
    useAppStore.setState({ selectedSessionId: null, suggestionRunUnseen: { 2: unseen(11, 'done', 1) } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const paneRef = { current: pane as HTMLElement | null };
    act(() => root!.render(createElement(SuggestionsFinishedChip, { diffPaneRef: paneRef })));
    act(() => chipButton()!.click());
    expect(dismissButtons()).toHaveLength(2);
    expect(dismissButtons()[0].getAttribute('title')).toBe('Dismiss');
    expect(dismissButtons().map((b) => b.getAttribute('aria-label'))).toEqual(['Dismiss #11', 'Dismiss #12']);

    // First row (running): seen, selection untouched, focus on the next row.
    dismissButtons()[0].focus();
    act(() => dismissButtons()[0].click());
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 1: 10 });
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(chipButton()!.textContent).toBe('1');
    expect(document.activeElement).toBe(dismissButtons()[0]);

    // Last row (unseen): dropped, the chip goes away, focus goes to the pane.
    dismissButtons()[0].focus();
    act(() => dismissButtons()[0].click());
    expect(useAppStore.getState().suggestionRunUnseen).toEqual({});
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(chipButton()).toBeNull();
    expect(document.activeElement).toBe(pane);
    pane.remove();
  });

  it('dismissing a running row also drops an older unseen result of that session', () => {
    sessions = [aSession(1, run(10, 'running')), aSession(2, run(11, 'done', 1))];
    useAppStore.setState({ suggestionRunUnseen: { 1: unseen(9, 'done', 4) } });
    mount();
    act(() => chipButton()!.click());
    act(() => dismissButtons()[0].click());
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 1: 10 });
    expect(useAppStore.getState().suggestionRunUnseen).toEqual({});
  });

  describe('a Develop branch session (Issue #1168)', () => {
    const devBranch = (id: number, run_: ReturnType<typeof run>) =>
      ({ ...aSession(id, run_), kind: { type: 'local_branch', name: 'feat' }, develop: true }) as unknown as SessionRecord;

    it('opens in Develop with the same "seen" bookkeeping as Dismiss: unseen dropped', () => {
      sessions = [devBranch(7, run(20, 'done', 2))];
      useAppStore.setState({ selectedSessionId: 1, suggestionRunUnseen: { 7: unseen(20, 'done', 2) } });
      mount();
      act(() => chipButton()!.click());
      act(() => rowButtons()[0].click());
      const s = useAppStore.getState();
      expect([s.appMode, s.developSessionId, s.selectedSessionId]).toEqual(['develop', 7, 1]);
      expect(s.suggestionRunUnseen[7]).toBeUndefined();
    });

    it('on the Review-only page (§107) does not open it nor record it as seen: the row stays, with the notice', () => {
      resetReviewOnlyForTest(true);
      sessions = [devBranch(7, run(20, 'done', 2))];
      useAppStore.setState({ selectedSessionId: 1, toasts: [], suggestionRunUnseen: { 7: unseen(20, 'done', 2) } });
      const nonce = useAppStore.getState().developOpenNonce;
      mount();
      act(() => chipButton()!.click());
      act(() => rowButtons()[0].click());
      const s = useAppStore.getState();
      expect([s.appMode, s.developSessionId, s.selectedSessionId, s.developOpenNonce]).toEqual(['review', null, 1, nonce]);
      expect(s.suggestionRunUnseen[7]).toEqual(unseen(20, 'done', 2));
      expect(s.toasts).toHaveLength(1);
    });

    it('on the Review-only page leaves a running run unseen too', () => {
      resetReviewOnlyForTest(true);
      sessions = [devBranch(7, run(21, 'running'))];
      useAppStore.setState({ selectedSessionId: 1, toasts: [] });
      mount();
      act(() => chipButton()!.click());
      act(() => rowButtons()[0].click());
      expect(useAppStore.getState().suggestionRunSeenRunning[7]).toBeUndefined();
    });

    it('marks a running run as seen when going there', () => {
      sessions = [devBranch(7, run(21, 'running'))];
      useAppStore.setState({ selectedSessionId: 1 });
      mount();
      act(() => chipButton()!.click());
      act(() => rowButtons()[0].click());
      const s = useAppStore.getState();
      expect(s.appMode).toBe('develop');
      expect(s.suggestionRunSeenRunning[7]).toBe(21);
    });
  });
});
