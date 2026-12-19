// @vitest-environment happy-dom
//
// The `Setup script…` row of `HeaderBar`'s `…` menu (Issue #416, docs/design.md §39「画面」): given
// `onOpenSetupLog` the menu has the row, before Setup… and Keyboard shortcuts (§7); without it (an external
// worktree) the row is absent. The `…` button is shown at any width either way (§7, §40).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMMITS_BRANCHES,
  EMPTY_SEARCH,
  EMPTY_SEARCH_NAV,
  FILES,
  OTHER_REPO,
  REPO,
  SESSIONS_QUIET,
  SESSION_INFO,
  SETTINGS,
} from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { HeaderBar } from './HeaderBar';
import { forceHeaderOverflow } from './headerOverflowTestKit';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id;
let container: HTMLDivElement;
let root: Root;

let qc: QueryClient;

async function mount(onOpenSetupLog?: () => void) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(SESSION_ID), FILES);
  qc.setQueryData(keys.commits(SESSION_ID), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  await renderBar(SESSION_ID, onOpenSetupLog);
}

async function renderBar(sessionId: number, onOpenSetupLog?: () => void) {
  const bar = createElement(HeaderBar, {
    sessionId,
    info: SESSION_INFO,
    scrollElRef: { current: null },
    totalCount: FILES.length,
    viewedCount: 0,
    commentCount: 0,
    refreshAttention: false,
    githubSyncAttention: false,
    newCommitsAttention: false,
    connectionAttention: false,
    onRefresh: vi.fn(),
    refreshPending: false,
    onOpenSetupLog,
  });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(SearchCurrentNavContext.Provider, { value: EMPTY_SEARCH_NAV }, bar),
        ),
      ),
    );
  });
  await act(async () => {});
}

const moreButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
const moreHidden = () => moreButton().parentElement!.className.includes('hiddenByOverflow');
const menuLabels = () => [...container.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: SESSION_ID });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ setupOpen: false });
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('HeaderBar Setup script… row', () => {
  it('comes before Setup… and Keyboard shortcuts in the menu while no header button has moved', async () => {
    const onOpenSetupLog = vi.fn();
    await mount(onOpenSetupLog);
    expect(moreHidden()).toBe(false);
    await act(async () => moreButton().click());
    expect(menuLabels()).toEqual(['Setup script…', 'Setup…', 'Keyboard shortcuts?']);
    await act(async () => container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[0].click());
    expect(onOpenSetupLog).toHaveBeenCalledTimes(1);
    // Pressing it closes the menu.
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('Setup… opens the Setup dialog and closes the menu', async () => {
    await mount();
    await act(async () => moreButton().click());
    const row = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === 'Setup…')!;
    await act(async () => row.click());
    expect(useAppStore.getState().setupOpen).toBe(true);
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('is absent without onOpenSetupLog, the … button still shown', async () => {
    await mount();
    expect(moreHidden()).toBe(false);
    await act(async () => moreButton().click());
    expect(menuLabels()).toEqual(['Setup…', 'Keyboard shortcuts?']);
  });
});

// docs/design.md §97: 「通知…」 is the phone's row (over remote access only); Setup… is withdrawn there (§94).
describe('HeaderBar Notifications… row', () => {
  it('is in the menu on the phone\'s page and opens the sheet', async () => {
    vi.stubGlobal('location', { ...location, hostname: 'mac.tail1.ts.net' });
    await mount();
    await act(async () => moreButton().click());
    expect(menuLabels()).toEqual(['Notifications…', 'Keyboard shortcuts?']);
    await act(async () => container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[0].click());
    expect(useAppStore.getState().pushSheetOpen).toBe(true);
    expect(container.querySelector('[role="menu"]')).toBeNull();
    useAppStore.setState({ pushSheetOpen: false });
  });

  it('is not in the menu on the desktop', async () => {
    await mount();
    await act(async () => moreButton().click());
    expect(menuLabels()).not.toContain('Notifications…');
  });
});

// docs/design.md §91: the gear popover's `Connect from phone…` sets the store's flag (the dialog itself is `App`'s
// `RemoteAccessHost`, shared with the home screen's "…" menu) and closes the popover.
describe('HeaderBar Connect from phone… (gear popover)', () => {
  it('closes the popover and asks for the dialog', async () => {
    await mount();
    await act(async () => useAppStore.getState().setSettingsOpen(true));
    const entry = [...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Connect from phone…');
    expect(entry).toBeDefined();
    await act(async () => entry!.click());
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().remoteAccessOpen).toBe(true);
    useAppStore.setState({ remoteAccessOpen: false });
  });
});

// Issue #999 (docs/design.md §45「見つけやすくする」): the gear popover's last row opens the session's
// repository settings dialog, which the bar (not the popover) owns so it outlives the popover.
describe('HeaderBar Repository settings… (gear popover)', () => {
  const entry = () =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Repository settings…');
  const dialogTitles = () => [...document.querySelectorAll('h2')].map((h) => h.textContent);
  const TITLE = `Repository settings — ${REPO.owner}/${REPO.name}`;

  it('closes the popover and opens the dialog of the session\'s repository', async () => {
    await mount();
    await act(async () => useAppStore.getState().setSettingsOpen(true));
    expect(entry()).toBeDefined();
    await act(async () => entry()!.click());
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(dialogTitles()).toContain(TITLE);
  });

  it('gives the focus back to the gear when the dialog is closed with Escape', async () => {
    await mount();
    await act(async () => useAppStore.getState().setSettingsOpen(true));
    await act(async () => entry()!.click());
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(dialogTitles()).not.toContain(TITLE);
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Settings"]'));
  });

  it('closes the dialog when the session changes under it', async () => {
    await mount();
    await act(async () => useAppStore.getState().setSettingsOpen(true));
    await act(async () => entry()!.click());
    expect(dialogTitles()).toContain(TITLE);
    await renderBar(SESSION_ID + 1);
    expect(dialogTitles()).not.toContain(TITLE);
    // ... and does not come back when the original session is shown again.
    await renderBar(SESSION_ID);
    expect(dialogTitles()).not.toContain(TITLE);
  });

  it('opens it from the … menu once the gear has moved there', async () => {
    // No layout in happy-dom: the kit makes the bar step through its overflow levels until the gear is in the menu.
    const overflow = forceHeaderOverflow();
    try {
      await mount();
      await overflow.fire();
      await act(async () => useAppStore.getState().setSettingsOpen(true));
      await act(async () => {});
      const e = entry();
      expect(e).toBeDefined();
      // Anchored to the … button: the popover hangs under it, and the gear's wrapper is hidden.
      expect(container.querySelector('button[aria-label="Settings"]')!.parentElement!.className).toContain('hiddenByOverflow');
      await act(async () => e!.click());
      expect(dialogTitles()).toContain(TITLE);
    } finally {
      overflow.restore();
    }
  });
});

// docs/design.md §94: from outside the header offers no Setup…, Setup script…, Viewed patterns or Merge, whatever the width.
describe('HeaderBar over a remote connection', () => {
  const REMOTE = { ...window.location, hostname: 'mac.tail1234.ts.net' };
  const has = (label: string) => container.querySelector(`button[aria-label="${label}"]`) !== null;

  it('offers Merge, Viewed patterns, Setup… and Setup script… on a wide local page', async () => {
    useAppStore.setState({ windowWidth: 1920 });
    await mount(vi.fn());
    expect(has('Viewed patterns…')).toBe(true);
    expect(container.querySelector('button[aria-label^="Merge"]')).not.toBeNull();
    await act(async () => moreButton().click());
    expect(menuLabels()).toEqual(['Setup script…', 'Setup…', 'Keyboard shortcuts?']);
  });

  it('offers none of them on a wide page opened through a .ts.net host', async () => {
    vi.stubGlobal('location', REMOTE);
    useAppStore.setState({ windowWidth: 1920 });
    await mount(vi.fn());
    expect(has('Viewed patterns…')).toBe(false);
    expect(container.querySelector('button[aria-label^="Merge"]')).toBeNull();
    await act(async () => moreButton().click());
    expect(menuLabels()).toEqual(['Notifications…', 'Keyboard shortcuts?']);
  });
});
