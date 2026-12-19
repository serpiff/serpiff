// @vitest-environment happy-dom
//
// `TerminalPanel`'s tabs and panes (Issue #959, docs/design.md §27 「タブと分割」): the layout is
// read when the panel opens, every change is PUT as a whole, a close asks first when a shell runs
// a command, and the last tab takes the panel with it. The xterm half (`TerminalView`) is a stub.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TerminalLayout, TerminalsInfo } from '../../api/types';
import { runTerminalCommand } from '../../lib/terminalCommands';
import { useAppStore } from '../../store';

const getTerminals = vi.fn<(id: number) => Promise<TerminalsInfo>>();
const putTerminals = vi.fn<(id: number, layout: TerminalLayout) => Promise<void>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getTerminals: (id: number) => getTerminals(id),
  putTerminals: (id: number, layout: TerminalLayout) => putTerminals(id, layout),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../api/token', () => ({ getToken: () => 'tok' }));
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (m: string) => confirmAction(m),
}));
const events = vi.hoisted(() => [] as string[]);
// A stub pane that does not consume what it looked at (a pane that went away while waiting).
const hold = vi.hoisted(() => ({ on: false }));
vi.mock('./TerminalView', async () => {
  const { createElement: h, useEffect, useRef } = await import('react');
  return {
    TerminalView: (p: {
      shellId: string;
      whenReady?: () => Promise<void>;
      checkShell?: () => Promise<boolean>;
      takeInitialFocus?: () => boolean;
      firstInput?: { peek: () => string | null; consume: () => void };
      onReleased?: (released: boolean) => void;
      waitForClick?: boolean;
    }) => {
      useEffect(() => {
        events.push(`focus:${p.shellId}:${p.takeInitialFocus?.()}`);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      const asked = useRef(false);
      useEffect(() => {
        // (the real view asks after a connection's replay)
        const first = p.firstInput?.peek();
        if (first && !hold.on) p.firstInput?.consume();
        if (first && !asked.current) {
          asked.current = true;
          events.push(`first:${p.shellId}:${JSON.stringify(first)}`);
        }
      }, [p]);
      useEffect(() => {
        void p.whenReady?.().then(() => events.push(`ready:${p.shellId}`));
      }, [p]);
      return h('div', { 'data-view': p.shellId, 'data-wait': String(p.waitForClick) }, p.shellId, h('button', { 'data-release': p.shellId, onClick: () => p.onReleased?.(true) }), h('button', { 'data-check': p.shellId, onClick: () => void p.checkShell?.().then((r) => events.push(`check:${p.shellId}:${r}`)) }));
    },
  };
});

import { TerminalPanel } from './TerminalPanel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let server: TerminalsInfo;

const one = (): TerminalsInfo => ({
  layout: { tabs: [{ id: 't1', panes: ['s1'], sizes: [1] }], active_tab: 't1', focused: {} },
  shells: { s1: { state: 'running' } },
});

const settle = async () => {
  // TanStack Query hands its notifications to observers on a timer.
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const views = () => [...container.querySelectorAll('[data-view]')].map((e) => e.getAttribute('data-view'));
const lastPut = () => putTerminals.mock.calls[putTerminals.mock.calls.length - 1][1];

async function mount(strict = false, scope?: 'develop') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const panel = createElement(QueryClientProvider, { client: qc }, createElement(TerminalPanel, { sessionId: 7, scope }));
  await act(async () => {
    root.render(strict ? createElement(StrictMode, null, panel) : panel);
  });
  await settle();
}

beforeEach(() => {
  server = one();
  events.length = 0;
  hold.on = false;
  getTerminals.mockImplementation(async () => structuredClone(server));
  putTerminals.mockImplementation(async (_id, layout) => {
    server = { ...server, layout };
  });
  apiGet.mockResolvedValue({
    id: 7,
    worktree_status: 'ready',
    worktree_path: '/w/serpiff-7',
    head_sha: 'abcdef1234567',
    last_opened_at: '2026-01-01T00:00:00Z',
    kind: { type: 'local_branch' },
  });
  confirmAction.mockResolvedValue(true);
  useAppStore.setState({ terminalOpen: true, terminalNewTabPending: null, language: 'en', selectedSessionId: 7 });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe('TerminalPanel heading (§79)', () => {
  const headSpan = () => container.querySelector('[title^="HEAD "]');
  it('names the head commit, and not the empty tree while the branch has no commits', async () => {
    await mount();
    expect(headSpan()?.textContent).toBe('abcdef1');
    act(() => root.unmount());
    root = createRoot(container);
    apiGet.mockResolvedValue({
      id: 7,
      worktree_status: 'ready',
      worktree_path: '/w/serpiff-7',
      head_sha: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      head_unborn: true,
      last_opened_at: '2026-01-01T00:00:00Z',
      kind: { type: 'local_branch' },
    });
    await mount();
    expect(container.textContent).toContain('/w/serpiff-7');
    expect(headSpan()).toBeNull();
    expect(container.textContent).not.toContain('4b825dc');
  });
});

describe('TerminalPanel layout', () => {
  it('shows the layout the server has: a tab per tab, and only the active tab\'s panes', async () => {
    server = {
      layout: {
        tabs: [
          { id: 't1', panes: ['s1'], sizes: [1] },
          { id: 't3-ab', panes: ['s2', 's3'], sizes: [0.5, 0.5] },
        ],
        active_tab: 't3-ab',
        focused: {},
      },
      shells: {},
    };
    await mount();
    const tabs = [...container.querySelectorAll('[role=tab]')].map((e) => e.textContent);
    expect(tabs).toEqual(['1', '3']);
    expect(views()).toEqual(['s2', 's3']);
  });

  it('[+] adds a numbered tab and PUTs the whole layout', async () => {
    await mount();
    await act(async () => button('New tab').click());
    await settle();
    expect(putTerminals).toHaveBeenCalledTimes(1);
    const put = lastPut();
    expect(put.tabs).toHaveLength(2);
    expect(put.tabs[1].id).toMatch(/^t2-/);
    expect(put.active_tab).toBe(put.tabs[1].id);
    expect(views()).toHaveLength(1);
  });

  it('[⫿] splits the focused pane, and is disabled with a reason at 4 panes', async () => {
    await mount();
    for (let i = 0; i < 3; i += 1) {
      await act(async () => button('Split pane').click());
      await settle();
    }
    expect(views()).toHaveLength(4);
    expect(lastPut().tabs[0].sizes).toHaveLength(4);
    expect(button('Split pane').getAttribute('aria-disabled')).toBe('true');
    expect(button('Split pane').title).toBe('A tab can have up to 4 panes');
    const before = putTerminals.mock.calls.length;
    await act(async () => button('Split pane').click());
    await settle();
    expect(putTerminals.mock.calls.length).toBe(before);
  });

  it('keys reach the open panel through the command bus', async () => {
    await mount();
    await act(async () => void runTerminalCommand('new-tab'));
    await settle();
    expect(lastPut().tabs).toHaveLength(2);
    await act(async () => void runTerminalCommand('tab-prev'));
    await settle();
    expect(views()).toEqual(['s1']);
  });

  it('a new tab asked while the panel was closed is made once the layout is here', async () => {
    useAppStore.setState({ terminalNewTabPending: 7 });
    await mount();
    expect(lastPut().tabs).toHaveLength(2);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });
});

describe('first input of a new tab (docs/design.md §47)', () => {
  const asked = { input: 'claude auth login\r', sessionId: 7 };
  const firsts = () => events.filter((e) => e.startsWith('first:'));

  it('an open panel makes the tab and hands its shell the input once', async () => {
    await mount();
    await act(async () => void runTerminalCommand('new-tab', asked));
    await settle();
    const put = lastPut();
    expect(put.tabs).toHaveLength(2);
    const shell = put.tabs[1].panes[0];
    expect(firsts()).toEqual([`first:${shell}:${JSON.stringify(asked.input)}`]);
    // a re-render or a remount of the pane finds nothing left
    await act(async () => button('Split pane').click());
    await settle();
    expect(firsts()).toHaveLength(1);
  });

  it('a request for another session is not taken', async () => {
    await mount();
    expect(runTerminalCommand('new-tab', { ...asked, sessionId: 8 })).toBe(false);
    await settle();
    expect(putTerminals).not.toHaveBeenCalled();
  });

  it('a plain new tab (Ctrl+Shift+`, [+]) has no input', async () => {
    await mount();
    await act(async () => void runTerminalCommand('new-tab'));
    await settle();
    await act(async () => button('New tab').click());
    await settle();
    expect(lastPut().tabs).toHaveLength(3);
    expect(firsts()).toEqual([]);
  });

  it('asked while closed: a new tab when a shell already runs', async () => {
    useAppStore.setState({ terminalNewTabPending: 7, terminalNewTabInput: asked.input });
    await mount();
    const put = lastPut();
    expect(put.tabs).toHaveLength(2);
    expect(firsts()).toEqual([`first:${put.tabs[1].panes[0]}:${JSON.stringify(asked.input)}`]);
    expect(useAppStore.getState().terminalNewTabInput).toBeNull();
  });

  it('asked while closed: the first tab is used when no shell was started', async () => {
    server = { ...one(), shells: {} };
    useAppStore.setState({ terminalNewTabPending: 7, terminalNewTabInput: asked.input });
    await mount();
    expect(putTerminals).not.toHaveBeenCalled();
    expect(firsts()).toEqual([`first:s1:${JSON.stringify(asked.input)}`]);
  });
});

describe('the map of first inputs', () => {
  const asked = { input: 'claude auth login\r', sessionId: 7 };
  const firsts = () => events.filter((e) => e.startsWith('first:'));

  it('forgets the input of a shell whose tab was closed', async () => {
    hold.on = true;
    await mount();
    await act(async () => void runTerminalCommand('new-tab', asked));
    await settle();
    const x = lastPut().tabs[1].panes[0];
    expect(firsts()).toHaveLength(1);
    await act(async () => container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Close tab"]')[1].click());
    await settle();
    expect(lastPut().tabs).toHaveLength(1);
    // The same shell id comes back with a layout read again (a failed PUT makes the panel read it):
    // its pane finds no input.
    const back = lastPut();
    server = { layout: { ...back, tabs: [...back.tabs, { id: 'tx', panes: [x], sizes: [1] }], active_tab: 'tx' }, shells: {} };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    putTerminals.mockRejectedValueOnce(new Error('boom'));
    await act(async () => button('New tab').click());
    await settle();
    expect(views()).toContain(x);
    expect(firsts()).toHaveLength(1);
    hold.on = false;
  });

  it('keeps the input of a tab made from the pending request while the layout changes around it', async () => {
    useAppStore.setState({ terminalNewTabPending: 7, terminalNewTabInput: asked.input });
    await mount();
    await act(async () => button('Split pane').click());
    await settle();
    expect(firsts()).toHaveLength(1);
  });
});

describe('a first input that cannot be served says why', () => {
  const asked = { input: 'claude auth login\r', sessionId: 7 };
  const toasts = () => useAppStore.getState().toasts.map((x) => x.text);
  beforeEach(() => useAppStore.setState({ toasts: [] }));

  it('at 8 shells, an open panel adds nothing and toasts the reason', async () => {
    server = {
      layout: {
        tabs: Array.from({ length: 8 }, (_, i) => ({ id: `t${i + 1}`, panes: [`s${i + 1}`], sizes: [1] })),
        active_tab: 't1',
        focused: {},
      },
      shells: {},
    };
    await mount();
    await act(async () => void runTerminalCommand('new-tab', asked));
    await settle();
    expect(putTerminals).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['A session can have up to 8 terminals']);
    expect(useAppStore.getState().terminalFirstInputDrops).toBe(1);
    // Ctrl+Shift+` without an input stays silent
    await act(async () => void runTerminalCommand('new-tab'));
    expect(toasts()).toHaveLength(1);
  });

  it('at 8 shells, a pending request toasts too', async () => {
    server = {
      layout: {
        tabs: Array.from({ length: 8 }, (_, i) => ({ id: `t${i + 1}`, panes: [`s${i + 1}`], sizes: [1] })),
        active_tab: 't1',
        focused: {},
      },
      shells: { s1: { state: 'running' } },
    };
    useAppStore.setState({ terminalNewTabPending: 7, terminalNewTabInput: asked.input });
    await mount();
    expect(toasts()).toEqual(['A session can have up to 8 terminals']);
  });

  it('a layout that cannot be read toasts', async () => {
    getTerminals.mockRejectedValue(new Error('boom'));
    useAppStore.setState({ terminalNewTabPending: 7, terminalNewTabInput: asked.input });
    await mount();
    expect(toasts()).toEqual(['Could not load the terminal layout.']);
    expect(useAppStore.getState().terminalNewTabInput).toBeNull();
  });

  it("another session's pending request toasts and is dropped", async () => {
    useAppStore.setState({ terminalNewTabPending: 99, terminalNewTabInput: asked.input });
    await mount();
    expect(toasts()).toHaveLength(1);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });
});

describe('closing', () => {
  const two = (): TerminalsInfo => ({
    layout: {
      tabs: [
        { id: 't1', panes: ['s1'], sizes: [1] },
        { id: 't2-x', panes: ['s2'], sizes: [1] },
      ],
      active_tab: 't1',
      focused: {},
    },
    shells: { s1: { state: 'running' }, s2: { state: 'busy' } },
  });

  it('closes a tab with no running command without asking', async () => {
    server = two();
    await mount();
    await act(async () => container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Close tab"]')[0].click());
    await settle();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(lastPut().tabs.map((t) => t.id)).toEqual(['t2-x']);
  });

  it('asks before closing a tab whose shell is busy, and keeps it on Cancel', async () => {
    server = two();
    await mount();
    confirmAction.mockResolvedValue(false);
    await act(async () => container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Close tab"]')[1].click());
    await settle();
    expect(confirmAction).toHaveBeenCalledWith('A process is running in this tab. Close it anyway?');
    expect(putTerminals).not.toHaveBeenCalled();
    confirmAction.mockResolvedValue(true);
    await act(async () => container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Close tab"]')[1].click());
    await settle();
    expect(lastPut().tabs.map((t) => t.id)).toEqual(['t1']);
  });

  it('asks about the pane\'s own shell, and shows the pane close only with 2 or more panes', async () => {
    server = {
      layout: { tabs: [{ id: 't1', panes: ['s1', 's2'], sizes: [0.5, 0.5] }], active_tab: 't1', focused: {} },
      shells: { s1: { state: 'running' }, s2: { state: 'busy' } },
    };
    await mount();
    const closes = container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Close pane"]');
    expect(closes).toHaveLength(2);
    await act(async () => closes[0].click());
    await settle();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(lastPut().tabs[0].panes).toEqual(['s2']);
    expect(container.querySelectorAll('button[aria-label^="Close pane"]')).toHaveLength(0);
  });

  it('PUTs an empty layout for the last tab and closes the panel', async () => {
    await mount();
    await act(async () => button('Close tab 1').click());
    await settle();
    expect(lastPut().tabs).toEqual([]);
    expect(useAppStore.getState().terminalOpen).toBe(false);
  });

  it('[⌄] closes the panel without touching the shells', async () => {
    await mount();
    await act(async () => button('Close terminal').click());
    expect(putTerminals).not.toHaveBeenCalled();
    expect(useAppStore.getState().terminalOpen).toBe(false);
  });
});

const tick = (ms = 30) => act(async () => new Promise((r) => setTimeout(r, ms)));

describe('a layout that moves under the panel', () => {
  const check = (shell: string) => container.querySelector<HTMLButtonElement>(`button[data-check="${shell}"]`)!;

  it('drops the pane whose shell is no longer in the server\'s layout (checkShell false)', async () => {
    server = {
      layout: { tabs: [{ id: 't1', panes: ['s1', 's2'], sizes: [0.5, 0.5] }], active_tab: 't1', focused: {} },
      shells: {},
    };
    await mount();
    server = { ...server, layout: { tabs: [{ id: 't1', panes: ['s1'], sizes: [1] }], active_tab: 't1', focused: {} } };
    await act(async () => check('s2').click());
    await settle();
    expect(events).toContain('check:s2:false');
    expect(views()).toEqual(['s1']);
  });

  it('follows a layout that was discarded and made again (t1 / s1)', async () => {
    server = {
      layout: { tabs: [{ id: 't5-ab', panes: ['s-9'], sizes: [1] }], active_tab: 't5-ab', focused: {} },
      shells: {},
    };
    await mount();
    expect(views()).toEqual(['s-9']);
    server = one();
    await act(async () => check('s-9').click());
    await settle();
    expect(views()).toEqual(['s1']);
    expect([...container.querySelectorAll('[role=tab]')].map((e) => e.textContent)).toEqual(['1']);
  });

  it('keeps an edit made while the layout was being read', async () => {
    await mount();
    let release: () => void = () => {};
    getTerminals.mockImplementationOnce(async () => {
      const snapshot = structuredClone(server);
      await new Promise<void>((r) => (release = r));
      return snapshot;
    });
    await act(async () => check('s1').click());
    await settle();
    await act(async () => button('New tab').click());
    await settle();
    release();
    await settle();
    await tick();
    expect(lastPut().tabs).toHaveLength(2);
    expect(container.querySelectorAll('[role=tab]')).toHaveLength(2);
  });

  it('says so when the session is being deleted (409 on the re-read)', async () => {
    await mount();
    const { ApiError } = await import('../../api/client');
    getTerminals.mockRejectedValueOnce(new ApiError(409, 'busy'));
    await act(async () => check('s1').click());
    await settle();
    expect(container.textContent).toContain('The session is being deleted or stopped');
    expect(events).toContain('check:s1:false');
    // The deletion failed and the refusal is lifted: Retry reads the layout again.
    const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!;
    await act(async () => retry.click());
    await settle();
    expect(container.textContent).not.toContain('The session is being deleted or stopped');
    expect(views()).toEqual(['s1']);
  });

  it('does not mount the panes when Retry meets a 409 again', async () => {
    await mount();
    const { ApiError } = await import('../../api/client');
    getTerminals.mockRejectedValueOnce(new ApiError(409, 'busy'));
    await act(async () => check('s1').click());
    await settle();
    getTerminals.mockRejectedValueOnce(new ApiError(409, 'busy'));
    const retry = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!;
    await act(async () => retry().click());
    await settle();
    expect(container.textContent).toContain('The session is being deleted or stopped');
    expect(views()).toEqual([]);
    // The refusal lifted: the next Retry brings the panes back.
    await act(async () => retry().click());
    await settle();
    expect(views()).toEqual(['s1']);
  });

  it('a pane made after the slot was taken waits for a click instead of connecting', async () => {
    await mount();
    expect(container.querySelector('[data-view=s1]')!.getAttribute('data-wait')).toBe('false');
    await act(async () => container.querySelector<HTMLButtonElement>('[data-release=s1]')!.click());
    server = {
      layout: { tabs: [{ id: 't1', panes: ['s9'], sizes: [1] }], active_tab: 't1', focused: {} },
      shells: {},
    };
    await act(async () => check('s1').click());
    await settle();
    expect(views()).toEqual(['s9']);
    expect(container.querySelector('[data-view=s9]')!.getAttribute('data-wait')).toBe('true');
  });

  it('takes the keyboard only after opening or the user\'s own action, not on a remount from a re-read', async () => {
    await mount();
    expect(events).toContain('focus:s1:true');
    server = {
      layout: { tabs: [{ id: 't1', panes: ['s9'], sizes: [1] }], active_tab: 't1', focused: {} },
      shells: {},
    };
    await act(async () => check('s1').click());
    await settle();
    expect(events).toContain('focus:s9:false');
    await act(async () => button('New tab').click());
    await settle();
    const added = [...events].reverse().find((e) => e.startsWith('focus:') && e !== 'focus:s9:false');
    expect(added).toMatch(/^focus:s[^:]+:true$/);
  });

  it('connects an existing pane at once, even while a PUT is stuck', async () => {
    server = {
      layout: {
        tabs: [
          { id: 't1', panes: ['s1'], sizes: [1] },
          { id: 't2-x', panes: ['s2'], sizes: [1] },
        ],
        active_tab: 't1',
        focused: {},
      },
      shells: {},
    };
    await mount();
    let unstick: () => void = () => {};
    putTerminals.mockImplementation(() => new Promise<void>((r) => (unstick = r)));
    await act(async () => void runTerminalCommand('tab-next'));
    await tick();
    expect(views()).toEqual(['s2']);
    expect(events).toContain('ready:s2');
    unstick();
    // (the unmount sends the waiting tab switch)
    putTerminals.mockImplementation(async () => {});
  });

  it('lets a new pane connect only after the PUT that adds its shell landed', async () => {
    await mount();
    putTerminals.mockImplementation(async (_id, layout) => {
      await new Promise((r) => setTimeout(r, 20));
      server = { ...server, layout };
      events.push('put');
    });
    await act(async () => button('Split pane').click());
    await tick(80);
    const put = events.indexOf('put');
    const ready = events.findIndex((e) => e.startsWith('ready:s-'));
    expect(put).toBeGreaterThanOrEqual(0);
    expect(ready).toBeGreaterThan(put);
  });

  it('ignores a second close while the first is still being decided', async () => {
    server = {
      layout: { tabs: [{ id: 't1', panes: ['s1', 's2'], sizes: [0.5, 0.5] }], active_tab: 't1', focused: {} },
      shells: { s1: { state: 'busy' }, s2: { state: 'running' } },
    };
    await mount();
    let answer: (ok: boolean) => void = () => {};
    confirmAction.mockImplementation(() => new Promise<boolean>((r) => (answer = r)));
    const closes = container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Close pane"]');
    await act(async () => closes[0].click());
    await tick();
    await act(async () => closes[1].click());
    await tick();
    expect(confirmAction).toHaveBeenCalledTimes(1);
    answer(true);
    await tick();
    expect(lastPut().tabs[0].panes).toEqual(['s2']);
  });
});

describe('the new tab asked with Ctrl+Shift+` while the panel was closed', () => {
  it('does not add a tab to an untouched initial layout (no shell started)', async () => {
    server = { ...one(), shells: { s1: { state: 'none' } } };
    useAppStore.setState({ terminalNewTabPending: 7 });
    await mount();
    expect(putTerminals).not.toHaveBeenCalled();
    expect(views()).toEqual(['s1']);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });

  it('is dropped when it was asked for another session', async () => {
    useAppStore.setState({ terminalNewTabPending: 99 });
    await mount();
    expect(putTerminals).not.toHaveBeenCalled();
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });

  it('is dropped when the panel is closed before it was served', async () => {
    getTerminals.mockImplementation(() => new Promise(() => {}));
    useAppStore.setState({ terminalNewTabPending: 7 });
    await mount();
    useAppStore.getState().setTerminalOpen(false);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });

  it('survives StrictMode\'s trial unmount: exactly one tab is made', async () => {
    useAppStore.setState({ terminalNewTabPending: 7 });
    await mount(true);
    expect(putTerminals).toHaveBeenCalledTimes(1);
    expect(lastPut().tabs).toHaveLength(2);
  });
});

// docs/design.md §59 「ターミナル」: `scope="develop"` follows the Develop mode's own flag and height.
describe('the Develop mode scope', () => {
  beforeEach(() => {
    useAppStore.setState({ terminalOpen: false, developTerminalOpen: true, developTerminalHeight: 333 });
  });

  it('shows while the Develop flag is open (the Review one closed), at the Develop height', async () => {
    await mount(false, 'develop');
    expect(views()).toEqual(['s1']);
    expect(container.querySelector<HTMLElement>('section[data-terminal]')!.style.height).toBe('333px');
  });

  it('renders nothing while only the Review flag is open', async () => {
    useAppStore.setState({ terminalOpen: true, developTerminalOpen: false });
    await mount(false, 'develop');
    expect(container.querySelector('section[data-terminal]')).toBeNull();
  });

  it('[⌄] and closing the last tab close the Develop panel, not the Review one', async () => {
    useAppStore.setState({ terminalOpen: true });
    await mount(false, 'develop');
    await act(async () => button('Close terminal').click());
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    expect(useAppStore.getState().terminalOpen).toBe(true);
    useAppStore.setState({ developTerminalOpen: true });
    await settle();
    await act(async () => button('Close tab 1').click());
    await settle();
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
    expect(useAppStore.getState().terminalOpen).toBe(true);
  });

  it('the resizer moves the Develop height only', async () => {
    useAppStore.setState({ terminalHeight: 200 });
    await mount(false, 'develop');
    const sep = container.querySelector<HTMLElement>('[role=separator]')!;
    // happy-dom lays nothing out: the height on screen is the saved one.
    const panel = container.querySelector<HTMLElement>('section[data-terminal]')!;
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ height: 333 } as DOMRect);
    await act(async () => {
      sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(useAppStore.getState().developTerminalHeight).toBe(349);
    expect(useAppStore.getState().terminalHeight).toBe(200);
    await act(async () => {
      sep.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(useAppStore.getState().developTerminalHeight).toBe(300);
  });
});

describe('tab markup', () => {
  it('keeps the close button beside the tab, not inside it', async () => {
    await mount();
    const tab = container.querySelector('[role=tab]')!;
    expect(tab.querySelector('button')).toBeNull();
    expect(tab.closest('[role=tablist]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Close tab 1"]')).not.toBeNull();
  });
});
