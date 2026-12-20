// @vitest-environment happy-dom
//
// The login button's hook next to the real `TerminalPanel` on one QueryClient (docs/design.md §47):
// the hook only reads the layout cache, so it must not keep the panel's query alive (a stale layout
// on the next opening) nor replace its queryFn (a failed PUT could no longer read it again).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TerminalLayout, TerminalsInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { TerminalPanel } from '../Terminal/TerminalPanel';
import { useLoginInTerminal } from './useLoginInTerminal';

const getTerminals = vi.fn<(id: number) => Promise<TerminalsInfo>>();
const putTerminals = vi.fn<(id: number, layout: TerminalLayout) => Promise<void>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getTerminals: (id: number) => getTerminals(id),
  putTerminals: (id: number, layout: TerminalLayout) => putTerminals(id, layout),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../api/token', () => ({ getToken: () => 'tok', getRequestToken: () => 'tok' }));
const firsts = vi.hoisted(() => [] as string[]);
vi.mock('../Terminal/TerminalView', async () => {
  const { createElement: h, useEffect } = await import('react');
  return {
    TerminalView: (p: { shellId: string; firstInput?: { peek: () => string | null; consume: () => void } }) => {
      useEffect(() => {
        const first = p.firstInput?.peek();
        if (first) p.firstInput?.consume();
        if (first) firsts.push(p.shellId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return h('div', { 'data-view': p.shellId }, p.shellId);
    },
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let server: TerminalsInfo;
const pressed: { fn: () => void } = { fn: () => {} };

const info = (state: 'none' | 'running'): TerminalsInfo => ({
  layout: { tabs: [{ id: 't1', panes: ['s1'], sizes: [1] }], active_tab: 't1', focused: {} },
  shells: { s1: { state } },
});
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

function Both({ open }: { open: boolean }) {
  const login = useLoginInTerminal(7, 'review');
  useEffect(() => {
    pressed.fn = login.onClick;
  });
  return open ? createElement(TerminalPanel, { sessionId: 7 }) : null;
}
async function render(open: boolean) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Both, { open })));
  });
  await settle();
}

beforeEach(() => {
  firsts.length = 0;
  server = info('none');
  getTerminals.mockImplementation(async () => structuredClone(server));
  putTerminals.mockImplementation(async (_id, layout) => {
    server = { ...server, layout };
  });
  apiGet.mockResolvedValue({ id: 7, worktree_status: 'ready', worktree_path: '/w', head_sha: 'abcdef1234567', last_opened_at: '', kind: { type: 'local_branch' } });
  useAppStore.setState({ terminalOpen: false, terminalNewTabPending: null, terminalNewTabInput: null, language: 'en', selectedSessionId: 7, toasts: [] });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe('the login hook beside the panel', () => {
  it('reads the layout again when the panel opens again', async () => {
    useAppStore.setState({ terminalOpen: true });
    await render(true);
    expect(getTerminals).toHaveBeenCalledTimes(1);
    useAppStore.setState({ terminalOpen: false });
    await render(false);
    useAppStore.setState({ terminalOpen: true });
    await render(true);
    expect(getTerminals).toHaveBeenCalledTimes(2);
  });

  it('a failed PUT still reads the layout again', async () => {
    useAppStore.setState({ terminalOpen: true });
    await render(true);
    putTerminals.mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="New tab"]')!.click());
    await settle();
    expect(getTerminals.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).not.toContain('Could not load');
  });

  it('does not type into a shell that is running, whatever the stale cache said', async () => {
    useAppStore.setState({ terminalOpen: true });
    await render(true); // shells are 'none' now
    useAppStore.setState({ terminalOpen: false });
    await render(false);
    server = info('running');
    await act(async () => pressed.fn());
    await render(true);
    expect(putTerminals.mock.calls.at(-1)![1].tabs).toHaveLength(2);
    expect(firsts).toEqual([putTerminals.mock.calls.at(-1)![1].tabs[1].panes[0]]);
  });
});
