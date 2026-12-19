// @vitest-environment happy-dom
//
// The end of a Party Snake play (docs/design.md §16 「Approve の後のセッションの片付け」): an Approve's
// play, timed out or closed by the scrim's click or by Esc, opens `ApproveCloseDialog` for its candidate,
// or drops it, decided as the play ends. The closing click is taken by the scrim, so it does not reach the dialog as a
// backdrop click.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_INFO } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { ApproveCloseDialog } from '../ApproveCloseDialog/ApproveCloseDialog';
import { PartySnakeHost } from './PartySnakeHost';

vi.mock('../../lib/themedSvg', () => ({ useThemedSvgSrc: () => null }));
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (path: string) => {
    if (path.split('?')[0] === `/api/sessions/${SESSION_INFO.id}`) return SESSION_INFO;
    throw new Error(`unexpected GET ${path}`);
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = SESSION_INFO.id;
let container: HTMLDivElement;
let root: Root;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const dialog = () => container.querySelector('[role="alertdialog"]');
const openFor = () => useAppStore.getState().approveCloseOpenFor;

// `ApproveCloseDialog` resets `approveCloseOpenFor` to null in the same act when the session it was opened
// for is not the selected one, so the end state alone cannot show that a play did not open it: record
// every value it took instead.
let opens: unknown[];
let unsubscribe: () => void;
const expectNeverOpened = () => expect(opens).toEqual([]);

// The scrim is the first thing the host renders; a mouse click (`detail` 1) on it ends the play.
const scrim = () => container.firstElementChild as HTMLElement;
const clickScrim = () => {
  expect(useAppStore.getState().partySnake).not.toBeNull(); // the scrim of a play in progress
  return act(async () => void scrim().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
};
const pressEsc = (repeat = false) =>
  act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat, bubbles: true, cancelable: true })));

/** What `ReviewDialog` does on a successful Approve. */
const approve = () =>
  act(async () => {
    useAppStore.getState().setApproveCloseCandidate(ID);
    useAppStore.getState().playPartySnake('approve');
  });

beforeEach(async () => {
  opens = [];
  unsubscribe = useAppStore.subscribe((st, prev) => {
    if (st.approveCloseOpenFor !== null && st.approveCloseOpenFor !== prev.approveCloseOpenFor) opens.push(st.approveCloseOpenFor);
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  useAppStore.setState({
    selectedSessionId: ID,
    approveCloseCandidate: null,
    approveCloseOpenFor: null,
    partySnake: null,
    cliErrors: [],
    appMode: 'review',
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  qc.setQueryData(keys.session(ID), SESSION_INFO); // fetched already, so the dialog mounts at once
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(PartySnakeHost), createElement(ApproveCloseDialog)),
    );
  });
});

afterEach(() => {
  unsubscribe();
  act(() => root.unmount());
  // The scrim's 400ms pointer guard and, after an Esc, `guardHeldEscape`'s 1s timer live on `window` past
  // the unmount; let both expire here so they cannot swallow the next test's events.
  act(() => void vi.runOnlyPendingTimers());
  container.remove();
  vi.useRealTimers();
  useAppStore.setState({
    selectedSessionId: null,
    approveCloseCandidate: null,
    approveCloseOpenFor: null,
    partySnake: null,
    mergeSessionId: null,
    helpOpen: false,
    appMode: 'review',
  });
});

describe('PartySnakeHost and the Approve question', () => {
  it('opens the dialog when the play times out', async () => {
    await approve();
    expect(openFor()).toBeNull();
    await act(async () => vi.advanceTimersByTime(3300));
    await settle();
    expect(openFor()).toBe(ID);
    expect(dialog()).not.toBeNull();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
    expect(useAppStore.getState().partySnake).toBeNull();
  });

  it('opens it when a click on the scrim ends the play, and that click does not close it', async () => {
    await approve();
    await clickScrim();
    await settle();
    expect(openFor()).toBe(ID);
    expect(dialog()).not.toBeNull();
    // The second click of a double-click, within the 400ms guard, is dropped before the backdrop.
    const backdrop = dialog()!.parentElement!;
    await act(async () => void backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 })));
    expect(openFor()).toBe(ID);
    expect(dialog()).not.toBeNull();
    expect(useAppStore.getState().partySnake).toBeNull();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
  });

  it('opens it when Esc ends the play, and the held key repeating does not close it', async () => {
    await approve();
    await pressEsc();
    await settle();
    expect(openFor()).toBe(ID);
    expect(dialog()).not.toBeNull(); // shown, so its Esc listener is registered
    await pressEsc(true);
    await pressEsc(true);
    await settle();
    expect(openFor()).toBe(ID);
    expect(dialog()).not.toBeNull();
  });

  // What was done during the play is the state when it ends.
  it('does not open when another session is selected by then', async () => {
    await approve();
    useAppStore.setState({ selectedSessionId: ID + 1 });
    await clickScrim();
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
  });

  it('drops the candidate when the app is in Develop by then', async () => {
    await approve();
    useAppStore.setState({ appMode: 'develop' });
    await clickScrim();
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
  });

  it('does not open while a text field has focus', async () => {
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    await approve();
    input.focus();
    await clickScrim();
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
    input.remove();
  });

  it('does not open while another modal is up', async () => {
    await approve();
    useAppStore.setState({ helpOpen: true });
    await clickScrim();
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
    useAppStore.setState({ helpOpen: false });
  });

  it('does not open while a component-owned modal (aria-modal) is on screen', async () => {
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    await approve();
    await clickScrim();
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
    modal.remove();
  });

  it('drops the candidate when another session is open by then', async () => {
    await approve();
    useAppStore.setState({ selectedSessionId: ID + 1 });
    await act(async () => vi.advanceTimersByTime(3300));
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
  });

  it('drops the candidate when a front dialog is open', async () => {
    await approve();
    useAppStore.setState({ cliErrors: [{ target: '/a', message: 'boom' }] });
    await act(async () => vi.advanceTimersByTime(3300));
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
  });

  it('drops the candidate when a Comment play replaces the Approve one', async () => {
    await approve();
    await act(async () => useAppStore.getState().playPartySnake('comment'));
    await act(async () => vi.advanceTimersByTime(3300));
    expectNeverOpened();
    expect(useAppStore.getState().approveCloseCandidate).toBeNull();
  });

  it('does not ask after a plain play without a candidate', async () => {
    await act(async () => useAppStore.getState().playPartySnake('approve'));
    await act(async () => vi.advanceTimersByTime(3300));
    expect(useAppStore.getState().partySnake).toBeNull();
    expectNeverOpened();
  });
});
