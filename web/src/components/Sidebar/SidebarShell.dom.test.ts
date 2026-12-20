// @vitest-environment happy-dom
//
// The sidebar card under a pop-out (Issue #986, docs/design.md §48「ポップアウトとサイドバーのカード」):
// while the Conversation pop-out or a check run's dialog covers the diff, the card is covered
// (`data-covered` and `aria-hidden`, never `inert`, §48「覆われた側に `inert` を使わない」; the docked
// sidebar is not covered), and when the pop-out closes the covered marks are gone before the dialog's
// cleanup gives the focus back to the button in the card that opened it. A stand-in for `App`'s wiring
// (`<SidebarShell covered={diffCovered}>` and `useCoveredFocusGuard` next to the two dialogs):
// rendering the whole `App` here would need the whole API. The focus guard judges by the DOM at the
// time of the `focusin`, so the order is real: were the marks still there, the guard would push the
// focus back out of the card.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { CheckRunItem, ChecksInfo, SessionInfo } from '../../api/types';
import { rememberCheckDialogOpener } from '../../lib/checkDialogOpener';
import type { SidebarForm } from '../../lib/sidebarLayout';
import { useCoveredFocusGuard } from '../../lib/useCoveredFocusGuard';
import { selectDiffCovered, useAppStore } from '../../store';
import { CheckRunDialog } from './CheckRunDialog';
import { ConversationDialog } from './ConversationDialog';
import { SidebarShell } from './SidebarShell';

vi.mock('./ConversationPanel', () => ({ ConversationPanel: () => h('div', null, 'panel') }));
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: () => new Promise(() => {}), // nothing but the two dialogs' own calls below reaches the network
  getConversation: () => Promise.resolve({ description: null, items: [] }),
  getCheckRunDetail: () => Promise.resolve({ attempt: 1, steps: [], annotations: [], annotations_truncated: false, output: null }),
  getCheckLog: () => Promise.resolve({ available: true, never_ran: false, truncated: false, lines: [] }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = { id: 7, kind: { type: 'pull_request', number: 1 } } as unknown as SessionInfo;
const run = {
  type: 'check_run',
  id: 11,
  name: 'test',
  workflow: 'CI',
  event: 'pull_request',
  status: 'COMPLETED',
  conclusion: 'FAILURE',
  category: 'failing',
  started_at: '2026-10-03T10:00:00Z',
  completed_at: '2026-10-03T10:01:23Z',
  details_url: null,
  required: false,
  annotations_count: 0,
  actions: null,
} as unknown as CheckRunItem;
const checks: ChecksInfo = {
  head_sha: 'a'.repeat(40),
  summary: { failing: 1, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
  items: [run],
  poll_interval_secs: 0,
};

let container: HTMLDivElement;
let root: Root;

/** `App`'s wiring: the shell takes `covered` from the store, the dialogs sit beside it. */
function Window({ form }: { form: SidebarForm }) {
  const diffCovered = useAppStore(selectDiffCovered);
  useCoveredFocusGuard(diffCovered);
  return h(
    'div',
    null,
    h('button', { id: 'outside' }, 'outside'),
    h(SidebarShell, {
      form,
      width: 300,
      covered: diffCovered,
      children: [h('button', { key: 'c', id: 'popConv' }, 'pop'), h('button', { key: 'k', id: 'popCheck' }, 'run')],
    }),
    h(ConversationDialog, { sessionId: 7 }),
    h(CheckRunDialog, { sessionId: 7 }),
  );
}

let qc: QueryClient;

/** Renders (or re-renders, with the same root and query client) the window in `form`. */
async function mount(form: SidebarForm) {
  await act(async () => {
    root.render(h(QueryClientProvider, { client: qc }, h(Window, { form })));
  });
}

const $ = (id: string) => document.getElementById(id) as HTMLButtonElement;
/** The card's contents. */
const sidebar = () => $('popConv').parentElement!;
/** The card's (or the docked sidebar's) own element: it carries the covered marks and the dimming. */
const shell = () => sidebar().parentElement!;

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(keys.session(7), session);
  qc.setQueryData(keys.checks(7), checks);
  useAppStore.setState({ conversationDialogOpen: false, checkDialogRunId: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ conversationDialogOpen: false, checkDialogRunId: null });
});

const openConversation = () => act(async () => useAppStore.getState().setConversationDialogOpen(true));
const closeConversation = () => act(async () => useAppStore.getState().setConversationDialogOpen(false));
const openCheck = () => act(async () => useAppStore.getState().setCheckDialogRunId(11));
const closeCheck = () => act(async () => useAppStore.getState().setCheckDialogRunId(null));

const NOT_COVERED = (el: Element) => !el.hasAttribute('data-covered') && !el.hasAttribute('aria-hidden') && !el.hasAttribute('inert');
const IS_COVERED = (el: Element) => el.getAttribute('data-covered') === '' && el.getAttribute('aria-hidden') === 'true' && !el.hasAttribute('inert');
const popout = () => container.querySelector<HTMLElement>('[data-popout]');

describe('the sidebar card under a pop-out', () => {
  it('is not covered while no pop-out is open: no data-covered, no aria-hidden, no inert', async () => {
    await mount('card');
    expect(NOT_COVERED(shell())).toBe(true);
    expect(NOT_COVERED(sidebar())).toBe(true);
  });

  it('is covered under the Conversation pop-out (never inert) and usable again after it closes', async () => {
    await mount('card');
    await openConversation();
    expect(popout()).not.toBeNull();
    expect(IS_COVERED(shell())).toBe(true);
    expect(sidebar().hasAttribute('inert')).toBe(false);
    await closeConversation();
    expect(NOT_COVERED(shell())).toBe(true);
    // Focusable again.
    $('popConv').focus();
    expect(document.activeElement).toBe($('popConv'));
  });

  it('is covered under a check run dialog', async () => {
    await mount('card');
    await openCheck();
    expect(popout()).not.toBeNull();
    expect(IS_COVERED(shell())).toBe(true);
    await closeCheck();
    expect(NOT_COVERED(shell())).toBe(true);
  });

  it('stays open: the card is still there while covered', async () => {
    await mount('card');
    await openConversation();
    expect(shell().isConnected).toBe(true);
    expect(shell().hasAttribute('data-sidebar-card')).toBe(true);
    // The card carries the mark the CSS dims by (its ::after takes the clicks the backdrop does not
    // reach). happy-dom has no layout or pseudo-elements, so that the click really stops there cannot
    // be hit-tested here.
    expect(shell().hasAttribute('data-covered')).toBe(true);
    // The card has the same resizer as the docked one (Issue #1539), inside the covered card, so it is under the dimming
    // and `aria-hidden`, and the focus guard keeps Tab off it (it has a tabindex).
    const separator = shell().querySelector('[role="separator"]');
    expect(separator).not.toBeNull();
    expect(shell().children.length).toBe(2);
  });

  it('sends focus that lands in the covered card back to where it was (outside it)', async () => {
    await mount('card');
    $('outside').focus();
    await openConversation();
    // The dialog took the focus on opening; put it back outside, as a click there would.
    $('outside').focus();
    expect(document.activeElement).toBe($('outside'));
    $('popConv').focus();
    expect(document.activeElement).toBe($('outside'));
  });

  it('sends focus that lands in the covered card to the pop-out when there is no place to go back to', async () => {
    await mount('card');
    await openConversation();
    (document.activeElement as HTMLElement | null)?.blur();
    $('popConv').focus();
    expect(document.activeElement).toBe(popout());
  });

  it('gives the Conversation pop-out button the focus back, covered marks already gone', async () => {
    await mount('card');
    $('popConv').focus();
    expect(document.activeElement).toBe($('popConv'));
    await openConversation();
    expect(document.activeElement).not.toBe($('popConv'));
    await closeConversation();
    // The dialog's cleanup focuses the button inside the card; the guard sees no `data-covered` any more.
    expect(document.activeElement).toBe($('popConv'));
  });

  it('gives the check run button the focus back, covered marks already gone', async () => {
    await mount('card');
    $('popCheck').focus();
    rememberCheckDialogOpener($('popCheck'));
    await openCheck();
    expect(document.activeElement).not.toBe($('popCheck'));
    await closeCheck();
    expect(document.activeElement).toBe($('popCheck'));
  });

  it('puts the guard away on close: focus() in the card works, and Tab is left to the browser', async () => {
    await mount('card');
    await openConversation();
    await closeConversation();
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    $('outside').focus();
    act(() => {
      document.dispatchEvent(e);
    });
    expect(e.defaultPrevented).toBe(false);
    $('popCheck').focus();
    expect(document.activeElement).toBe($('popCheck'));
  });
});

describe('Tab under a pop-out', () => {
  const tab = (shift = false) => {
    const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(e);
    });
  };

  it('skips the covered card and goes around the pop-out', async () => {
    await mount('card');
    await openConversation();
    $('outside').focus();
    tab();
    expect(popout()!.contains(document.activeElement)).toBe(true); // card (covered) skipped
    tab(true);
    expect(document.activeElement).toBe($('outside'));
    tab(true); // wraps to the end: the pop-out's last tabbable, not the card
    expect(popout()!.contains(document.activeElement)).toBe(true);
  });

  it('goes into the docked sidebar, which is not covered', async () => {
    await mount('docked');
    await openConversation();
    $('outside').focus();
    tab();
    expect(document.activeElement).toBe($('popConv'));
  });
});

describe('the sidebar changing shape under an open pop-out', () => {
  it('is covered as a card, not as docked, and covered again as a card', async () => {
    await mount('card');
    await openConversation();
    expect(IS_COVERED(shell())).toBe(true);
    await mount('docked');
    expect(NOT_COVERED(shell())).toBe(true);
    await mount('card');
    expect(IS_COVERED(shell())).toBe(true);
  });
});

describe('the docked and closed sidebar under a pop-out', () => {
  it.each<SidebarForm>(['docked', 'closed'])('is not covered when %s', async (form) => {
    await mount(form);
    await openConversation();
    expect(NOT_COVERED(shell())).toBe(true);
    expect(NOT_COVERED(sidebar())).toBe(true);
    await closeConversation();
    await openCheck();
    expect(NOT_COVERED(shell())).toBe(true);
  });

  it('can be focused while the pop-out is open (docked)', async () => {
    await mount('docked');
    await openConversation();
    $('popCheck').focus();
    expect(document.activeElement).toBe($('popCheck'));
  });
});

describe('the left rail under a pop-out (Issue #988)', () => {
  const rail = () => document.querySelector<HTMLElement>('[data-sidebar-rail]')!;
  async function mountWithRail(form: SidebarForm) {
    await act(async () => {
      root.render(h(QueryClientProvider, { client: qc }, h(SidebarShell, { form, width: 300, showRail: true, covered: useAppStore.getState().conversationDialogOpen, children: null })));
    });
  }

  it('is covered and dimmed with the card while a pop-out covers the diff, and usable again after', async () => {
    useAppStore.setState({ conversationDialogOpen: true });
    await mountWithRail('card');
    expect(IS_COVERED(rail())).toBe(true);
    useAppStore.setState({ conversationDialogOpen: false });
    await mountWithRail('card');
    expect(NOT_COVERED(rail())).toBe(true);
  });

  it('stays usable beside a docked panel', async () => {
    useAppStore.setState({ conversationDialogOpen: true });
    await mountWithRail('docked');
    expect(NOT_COVERED(rail())).toBe(true);
  });
});

describe('the rail element and the panel part (Issue #988)', () => {
  const rail = () => document.querySelector<HTMLElement>('[data-sidebar-rail]');
  const pair = () => document.querySelector<HTMLElement>('[class*="sidebarPair"]')!;
  async function mountShell(form: SidebarForm, showRail: boolean, railRef?: (el: HTMLDivElement | null) => void) {
    await act(async () => {
      root.render(h(QueryClientProvider, { client: qc }, h(SidebarShell, { form, width: 300, showRail, railRef, children: h('i', { id: 'content' }) })));
    });
  }

  it('draws no rail unless asked (the home and Setup screens), and hands its element to railRef', async () => {
    await mountShell('docked', false);
    expect(rail()).toBeNull();
    let el: HTMLDivElement | null = null;
    await mountShell('docked', true, (e) => (el = e));
    expect(rail()).not.toBeNull();
    expect(el).toBe(rail());
  });

  it('keeps the rail in the flow before the panel part in every shape, and out of the panel part', async () => {
    for (const form of ['docked', 'card', 'closed'] as const) {
      await mountShell(form, true);
      expect(rail()).not.toBeNull();
      expect(pair().contains(rail())).toBe(false);
      expect(rail()!.nextElementSibling).toBe(pair());
      expect(rail()!.className).not.toMatch(/hidden|sidebarCard/);
    }
  });

  it('hides only the panel part when closed, and keeps the content mounted', async () => {
    await mountShell('closed', true);
    expect(pair().className).toMatch(/hidden/);
    expect(document.getElementById('content')).not.toBeNull();
  });

  it('floats only the panel part as the card; the rail is not the card', async () => {
    await mountShell('card', true);
    expect(pair().hasAttribute('data-sidebar-card')).toBe(true);
    expect(rail()!.hasAttribute('data-sidebar-card')).toBe(false);
  });
});

