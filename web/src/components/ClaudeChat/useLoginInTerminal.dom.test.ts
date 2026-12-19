// @vitest-environment happy-dom
//
// The account_error note's button (docs/design.md §47): shown only for that exit, off with a reason
// at 8 shells or a Missing worktree, and a click asks the terminal for a new tab with the input.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { TerminalsInfo } from '../../api/types';
import { initialChatState } from '../../lib/claudeChat';
import { registerTerminalCommands } from '../../lib/terminalCommands';
import { useAppStore } from '../../store';
import { ChatTimeline } from './ChatTimeline';
import { useLoginInTerminal } from './useLoginInTerminal';

const session = vi.hoisted(() => ({ status: 'ready' }));
vi.mock('../../api/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/queries')>()),
  useSession: () => ({ data: { worktree_status: session.status } }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function Note({ reason, scope = 'review' }: { reason: string; scope?: 'review' | 'develop' }) {
  const login = useLoginInTerminal(7, scope);
  const state = { ...initialChatState(), ready: true, exited: { code: null, reason } };
  return createElement(ChatTimeline, { state, onAnswer: vi.fn(), login });
}

const button = () => container.querySelector<HTMLButtonElement>('button')!;
const layoutWith = (shells: number): TerminalsInfo => ({
  layout: {
    tabs: Array.from({ length: shells }, (_, i) => ({ id: `t${i + 1}`, panes: [`s${i + 1}`], sizes: [1] })),
    active_tab: 't1',
    focused: {},
  },
  shells: {},
});

async function mount(reason = 'account_error', scope?: 'develop') {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Note, { reason, scope })));
  });
}

beforeEach(() => {
  session.status = 'ready';
  useAppStore.setState({
    language: 'en',
    terminalOpen: false,
    developTerminalOpen: false,
    terminalNewTabPending: null,
    terminalNewTabInput: null,
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Log in in terminal', () => {
  it('shows only for account_error', async () => {
    await mount('account_error');
    expect(button().textContent).toBe('Log in in terminal');
    await mount('stopped');
    expect(container.querySelector('button')).toBeNull();
  });

  it('a closed panel opens with a pending new tab that carries the input', async () => {
    await mount();
    await act(async () => button().click());
    const s = useAppStore.getState();
    expect(s.terminalOpen).toBe(true);
    expect(s.terminalNewTabPending).toBe(7);
    expect(s.terminalNewTabInput).toBe('claude auth login\r');
  });

  it('opens the Develop mode\'s terminal for the Develop screen\'s chat', async () => {
    await mount('account_error', 'develop');
    await act(async () => button().click());
    const s = useAppStore.getState();
    expect(s.developTerminalOpen).toBe(true);
    expect(s.terminalOpen).toBe(false);
  });

  it('an open panel gets the new-tab command with the input', async () => {
    const handler = vi.fn().mockReturnValue(true);
    const off = registerTerminalCommands(handler);
    useAppStore.setState({ terminalOpen: true });
    await mount();
    await act(async () => button().click());
    off();
    expect(handler).toHaveBeenCalledWith('new-tab', { input: 'claude auth login\r', sessionId: 7 });
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });

  it('is off with the reason at 8 shells, and a click does nothing', async () => {
    qc.setQueryData(keys.terminals(7), layoutWith(8));
    await mount();
    expect(button().getAttribute('aria-disabled')).toBe('true');
    expect(button().title).toBe('A session can have up to 8 terminals');
    await act(async () => button().click());
    expect(useAppStore.getState().terminalOpen).toBe(false);
    expect(useAppStore.getState().terminalNewTabPending).toBeNull();
  });

  it('is off after a press until the next exit comes', async () => {
    const state = (reason: string) => ({ ...initialChatState(), ready: true, exited: { code: null, reason } });
    const render = (exited: ReturnType<typeof state>) =>
      act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: qc }, createElement(ChatTimeline, { state: exited, onAnswer: vi.fn(), login: { onClick: onLogin, disabledReason: null } })),
        );
      });
    const onLogin = vi.fn();
    const first = state('account_error');
    await render(first);
    await act(async () => button().click());
    await act(async () => button().click());
    expect(onLogin).toHaveBeenCalledTimes(1);
    expect(button().getAttribute('aria-disabled')).toBe('true');
    await render(state('account_error')); // another exit: on again
    expect(button().getAttribute('aria-disabled')).toBe('false');
    await act(async () => button().click());
    expect(onLogin).toHaveBeenCalledTimes(2);
  });

  const renderNote = (onClick: () => boolean, drops: number) =>
    act(async () => {
      const state = { ...initialChatState(), ready: true, exited: { code: null, reason: 'account_error' } };
      root.render(createElement(ChatTimeline, { state, onAnswer: vi.fn(), login: { onClick, disabledReason: null, drops } }));
    });

  it('a press that did nothing does not turn the button off', async () => {
    const onClick = vi.fn(() => false);
    await renderNote(onClick, 0);
    await act(async () => button().click());
    await act(async () => button().click());
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('a press the terminal dropped (it toasted why) can be repeated', async () => {
    const onClick = vi.fn(() => true);
    await renderNote(onClick, 0);
    await act(async () => button().click());
    expect(button().getAttribute('aria-disabled')).toBe('true');
    await renderNote(onClick, 1);
    expect(button().getAttribute('aria-disabled')).toBe('false');
  });

  it('is on with 7 shells', async () => {
    qc.setQueryData(keys.terminals(7), layoutWith(7));
    await mount();
    expect(button().getAttribute('aria-disabled')).not.toBe('true');
  });

  it('is off with the reason while the worktree is missing', async () => {
    session.status = 'missing';
    await mount();
    expect(button().getAttribute('aria-disabled')).toBe('true');
    expect(button().title).toBe('The worktree is missing, so there is no shell to open.');
  });
});
