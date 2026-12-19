// @vitest-environment happy-dom
//
// Which dialog is in front when several are up (docs/design.md §48 「アプリ内の確認と知らせ」): the one last in the
// DOM, so `main.tsx`'s order matters. Mounted here in the same order: a dialog drawn into the modal portal root (where
// `FeedbackButton` draws its menu), then `AppDialogBridge`, then `ConfirmDialog`.

import { act, createElement as h, Fragment, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MODAL_PORTAL_ROOT_ID, modalPortalRoot } from '../../lib/modalPortalRoot';
import { confirmAction } from '../../lib/tauri';
import type { AppDialogItem } from '../../lib/tauri';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { AppDialogBridge } from './AppDialogBridge';

let queue: AppDialogItem[] = [];
let changed: () => void = () => {};
const answerAppDialog = vi.fn<(id: number, button: string) => Promise<boolean>>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => true,
  fetchAppDialogs: () => Promise.resolve(queue),
  answerAppDialog: (id: number, button: string) => answerAppDialog(id, button),
  listenAppDialogsChanged: (handler: () => void) => {
    changed = handler;
    return Promise.resolve(() => {});
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

// A dialog drawn into the modal portal root, opened after the app's dialogs are mounted.
function PortalDialogOpener() {
  const [open, setOpen] = useState(false);
  return h(
    Fragment,
    null,
    h('button', { type: 'button', 'data-opener': '', onClick: () => setOpen(true) }, 'open'),
    open && createPortal(h(Dialog, { title: 'Portal dialog', onClose: () => setOpen(false) }), modalPortalRoot()),
  );
}

const question: AppDialogItem = { id: 1, kind: 'updateAvailable', newVersion: '0.2.0', currentVersion: '0.1.0', chats: 0 };
const failed: AppDialogItem = { id: 2, kind: 'updateFailed', error: 'disk full' };
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const escape = () =>
  act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
const alerts = () => [...document.querySelectorAll<HTMLElement>('[role="alertdialog"]')];
const portalDialog = () => document.querySelector('[role="dialog"]');
const buttonIn = (el: Element, label: string) => [...el.querySelectorAll('button')].find((b) => b.textContent === label)!;
const bridgeChanged = async () => {
  await act(async () => changed());
  await settle();
};

beforeEach(async () => {
  queue = [];
  answerAppDialog.mockReset().mockResolvedValue(true);
  useAppStore.setState({ language: 'en' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      h(
        Fragment,
        null,
        h(PortalDialogOpener),
        h('div', { id: MODAL_PORTAL_ROOT_ID }),
        h(AppDialogBridge),
        h(ConfirmDialog),
      ),
    ),
  );
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('the front dialog', () => {
  it('draws a dialog of the modal portal root before the app dialogs, so an app dialog is in front of it', async () => {
    await act(async () => container.querySelector<HTMLButtonElement>('[data-opener]')!.click());
    await settle();
    expect(container.querySelector(`#${MODAL_PORTAL_ROOT_ID} [role="dialog"]`)).not.toBeNull();
    queue = [failed];
    await bridgeChanged();
    const alert = alerts()[0];
    expect(document.activeElement).toBe(buttonIn(alert, 'OK'));
    // Escape closes the app dialog, not the portal dialog behind it.
    await escape();
    expect(answerAppDialog).toHaveBeenCalledExactlyOnceWith(2, 'ok');
    expect(portalDialog()).not.toBeNull();
  });

  it('puts a confirmation in front of an app dialog, and hands the focus back to Update Now', async () => {
    queue = [question];
    await bridgeChanged();
    const update = buttonIn(alerts()[0], 'Update Now');
    expect(document.activeElement).toBe(update);
    let answer: boolean | undefined;
    void confirmAction('Delete it?').then((v) => (answer = v));
    await settle();
    expect(alerts()).toHaveLength(2);
    expect(document.activeElement).toBe(buttonIn(alerts()[1], 'OK'));
    await escape();
    expect(answer).toBe(false);
    expect(answerAppDialog).not.toHaveBeenCalled();
    expect(alerts()).toHaveLength(1);
    expect(document.activeElement).toBe(update);
  });

  it('lets the app dialog take the focus once a confirmation that was up first is closed', async () => {
    let answer: boolean | undefined;
    void confirmAction('Delete it?').then((v) => (answer = v));
    await settle();
    queue = [question];
    await bridgeChanged();
    expect(alerts()).toHaveLength(2);
    // The confirmation is the later one in the DOM, so it keeps the focus.
    expect(alerts()[1].textContent).toContain('Delete it?');
    await escape();
    expect(answer).toBe(false);
    await settle();
    expect(alerts()).toHaveLength(1);
    expect(document.activeElement).toBe(buttonIn(alerts()[0], 'Update Now'));
  });
});
