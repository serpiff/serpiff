// @vitest-environment happy-dom
//
// The question after an Approve (docs/design.md §16 「Approve の後のセッションの片付け」): Close
// session / Delete session / Keep open, the checkbox that always starts off, and the keys.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_INFO } from '../../../.storybook/fixtures';
import type { SessionInfo } from '../../api/types';
import { sessionDeletionsInProgress } from '../../api/queries';
import { selectFrontDialogOpen, useAppStore } from '../../store';
import { CliErrorsDialog } from '../CliErrorsDialog/CliErrorsDialog';
import { ApproveCloseDialog } from './ApproveCloseDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiDelete: (path: string) => apiDelete(path),
}));
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (m: string) => confirmAction(m),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = SESSION_INFO.id;
/** A click on the backdrop as a browser makes it: pressed there, then released there (§48). */
async function pressBackdrop() {
  const backdrop = dialog()!.parentElement as HTMLElement;
  await act(async () => {
    backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    backdrop.click();
  });
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let served: SessionInfo;
let dirty: boolean;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const dialog = () => container.querySelector('[role="alertdialog"]');
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
/** An `aria-modal` element the store knows nothing about, drawn after (above) the dialog under test. */
function coverWithModal(): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('data-test-cover', '');
  document.body.appendChild(el);
  return el;
}
const removeCovers = () => document.querySelectorAll('[data-test-cover]').forEach((el) => el.remove());
const key = (k: string) =>
  act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ApproveCloseDialog)));
  });
  await settle();
}
async function open() {
  useAppStore.setState({ selectedSessionId: ID, approveCloseOpenFor: ID });
  await mount();
}

beforeEach(() => {
  served = SESSION_INFO;
  dirty = false;
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === `/api/sessions/${ID}`) return served;
    if (path === `/api/sessions/${ID}/worktree-dirty`) return { dirty };
    throw new Error(`unexpected GET ${path}`);
  });
  apiDelete.mockReset();
  apiDelete.mockResolvedValue(undefined);
  confirmAction.mockReset();
  confirmAction.mockResolvedValue(true);
  sessionDeletionsInProgress.clear();
  useAppStore.setState({ selectedSessionId: null, approveCloseOpenFor: null, cliErrors: [], appMode: 'review' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  removeCovers();
  sessionDeletionsInProgress.clear();
  useAppStore.setState({ selectedSessionId: null, approveCloseOpenFor: null, appMode: 'review' });
});

describe('ApproveCloseDialog', () => {
  it('renders nothing while closed', async () => {
    await mount();
    expect(dialog()).toBeNull();
  });

  it('asks about the PR with the checkbox off, and counts as a front dialog', async () => {
    await open();
    const text = dialog()!.textContent!;
    expect(text).toContain('Close this session?');
    expect(text).toContain('You approved PR #412.');
    expect(text).toContain('Also delete the session');
    expect(text).toContain('Its managed worktree goes to the next session. Any uncommitted changes in it will be lost.');
    expect(checkbox().checked).toBe(false);
    expect(button('Close session')).toBeDefined();
    expect(selectFrontDialogOpen(useAppStore.getState())).toBe(true);
  });

  it('has no worktree note for an external worktree', async () => {
    served = { ...SESSION_INFO, worktree_mode: 'external' };
    await open();
    expect(dialog()!.textContent).not.toContain('managed worktree');
  });

  it('focuses the primary button', async () => {
    await open();
    expect(document.activeElement).toBe(button('Close session'));
  });

  it('moves Tab and Shift+Tab to the next / previous element from the middle, wraps at the ends, and takes them from outside', async () => {
    await open();
    const order = [...container.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')];
    expect(order.length).toBeGreaterThanOrEqual(3);
    expect(order).toContain(checkbox());
    expect(order).toContain(button('Close session'));
    expect(order).toContain(button('Keep open'));
    const tab = async (shiftKey = false) => {
      const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
      await act(async () => {
        document.dispatchEvent(e);
      });
      expect(e.defaultPrevented).toBe(true);
    };
    order[0]!.focus();
    for (const next of [...order.slice(1), order[0]!]) {
      await tab();
      expect(document.activeElement).toBe(next);
    }
    for (const prev of [...order].reverse()) {
      await tab(true);
      expect(document.activeElement).toBe(prev);
    }
    (document.activeElement as HTMLElement).blur();
    await tab();
    expect(document.activeElement).toBe(order[0]);
    (document.activeElement as HTMLElement).blur();
    await tab(true);
    expect(document.activeElement).toBe(order[order.length - 1]);
  });

  it('leaves Tab to an aria-modal drawn after it', async () => {
    await open();
    coverWithModal();
    button('Keep open').focus();
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => void document.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(button('Keep open'));
  });

  it('the checkbox turns the primary button into Delete session', async () => {
    await open();
    await act(async () => checkbox().click());
    expect(button('Delete session')).toBeDefined();
    expect(container.textContent).not.toContain('Close session');
  });

  it('Close session closes the session and the dialog without deleting', async () => {
    await open();
    await act(async () => button('Close session').click());
    await settle();
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
    expect(apiDelete).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('has a ✕ next to the text buttons, and it does what Keep open does', async () => {
    await open();
    expect(document.activeElement).toBe(button('Close session'));
    const x = container.querySelector<HTMLButtonElement>('[role="alertdialog"] button[aria-label="Close"]')!;
    expect(x).not.toBeNull();
    expect(button('Keep open')).toBeDefined();
    await act(async () => x.click());
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
    expect(useAppStore.getState().selectedSessionId).toBe(ID);
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it('Enter on the ✕ is not the primary button, even with the checkbox on', async () => {
    await open();
    await act(async () => checkbox().click());
    const x = container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    x.focus();
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(ev);
    });
    await settle();
    expect(ev.defaultPrevented).toBe(false);
    expect(apiDelete).not.toHaveBeenCalled();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(useAppStore.getState().selectedSessionId).toBe(ID);
  });

  it('Keep open does nothing else', async () => {
    await open();
    await act(async () => button('Keep open').click());
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
    expect(useAppStore.getState().selectedSessionId).toBe(ID);
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it('Delete session on a clean worktree deletes without a confirmation', async () => {
    await open();
    await act(async () => checkbox().click());
    await act(async () => button('Delete session').click());
    await settle();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(apiDelete).toHaveBeenCalledWith(`/api/sessions/${ID}`);
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
  });

  it('Delete session on a dirty worktree asks first, and stays open when declined', async () => {
    dirty = true;
    confirmAction.mockResolvedValue(false);
    await open();
    await act(async () => checkbox().click());
    await act(async () => button('Delete session').click());
    await settle();
    expect(confirmAction).toHaveBeenCalledWith(expect.stringContaining('Uncommitted changes in its worktree will be lost too.'));
    expect(apiDelete).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it('Escape and the backdrop are Keep open; a click inside is not', async () => {
    await open();
    await act(async () => (dialog() as HTMLElement).click());
    expect(dialog()).not.toBeNull();
    await pressBackdrop();
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
    await open();
    await key('Escape');
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
    expect(useAppStore.getState().selectedSessionId).toBe(ID);
  });

  it('Enter on the checkbox is the primary button', async () => {
    await open();
    checkbox().focus();
    await key('Enter');
    await settle();
    expect(useAppStore.getState().selectedSessionId).toBeNull();
  });

  it('starts with the checkbox off at every open', async () => {
    await open();
    await act(async () => checkbox().click());
    await key('Escape');
    await open();
    expect(checkbox().checked).toBe(false);
  });

  it('closes when another session is selected underneath', async () => {
    await open();
    await act(async () => useAppStore.setState({ selectedSessionId: ID + 1 }));
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
  });

  it('closes without closing the session when the app leaves Review while it is open', async () => {
    await open();
    await act(async () => useAppStore.setState({ appMode: 'develop' }));
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
    expect(dialog()).toBeNull();
    expect(useAppStore.getState().selectedSessionId).toBe(ID);
    await act(async () => useAppStore.setState({ appMode: 'review' }));
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
  });

  it('leaves Escape and Enter to an aria-modal drawn after it', async () => {
    await open();
    coverWithModal();
    await key('Escape');
    await key('Enter');
    await settle();
    expect(dialog()).not.toBeNull();
    expect(useAppStore.getState().selectedSessionId).toBe(ID);
  });

  it('leaves Escape to an aria-modal drawn after it', async () => {
    await open();
    coverWithModal();
    await key('Escape');
    expect(dialog()).not.toBeNull();
  });

  it('still takes Escape with an aria-modal element before it in the DOM (Help and the like)', async () => {
    const before = document.createElement('div');
    before.setAttribute('aria-modal', 'true');
    document.body.prepend(before);
    await open();
    await key('Escape');
    expect(useAppStore.getState().approveCloseOpenFor).toBeNull();
    before.remove();
  });

  describe('with the serp errors dialog drawn above it', () => {
    const front = () => [...container.querySelectorAll('[role="alertdialog"][aria-modal="true"]')].at(-1)!;
    async function mountBoth() {
      useAppStore.setState({ selectedSessionId: ID });
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: qc }, createElement(ApproveCloseDialog), createElement(CliErrorsDialog)),
        );
      });
      await settle();
    }

    it('keeps Tab inside the errors dialog and closes only it on Escape, then takes the focus back', async () => {
      useAppStore.setState({ approveCloseOpenFor: ID });
      await mountBoth();
      expect(document.activeElement).toBe(button('Close session'));
      await act(async () => useAppStore.setState({ cliErrors: [{ target: '/a', message: 'boom' }] }));
      await settle();
      expect(front().contains(document.activeElement)).toBe(true);
      expect(front()).not.toBe(dialog());
      for (let i = 0; i < 8; i++) {
        const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
        await act(async () => void document.dispatchEvent(e));
        expect(e.defaultPrevented).toBe(true);
        expect(front().contains(document.activeElement)).toBe(true);
      }
      await key('Escape');
      await settle();
      expect(useAppStore.getState().cliErrors).toEqual([]);
      expect(useAppStore.getState().approveCloseOpenFor).toBe(ID);
      expect(document.activeElement).toBe(button('Close session'));
    });

    it('does not take the focus when the errors dialog is already open', async () => {
      useAppStore.setState({ approveCloseOpenFor: ID, cliErrors: [{ target: '/a', message: 'boom' }] });
      await mountBoth();
      expect(front().contains(document.activeElement)).toBe(true);
      await act(async () => useAppStore.getState().clearCliErrors());
      await settle();
      expect(document.activeElement).toBe(button('Close session'));
    });
  });

  describe('Delete session in progress', () => {
    const tickAndDelete = async () => {
      await open();
      await act(async () => checkbox().click());
    };

    it('ignores Escape and the backdrop while the confirmation is pending', async () => {
      dirty = true;
      confirmAction.mockImplementation(() => new Promise<boolean>(() => {}));
      await tickAndDelete();
      await act(async () => button('Delete session').click());
      await settle();
      await key('Escape');
      await pressBackdrop();
      expect(dialog()).not.toBeNull();
      expect(button('Delete session').disabled).toBe(true);
      expect(container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    });

    it('can be pressed again after the confirmation is declined', async () => {
      dirty = true;
      confirmAction.mockResolvedValue(false);
      await tickAndDelete();
      await act(async () => button('Delete session').click());
      await settle();
      expect(confirmAction).toHaveBeenCalledOnce();
      expect(button('Delete session').disabled).toBe(false);
    });

    it('does nothing and frees the buttons when the session is already being deleted', async () => {
      sessionDeletionsInProgress.add(ID);
      await tickAndDelete();
      await act(async () => button('Delete session').click());
      await settle();
      expect(apiDelete).not.toHaveBeenCalled();
      expect(button('Delete session').disabled).toBe(false);
      expect(dialog()).not.toBeNull();
    });

    it('Enter with the checkbox on is Delete session', async () => {
      await tickAndDelete();
      checkbox().focus();
      await key('Enter');
      await settle();
      expect(apiDelete).toHaveBeenCalledWith(`/api/sessions/${ID}`);
    });

    it('Enter with focus outside the dialog is the primary button, not the outside button', async () => {
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      await open();
      outside.focus();
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      await act(async () => {
        document.dispatchEvent(ev);
      });
      await settle();
      expect(ev.defaultPrevented).toBe(true);
      expect(useAppStore.getState().selectedSessionId).toBeNull();
      outside.remove();
    });
  });
});

describe('ApproveCloseDialog on the shared Dialog (docs/design.md §48)', () => {
  it('ignores Escape during IME composition', async () => {
    await open();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().approveCloseOpenFor).toBe(ID);
  });

  it('a press that started inside does not close on the backdrop', async () => {
    await open();
    const frame = dialog() as HTMLElement;
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      frame.parentElement!.click();
    });
    expect(useAppStore.getState().approveCloseOpenFor).toBe(ID);
  });
});

describe('ApproveCloseDialog over a remote connection (docs/design.md §94)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('has no "Also delete the session" box on a .ts.net host, and Close still shows', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    await open();
    expect(dialog()!.textContent).not.toContain('Also delete the session');
    expect(dialog()!.textContent).toContain('Close session');
  });
});
