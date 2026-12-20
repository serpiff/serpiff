// @vitest-environment happy-dom
//
// `useSuggestionRunWatch` (Issue #380): which of toast / unseen a finished run
// goes to, pruning of deleted sessions, and not re-deciding on a re-render
// with the same data. `useSessions` is mocked so the list can be swapped.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionRecord, SessionSuggestionRun } from '../api/types';
import { useAppStore } from '../store';
import { useSuggestionRunWatch } from './useSuggestionRunWatch';

let data: SessionRecord[] | undefined;
vi.mock('../api/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/queries')>()),
  useSessions: () => ({ data }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const run = (id: number, status: SessionSuggestionRun['status'], comments = 0): SessionSuggestionRun => ({
  id,
  status,
  comments,
});
const session = (id: number, r: SessionSuggestionRun | null) => ({ id, suggestion_run: r }) as SessionRecord;

function Harness() {
  useSuggestionRunWatch();
  return null;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  data = undefined;
  useAppStore.setState({ selectedSessionId: 1, toasts: [], suggestionRunUnseen: {}, suggestionRunSeenRunning: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render() {
  act(() => root.render(createElement(Harness)));
}
function toasts() {
  return useAppStore.getState().toasts.map((t) => [t.text, t.tone]);
}
function unseen() {
  return useAppStore.getState().suggestionRunUnseen;
}

describe('useSuggestionRunWatch', () => {
  it('only takes the first list as a baseline', () => {
    data = [session(1, run(5, 'done', 2)), session(2, run(6, 'failed'))];
    render();
    expect(toasts()).toEqual([]);
    expect(unseen()).toEqual({});
  });

  it('toasts for the viewed session and marks the others unseen', () => {
    data = [session(1, run(5, 'running')), session(2, run(6, 'running')), session(3, run(7, 'running'))];
    render();
    data = [session(1, run(5, 'done', 2)), session(2, run(6, 'failed')), session(3, run(7, 'canceled'))];
    render();
    expect(toasts()).toEqual([['Suggestions finished: 2 suggestions', 'info']]);
    expect(unseen()).toEqual({ 2: { runId: 6, status: 'failed', comments: 0 } });
  });

  it('does not decide again when re-rendered with new arrays of the same content', () => {
    data = [session(1, run(5, 'running'))];
    render();
    data = [session(1, run(5, 'done', 1))];
    render();
    data = [session(1, run(5, 'done', 1))];
    render();
    data = [session(1, run(5, 'done', 1))];
    render();
    expect(useAppStore.getState().toasts).toHaveLength(1);
  });

  it('treats the first list after no data as the baseline', () => {
    data = undefined;
    render();
    data = [session(1, run(5, 'done', 1)), session(2, run(6, 'failed'))];
    render();
    expect(toasts()).toEqual([]);
    expect(unseen()).toEqual({});
  });

  it('prunes the unseen entry of a session that left the list', () => {
    data = [session(1, null), session(2, run(6, 'running'))];
    render();
    data = [session(1, null), session(2, run(6, 'done', 1))];
    render();
    expect(Object.keys(unseen())).toEqual(['2']);
    data = [session(1, null)];
    render();
    expect(unseen()).toEqual({});
  });

  it('drops an older unseen result when a new run shows as running, and does not bring it back after a cancel', () => {
    useAppStore.setState({ selectedSessionId: 1 });
    data = [session(1, null), session(2, run(6, 'done', 2))];
    render();
    useAppStore.getState().markSuggestionRunUnseen(2, { runId: 6, status: 'done', comments: 2 });
    data = [session(1, null), session(2, run(7, 'running'))];
    render();
    expect(unseen()).toEqual({});
    // Dismissed as running (seen), then canceled: nothing comes back.
    useAppStore.getState().markSuggestionRunSeenRunning(2, 7);
    data = [session(1, null), session(2, run(7, 'canceled'))];
    render();
    expect(unseen()).toEqual({});
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({});
  });

  it('keeps a seen run the list has not shown yet (a run this tab just started)', () => {
    data = [session(1, null), session(2, run(6, 'done'))];
    render();
    useAppStore.getState().markSuggestionRunSeenRunning(2, 7);
    data = [session(1, null), session(2, run(6, 'done'))];
    render();
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 2: 7 });
  });

  it('records the viewed session\'s running run as seen, and drops it when that run is no longer running', () => {
    data = [session(1, run(5, 'running')), session(2, run(6, 'running'))];
    render();
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 1: 5 });

    // Opening session 2 records it too; session 1's record stays while it runs.
    act(() => useAppStore.getState().setSelectedSessionId(2));
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 1: 5, 2: 6 });

    // Session 1 finishes while another one is viewed: it is unseen and no longer "seen running".
    data = [session(1, run(5, 'done', 1)), session(2, run(6, 'running'))];
    render();
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 2: 6 });
    expect(unseen()).toEqual({ 1: { runId: 5, status: 'done', comments: 1 } });

    // A new run in session 2 is a different id: dropped, then re-recorded while viewed.
    data = [session(1, run(5, 'done', 1)), session(2, run(9, 'running'))];
    render();
    expect(useAppStore.getState().suggestionRunSeenRunning).toEqual({ 2: 9 });
  });
});
