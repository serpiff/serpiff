// @vitest-environment happy-dom
//
// The right rail and the right panel (docs/design.md §13「レールと 1 区画ずつの表示」, §47, Issue
// #988): the rail's icons, tooltips, dot and clicks, the heading's right-end info and `Run…`, the
// content of the shown tab, a saved tab this session hides, the Claude chat's connection (closed
// when the panel closes or another tab is shown, the process stays), and the focus.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { QuestionThread, SessionInfo } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { RightPanelSplit } from './RightPanelSplit';
import { RightRail } from './RightRail';

vi.mock('../../api/token', () => ({ getToken: () => 'tok', getRequestToken: () => 'tok' }));
// Each panel body remembers a counter, to see whether its state survives.
function Stateful({ id }: { id: string }) {
  const [n, setN] = useState(0);
  return createElement('button', { id, onClick: () => setN(n + 1) }, `${id}:${n}`);
}
vi.mock('../Sidebar/SuggestionsPanel', () => ({ SuggestionsPanel: () => createElement(Stateful, { id: 'sugg-body-button' }) }));
vi.mock('../Sidebar/QuestionsPanel', () => ({ QuestionsPanel: () => createElement(Stateful, { id: 'quest-body' }) }));
vi.mock('../Sidebar/SuggestionsRunButton', () => ({
  SuggestionsRunButton: ({ running, onOpenDialog }: { running: boolean; onOpenDialog: () => void }) =>
    createElement('button', { id: 'run-button', 'data-running': String(running), onClick: onOpenDialog }, 'Run'),
}));
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: () => new Promise(() => {}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send() {}
  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

class FakeResizeObserver {
  cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
  }
  observe() {
    this.cb();
  }
  disconnect() {}
}

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: BASE, worktree_status: 'ready' } as unknown as SessionInfo;

function question(over: Partial<QuestionThread> = {}): QuestionThread {
  return {
    id: 1,
    path: 'a.go',
    side: 'right',
    line: 12,
    start_line: null,
    head_sha: HEAD,
    merge_base_sha: BASE,
    is_current: true,
    created_at: '2026-10-14T06:10:00Z',
    turns: [],
    ...over,
  };
}
const suggestion = (id: number, over: Record<string, unknown> = {}) =>
  ({ id, path: 'a.go', state: 'open', head_sha: HEAD, merge_base_sha: BASE, ...over }) as never;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;
let originalResizeObserver: unknown;
let originalClientWidth: PropertyDescriptor | undefined;
let originalWebSocket: unknown;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 3; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
}
async function mount(readOnly = false) {
  await act(async () => {
    root.render(
      createElement(
        DiffSourceContext.Provider,
        { value: { readOnly, commit: readOnly ? 'c'.repeat(40) : null, snapshot: null } },
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(RightRail, { sessionId: 7, railHost }),
          createElement(RightPanelSplit, { available: true, sessionId: 7 } as ComponentProps<typeof RightPanelSplit>, createElement('div', { id: 'main' })),
        ),
      ),
    );
  });
  await settle();
}
const railButton = (id: string) => railHost.querySelector<HTMLButtonElement>(`button[data-rail-panel="${id}"]`);
const railIds = () => [...railHost.querySelectorAll('button')].map((b) => b.dataset.railPanel);
const heading = () => container.querySelector<HTMLElement>('[data-right-panel-heading]');
const panel = () => container.querySelector<HTMLElement>('[data-right-panel]:not([data-closed])');
const get = () => useAppStore.getState();
/** Whether the body is in the panel and shown: not under a `display: none` wrapper or a closed panel. */
const visible = (id: string) => {
  const el = container.querySelector(`#${id}`);
  return el !== null && el.closest('[class*="tabHidden"], [data-closed]') === null;
};

beforeEach(() => {
  originalResizeObserver = (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver;
  originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  originalWebSocket = (globalThis as unknown as { WebSocket: unknown }).WebSocket;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1400 });
  FakeSocket.instances = [];
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(keys.session(7), PR);
  useAppStore.setState({ selectedSessionId: 7, rightPanelTab: 'claude', rightPanelLastTab: 'claude', rightPanelWidth: 420, fullFile: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  railHost = document.createElement('div');
  document.body.appendChild(railHost);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  railHost.remove();
  document.querySelectorAll('[data-diff-scroll]').forEach((e) => e.remove());
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = originalResizeObserver;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
  else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
});

describe('the right rail', () => {
  it('has Claude, Suggestions and Questions in that order, also with the panel closed', async () => {
    useAppStore.setState({ rightPanelTab: null });
    await mount();
    expect(railIds()).toEqual(['claude', 'suggestions', 'questions']);
    expect(panel()).toBeNull();
    expect(railHost.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
  });

  it('marks the open tab, and draws the line on the left (inner) edge', async () => {
    await mount();
    expect(railButton('claude')!.getAttribute('aria-pressed')).toBe('true');
    expect(railButton('claude')!.className).toMatch(/railButtonActiveRight/);
    expect(railButton('suggestions')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('tooltips carry the name and the count: unprocessed suggestions, current questions', async () => {
    qc.setQueryData(keys.suggestions(7), {
      running: null,
      suggestions: [suggestion(1), suggestion(2), suggestion(3, { state: 'denied' }), suggestion(4, { head_sha: OLD })],
    });
    qc.setQueryData(keys.questions(7), {
      running_turn_id: null,
      threads: [question(), question({ id: 2, is_current: false }), question({ id: 3, head_sha: OLD })],
    });
    await mount();
    expect(railButton('claude')!.title).toBe('Claude');
    expect(railButton('suggestions')!.title).toBe('Suggestions 2');
    // `is_current` is the server's view and ignored: the session's head / merge-base decide.
    expect(railButton('questions')!.title).toBe('Questions 2');
  });

  it('puts a dot on Suggestions while any is unprocessed, and none otherwise', async () => {
    qc.setQueryData(keys.suggestions(7), { running: null, suggestions: [suggestion(1)] });
    await mount();
    expect(railButton('suggestions')!.querySelector('[data-mark]')?.getAttribute('data-mark')).toBe('ai');
    expect(railButton('claude')!.querySelector('[data-mark]')).toBeNull();
    await act(async () => {
      qc.setQueryData(keys.suggestions(7), { running: null, suggestions: [suggestion(1, { state: 'accepted' })] });
    });
    await settle();
    expect(railButton('suggestions')!.querySelector('[data-mark]')).toBeNull();
  });

  it('clicking opens, switches and closes', async () => {
    useAppStore.setState({ rightPanelTab: null });
    await mount();
    await act(async () => railButton('questions')!.click());
    expect(get().rightPanelTab).toBe('questions');
    expect(get().rightPanelLastTab).toBe('questions');
    expect(heading()!.textContent).toContain('Questions');
    await act(async () => railButton('suggestions')!.click());
    expect(get().rightPanelTab).toBe('suggestions');
    expect(visible('sugg-body-button')).toBe(true);
    expect(visible('quest-body')).toBe(false);
    await act(async () => railButton('suggestions')!.click());
    expect(get().rightPanelTab).toBeNull();
    expect(get().rightPanelLastTab).toBe('suggestions');
    expect(panel()).toBeNull();
  });

  it('Suggestions and Questions are not shown in Commits (read-only); Claude is', async () => {
    await mount(true);
    expect(railIds()).toEqual(['claude']);
  });

  it('draws Claude in place of a saved tab this session hides, leaves the saved value, and a press compares with what is shown', async () => {
    useAppStore.setState({ rightPanelTab: 'questions', rightPanelLastTab: 'questions' });
    await mount(true);
    expect(heading()!.textContent).toBe('Claude');
    expect(railButton('claude')!.getAttribute('aria-pressed')).toBe('true');
    expect(get().rightPanelTab).toBe('questions');
    // Claude is what is shown, so pressing it closes (and does not rewrite the saved tab to claude).
    await act(async () => railButton('claude')!.click());
    expect(get().rightPanelTab).toBeNull();
    expect(get().rightPanelLastTab).toBe('questions');
  });
});

describe('the rail buttons control their content (aria-controls)', () => {
  it('point at the ids of the tab contents, the chat only while it is in the DOM', async () => {
    useAppStore.setState({ rightPanelTab: 'suggestions' });
    await mount();
    expect(railButton('suggestions')!.getAttribute('aria-controls')).toBe('right-panel-suggestions');
    expect(container.querySelector('#right-panel-suggestions')).not.toBeNull();
    expect(railButton('questions')!.getAttribute('aria-controls')).toBe('right-panel-questions');
    expect(container.querySelector('#right-panel-questions')).not.toBeNull();
    expect(railButton('claude')!.hasAttribute('aria-controls')).toBe(false); // not mounted
    await act(async () => railButton('claude')!.click());
    expect(railButton('claude')!.getAttribute('aria-controls')).toBe('right-panel-claude');
    expect(container.querySelector('#right-panel-claude')).not.toBeNull();
  });
});

describe('the right panel heading and content', () => {
  it('has no tab strip, and the close button closes the panel', async () => {
    await mount();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    await act(async () => heading()!.querySelector<HTMLButtonElement>('button[aria-label="Close panel"]')!.click());
    expect(get().rightPanelTab).toBeNull();
    expect(panel()).toBeNull();
  });

  it('Suggestions: the unprocessed count and Run… at the right end, and its panel', async () => {
    qc.setQueryData(keys.suggestions(7), { running: null, suggestions: [suggestion(1), suggestion(2)] });
    useAppStore.setState({ rightPanelTab: 'suggestions' });
    await mount();
    expect(heading()!.textContent).toBe('Suggestions2Run');
    expect(heading()!.querySelector('#run-button')!.getAttribute('data-running')).toBe('false');
    expect(container.querySelector('#sugg-body-button')).not.toBeNull();
    await act(async () => heading()!.querySelector<HTMLButtonElement>('#run-button')!.click());
    expect(get().suggestionRunDialogOpen).toBe(true);
    useAppStore.setState({ suggestionRunDialogOpen: false });
  });

  it('Suggestions: Run… reads the run in flight', async () => {
    qc.setQueryData(keys.suggestions(7), { running: { id: 1 }, suggestions: [] });
    useAppStore.setState({ rightPanelTab: 'suggestions' });
    await mount();
    expect(heading()!.querySelector('#run-button')!.getAttribute('data-running')).toBe('true');
  });

  it('Questions: the current thread count, and its panel', async () => {
    qc.setQueryData(keys.questions(7), { running_turn_id: null, threads: [question(), question({ id: 2 }), question({ id: 3, head_sha: OLD })] });
    useAppStore.setState({ rightPanelTab: 'questions' });
    await mount();
    expect(heading()!.textContent).toBe('Questions2');
    expect(container.querySelector('#quest-body')).not.toBeNull();
  });
});

describe('Suggestions and Questions stay mounted while not shown (their state survives)', () => {
  const press = (id: string) => act(async () => container.querySelector<HTMLButtonElement>(`#${id}`)!.click());
  const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

  it('survives switching to Claude and back', async () => {
    useAppStore.setState({ rightPanelTab: 'suggestions' });
    await mount();
    await press('sugg-body-button');
    await press('sugg-body-button');
    expect(text('sugg-body-button')).toBe('sugg-body-button:2');
    await act(async () => railButton('claude')!.click());
    expect(visible('sugg-body-button')).toBe(false); // display: none, so out of the Tab order
    await act(async () => railButton('suggestions')!.click());
    expect(visible('sugg-body-button')).toBe(true);
    expect(text('sugg-body-button')).toBe('sugg-body-button:2');
  });

  it('survives closing and reopening the panel, for both tabs', async () => {
    useAppStore.setState({ rightPanelTab: 'questions' });
    await mount();
    await press('quest-body');
    await act(async () => railButton('questions')!.click()); // close
    expect(panel()).toBeNull();
    expect(visible('quest-body')).toBe(false);
    await act(async () => railButton('suggestions')!.click());
    await press('sugg-body-button');
    await act(async () => railButton('suggestions')!.click()); // close
    await act(async () => railButton('questions')!.click());
    expect(text('quest-body')).toBe('quest-body:1');
    await act(async () => railButton('suggestions')!.click());
    expect(text('sugg-body-button')).toBe('sugg-body-button:1');
  });

  it('is still mounted, hidden, while the panel is closed from the start, and takes no width', async () => {
    useAppStore.setState({ rightPanelTab: null });
    await mount();
    expect(container.querySelector('#sugg-body-button')).not.toBeNull();
    expect(visible('sugg-body-button')).toBe(false);
    expect(container.querySelector('[data-right-panel][data-closed]')).not.toBeNull();
    expect(container.querySelector('[role="separator"]')).toBeNull(); // no resizer while closed
  });

  it('only the Claude chat is unmounted (and so disconnected) while not shown or closed', async () => {
    await mount();
    expect(container.querySelector('[data-right-panel-body="claude"]')).not.toBeNull();
    await act(async () => railButton('claude')!.click()); // close
    expect(container.querySelector('[data-right-panel-body="claude"]')).toBeNull();
    expect(FakeSocket.instances[0].closed).toBe(true);
  });
});

describe('the heading icon entrance', () => {
  const icon = () => heading()!.querySelector('svg')!;

  it('does not play on first mount, plays when a tab is opened from the rail, not on the Commits fallback', async () => {
    useAppStore.setState({ rightPanelTab: 'suggestions' });
    await mount();
    expect(icon().getAttribute('class')).toMatch(/rest/);
    await act(async () => railButton('questions')!.click());
    expect(icon().getAttribute('class')).toMatch(/play/);
    await act(async () => railButton('suggestions')!.click());
    expect(icon().getAttribute('class')).toMatch(/play/);
  });

  it('draws a new svg when switching Suggestions -> Questions even with equal play counts', async () => {
    useAppStore.setState({ rightPanelTab: null });
    await mount();
    await act(async () => railButton('suggestions')!.click()); // Suggestions: 1 play
    const before = icon();
    await act(async () => railButton('questions')!.click()); // Questions: 1 play too
    const after = icon();
    expect(after).not.toBe(before);
    expect(after.getAttribute('class')).toMatch(/play/);
  });

  it('is at rest where a saved tab is drawn as Claude (the fallback is not an opening)', async () => {
    useAppStore.setState({ rightPanelTab: 'questions' });
    await mount(true);
    expect(heading()!.textContent).toBe('Claude');
    expect(icon().getAttribute('class') ?? '').not.toMatch(/play/);
  });
});

describe('the Claude chat connection (docs/design.md §47 server)', () => {
  const sockets = () => FakeSocket.instances;

  it('connects when Claude is shown, closes when another tab is shown, and connects again on return', async () => {
    await mount();
    expect(sockets()).toHaveLength(1);
    expect(sockets()[0].closed).toBe(false);
    await act(async () => railButton('questions')!.click());
    expect(sockets()[0].closed).toBe(true);
    expect(sockets()).toHaveLength(1); // no second connection while Questions is shown
    await act(async () => railButton('claude')!.click());
    await settle();
    expect(sockets()).toHaveLength(2);
    expect(sockets()[1].closed).toBe(false);
  });

  it('closes when the panel closes, as before', async () => {
    await mount();
    await act(async () => railButton('claude')!.click());
    expect(get().rightPanelTab).toBeNull();
    expect(sockets()[0].closed).toBe(true);
  });

  it('does not keep the chat mounted but hidden', async () => {
    await mount();
    await act(async () => railButton('suggestions')!.click());
    expect(container.querySelector('[data-right-panel-body="claude"]')).toBeNull();
  });
});

describe('the focus', () => {
  function diff() {
    const el = document.createElement('div');
    el.tabIndex = -1;
    el.setAttribute('data-diff-scroll', '');
    document.body.appendChild(el);
    return el;
  }

  it('the close button returns the focus to the diff', async () => {
    const d = diff();
    useAppStore.setState({ rightPanelTab: 'questions' });
    await mount();
    const close = heading()!.querySelector<HTMLButtonElement>('button[aria-label="Close panel"]')!;
    act(() => close.focus());
    await act(async () => close.click());
    expect(document.activeElement).toBe(d);
  });

  it('switching tabs with the focus in the old content moves it to the diff; with it on the rail button it stays', async () => {
    const d = diff();
    useAppStore.setState({ rightPanelTab: 'suggestions' });
    await mount();
    act(() => container.querySelector<HTMLButtonElement>('#sugg-body-button')!.focus());
    expect(document.activeElement!.id).toBe('sugg-body-button');
    await act(async () => useAppStore.setState({ rightPanelTab: 'questions' }));
    expect(document.activeElement).toBe(d);
    // The rail button that was pressed keeps the focus.
    const btn = railButton('questions')!;
    act(() => btn.focus());
    await act(async () => btn.click());
    expect(document.activeElement).toBe(btn);
  });

  it('opening does not take the focus', async () => {
    const d = diff();
    useAppStore.setState({ rightPanelTab: null });
    await mount();
    act(() => d.focus());
    await act(async () => useAppStore.setState({ rightPanelTab: 'questions' }));
    expect(document.activeElement).toBe(d);
  });
});
